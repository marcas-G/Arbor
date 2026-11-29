import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(
  new URL("./audit-imports.mjs", import.meta.url),
);

function createFixtureRepo({ declareDependency }) {
  const dir = mkdtempSync(join(tmpdir(), "arbor-audit-imports-"));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);

  mkdirSync(join(dir, "packages/domain/src"), { recursive: true });
  mkdirSync(join(dir, "packages/ports/src"), { recursive: true });

  writeFileSync(
    join(dir, "packages/domain/package.json"),
    JSON.stringify({ name: "@arbor/domain" }, null, 2),
  );
  writeFileSync(
    join(dir, "packages/domain/src/index.ts"),
    "export const x = 1;\n",
  );

  writeFileSync(
    join(dir, "packages/ports/package.json"),
    JSON.stringify(
      {
        name: "@arbor/ports",
        dependencies: declareDependency
          ? { "@arbor/domain": "workspace:*" }
          : {},
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "packages/ports/src/index.ts"),
    'import { x } from "@arbor/domain";\nexport const y = x;\n',
  );

  git(["add", "."]);
  git(["commit", "-q", "-m", "fixture"]);
  return dir;
}

test("audit-imports exits 1 when findings are present even with zero parse errors", () => {
  const dir = createFixtureRepo({ declareDependency: false });
  try {
    const result = spawnSync(process.execPath, [scriptPath, "--root", dir], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.errors.length, 0);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.kind, "undeclared-production-dependency");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit-imports exits 0 when all production imports are clean", () => {
  const dir = createFixtureRepo({ declareDependency: true });
  try {
    const result = spawnSync(process.execPath, [scriptPath, "--root", dir], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.errors.length, 0);
    assert.equal(report.findings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
