import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkPlanningArchive,
  findOpenGapStatusInDoc,
  stripHtmlCommentBlocks,
  validateKnownProblemsStub,
} from "./check-planning-archive.mjs";

function buildValidRepoFixture(dir) {
  const docsDir = join(dir, "docs");
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(
    join(docsDir, "KNOWN_PROBLEMS.md"),
    [
      "# 已知问题（已迁移至 GitHub Issues）",
      "",
      "| 历史编号 | GitHub Issue | 状态 |",
      "|---|---|---|",
      "| `KP-001` | #80 | OPEN |",
      "",
      "<!--",
      "## KP-001 -> #80",
      "-->",
    ].join("\n"),
    "utf8",
  );
}

test("live repository keeps retired planning/ archive absent and KNOWN_PROBLEMS stub valid", () => {
  const result = checkPlanningArchive();
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.gapFileCount, 0);
});

test("checkPlanningArchive rejects reintroducing planning/ or missing KNOWN_PROBLEMS stub", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-planning-archive-"));
  try {
    buildValidRepoFixture(dir);
    assert.equal(checkPlanningArchive({ rootDir: dir }).ok, true);

    // 1. Reject reintroducing the retired planning/ archive directory
    const planningGapsDir = join(dir, "planning", "gaps");
    mkdirSync(planningGapsDir, { recursive: true });
    writeFileSync(
      join(planningGapsDir, "NEW-DG-99-drift.md"),
      "# NEW-DG-99\n",
      "utf8",
    );
    const withPlanning = checkPlanningArchive({ rootDir: dir });
    assert.equal(withPlanning.ok, false);
    assert.ok(
      withPlanning.errors.some((err) =>
        err.includes(
          "retired planning/ archive directory must not be reintroduced",
        ),
      ),
    );
    rmSync(join(dir, "planning"), { recursive: true, force: true });

    // 2. Reject missing docs/KNOWN_PROBLEMS.md governance stub
    rmSync(join(dir, "docs", "KNOWN_PROBLEMS.md"));
    const missingStub = checkPlanningArchive({ rootDir: dir });
    assert.equal(missingStub.ok, false);
    assert.ok(
      missingStub.errors.some((err) =>
        err.includes("missing docs/KNOWN_PROBLEMS.md governance stub"),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateKnownProblemsStub fails closed on ### KP- or visible ## KP- problem blocks", () => {
  const cleanStub = [
    "# 已知问题（已迁移至 GitHub Issues）",
    "",
    "| `KP-000` | #77 | OPEN |",
    "<!--",
    "## KP-000 -> #77",
    "-->",
  ].join("\n");
  assert.deepEqual(validateKnownProblemsStub(cleanStub), []);
  assert.equal(stripHtmlCommentBlocks(cleanStub).includes("## KP-000"), false);

  const withH3Block = `${cleanStub}\n\n### KP-022: Unmigrated bug block\n`;
  const h3Errors = validateKnownProblemsStub(withH3Block);
  assert.equal(h3Errors.length, 1);
  assert.match(h3Errors[0], /forbidden ### KP- problem block/);

  const withVisibleH2Block = `${cleanStub}\n\n## KP-022：新增问题段落\n`;
  const h2Errors = validateKnownProblemsStub(withVisibleH2Block);
  assert.equal(h2Errors.length, 1);
  assert.match(h2Errors[0], /forbidden visible ## KP- problem block/);

  const withSneakedCommentId = [
    "# 已知问题",
    "<!--",
    "## KP-022 -> #999",
    "-->",
  ].join("\n");
  const commentIdErrors = validateKnownProblemsStub(withSneakedCommentId);
  assert.equal(commentIdErrors.length, 1);
  assert.match(commentIdErrors[0], /non-archived ID KP-022/);

  assert.equal(
    findOpenGapStatusInDoc("## Status\n\n**OPEN — pending**"),
    "**OPEN — pending**",
  );
  assert.equal(findOpenGapStatusInDoc("## Status\n\nCLOSED — done"), null);
});
