import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  loadContract,
  renderMarkdown,
  validateContract,
} from "./report-rc.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

test("RC contract contains only conservative, explicit evidence statuses", async () => {
  const contract = await loadContract();
  assert.ok(contract.items.length >= 10);
  assert.ok(contract.items.some((item) => item.id === "scenario-s1"));
  assert.ok(
    contract.items.some((item) => item.id === "rai-terminal-provider-hold"),
  );
  assert.ok(contract.items.some((item) => item.id === "native-os-sandbox"));
  assert.ok(
    contract.items.some(
      (item) => item.id === "full-local-gates" && item.status === "PASS",
    ),
  );
  const recovery = contract.items.find(
    (item) => item.id === "recovery-pending-cases",
  );
  assert.equal(recovery.status, "OPEN");
  assert.ok(recovery.evidence.includes("tests/manifest.json"));
  assert.equal(
    recovery.evidence.filter((entry) =>
      entry.startsWith("tests/functional/process/"),
    ).length,
    4,
  );
  assert.ok(recovery.evidence.every((entry) => !entry.includes("/pending/")));
  const p6 = contract.items.find((item) => item.id === "p6-public-read");
  assert.equal(p6.status, "PASS");
  assert.deepEqual(p6.evidenceClass, ["process"]);
  assert.equal(p6.exactSha, "f5df474a49760898dae001daf49cb652ef39811a");
  const upgrade = contract.items.find(
    (item) => item.id === "existing-database-upgrade",
  );
  assert.ok(upgrade);
  assert.equal(upgrade.status, "OPEN");
  assert.equal(upgrade.exactSha, null);
  assert.match(upgrade.name, /schema 58/i);
  assert.ok(
    upgrade.evidence.includes("adapters/persistence-sqlite/src/migrations.ts"),
  );
  assert.ok(
    contract.items
      .filter((item) => item.status === "PASS")
      .every((item) => item.exactSha),
  );
  assert.ok(
    contract.items
      .filter((item) => item.status !== "PASS")
      .some((item) => item.exactSha === null),
  );
});

test("report describes evidence classes and preserves the contract status", async () => {
  const contract = await loadContract();
  const markdown = renderMarkdown(contract);
  assert.match(markdown, /真实 Provider/);
  assert.match(markdown, /BLOCKED/);
  assert.match(markdown, /不根据证据文件是否存在推断状态/);
  assert.match(markdown, /汇总：PASS 4 · OPEN 7 · BLOCKED 1/);
  assert.equal(
    contract.items.find((item) => item.id === "scenario-s1").status,
    "OPEN",
  );
  assert.match(
    renderMarkdown(contract),
    /S1：真实工作闭环与重启读取 \| Runtime \/ Release Qualification \| \*\*OPEN\*\*/,
  );
});

test("contract validation rejects unbound PASS and unknown evidence classes", async () => {
  const contract = await loadContract();
  const unboundPass = structuredClone(contract);
  unboundPass.items[0].status = "PASS";
  unboundPass.items[0].exactSha = null;
  assert.throws(() => validateContract(unboundPass), /PASS requires exactSha/);

  const badClass = structuredClone(contract);
  badClass.items[0].evidenceClass = ["probably-passed"];
  assert.throws(() => validateContract(badClass), /Unknown evidenceClass/);
});

test("every RC contract evidence path exists on disk or in git history", async () => {
  const contract = await loadContract();
  let isShallow = false;
  try {
    isShallow =
      execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim() === "true";
  } catch {
    isShallow = true;
  }
  for (const item of contract.items) {
    for (const entry of item.evidence) {
      if (entry.startsWith("git:")) {
        const spec = entry.slice("git:".length);
        assert.match(
          spec,
          /^[0-9a-zA-Z._-]+:.+$/,
          `${item.id} has malformed git provenance reference: ${entry}`,
        );
        if (!isShallow) {
          assert.doesNotThrow(
            () =>
              execFileSync("git", ["cat-file", "-e", spec], {
                cwd: repoRoot,
                stdio: "ignore",
              }),
            `${item.id} references missing historical git object: ${entry}`,
          );
        }
        continue;
      }
      assert.equal(
        existsSync(path.join(repoRoot, entry)),
        true,
        `${item.id} references missing evidence path: ${entry}`,
      );
    }
  }
});
