import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkPlanningArchive,
  FROZEN_PLANNING_GAP_FILES,
  findOpenGapStatusInDoc,
  stripHtmlCommentBlocks,
  validateKnownProblemsStub,
} from "./check-planning-archive.mjs";

function buildValidArchiveFixture(dir) {
  const gapsDir = join(dir, "planning", "gaps");
  const releaseDir = join(dir, "planning", "release");
  const docsDir = join(dir, "docs");
  mkdirSync(gapsDir, { recursive: true });
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(docsDir, { recursive: true });

  writeFileSync(
    join(gapsDir, "README.md"),
    [
      "# Design Gaps (Frozen Historical Archive)",
      "",
      "| ID | Title | Owning design doc | Affected tasks | Status |",
      "|---|---|---|---|---|",
      "| DG-01 | Sample | DID | task | RESOLVED |",
    ].join("\n"),
    "utf8",
  );

  for (const filename of FROZEN_PLANNING_GAP_FILES) {
    writeFileSync(
      join(gapsDir, filename),
      [
        `# ${filename}`,
        "",
        "> [!NOTE]",
        "> **Archived Design Gap (2026-11-29)**: Historical record.",
        "",
        "## Status",
        "",
        "CLOSED — verified in code.",
      ].join("\n"),
      "utf8",
    );
  }

  writeFileSync(
    join(releaseDir, "full-delivery-gap-and-acceptance-matrix.md"),
    [
      "# Full Delivery Gap and Acceptance Matrix",
      "",
      "Status: **CLOSED / ARCHIVED — superseded by GitHub Milestones and Issues.**",
    ].join("\n"),
    "utf8",
  );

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

test("live repository satisfies planning/gaps archive and KNOWN_PROBLEMS stub invariants", () => {
  const result = checkPlanningArchive();
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.gapFileCount, 44);
});

test("checkPlanningArchive rejects newly added gap files, OPEN gap statuses, and missing archival stamps", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-planning-archive-"));
  try {
    buildValidArchiveFixture(dir);
    assert.equal(checkPlanningArchive({ rootDir: dir }).ok, true);

    // 1. Reject adding a new phase-numbered gap doc beyond the frozen 44-file set
    const extraGapPath = join(dir, "planning", "gaps", "NEW-DG-99-drift.md");
    writeFileSync(
      extraGapPath,
      "# NEW-DG-99\n\n> **Archived Design Gap**\n\nStatus: CLOSED\n",
      "utf8",
    );
    const withExtra = checkPlanningArchive({ rootDir: dir });
    assert.equal(withExtra.ok, false);
    assert.ok(
      withExtra.errors.some((err) =>
        err.includes("new file added to frozen planning/gaps/ archive"),
      ),
    );
    rmSync(extraGapPath);

    // 2. Reject any gap doc flipped back to Status: OPEN (both English and Chinese headers)
    const sampleGap = join(
      dir,
      "planning",
      "gaps",
      FROZEN_PLANNING_GAP_FILES[0],
    );
    writeFileSync(
      sampleGap,
      [
        "# Sample Gap",
        "",
        "> **Archived Design Gap (2026-11-29)**",
        "",
        "状态：**OPEN / 需人工治理**",
      ].join("\n"),
      "utf8",
    );
    const withOpenGap = checkPlanningArchive({ rootDir: dir });
    assert.equal(withOpenGap.ok, false);
    assert.ok(
      withOpenGap.errors.some((err) =>
        err.includes("declares active OPEN status"),
      ),
    );

    // 3. Reject missing archival banner
    writeFileSync(
      sampleGap,
      "# Sample Gap\n\nStatus: **CLOSED — resolved**\n",
      "utf8",
    );
    const missingBanner = checkPlanningArchive({ rootDir: dir });
    assert.equal(missingBanner.ok, false);
    assert.ok(
      missingBanner.errors.some((err) =>
        err.includes("missing its Archived Design Gap header"),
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
