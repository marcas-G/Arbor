import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkDesignTraceability,
  detailedDesignPath,
  domainsDir,
  scenariosPath,
  systemDesignPath,
} from "./check-design-traceability.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function makeValidFixture() {
  const files = new Map([
    [
      systemDesignPath,
      `## 8. 系统核心不变量

1. **隔离**：规则一
2. **只读**：规则二
`,
    ],
    [
      scenariosPath,
      `## S0

### S0.1 安装
### S0.2 启动
`,
    ],
    [
      detailedDesignPath,
      `## 11. 设计追溯矩阵（不变量与场景）

### 11.1 系统核心不变量追溯表

| 编号 | 不变量 | 契约出处 | 守护状态 | 守护测试路径 / 追踪 Issue |
|---|---|---|---|---|
| \`INV-01\` | 隔离 | \`03 §2.2\`；\`domains/01-workspace-and-isolation.md §1\` | 有守护 | \`tests/unit/iso.test.ts\` |
| \`INV-02\` | 只读 | \`03 §4.1\` | 无守护 | 无守护，见 \`#999\` |

### 11.2 用户场景追溯表

| 场景 | 标题 | 覆盖状态 | 测试套件 | 缺失与追踪 Issue |
|---|---|---|---|---|
| \`S0.1\` | 安装 | 已覆盖 | \`tests/functional/install.functional.test.ts\` | — |
| \`S0.2\` | 启动 | 缺失 | — | 见 \`#998\` |
`,
    ],
  ]);

  const existing = new Set([
    `${domainsDir}/01-workspace-and-isolation.md`,
    "tests/unit/iso.test.ts",
    "tests/functional/install.functional.test.ts",
  ]);

  return {
    files,
    existing,
    read: (p) => {
      const value = files.get(p);
      if (value === undefined) throw new Error(`missing ${p}`);
      return value;
    },
    exists: (p) => existing.has(p),
  };
}

test("live repository passes full invariant and scenario traceability gate", () => {
  const result = checkDesignTraceability(
    (relPath) => readFileSync(join(repoRoot, relPath), "utf8"),
    (relPath) => existsSync(join(repoRoot, relPath)),
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.invariantCount, 14);
  assert.equal(result.scenarioCount, 25);
  assert.ok(result.verifiedTestPaths >= 40);
});

test("valid synthetic fixture passes including unguarded invariant with Issue and missing scenario with Issue", () => {
  const fx = makeValidFixture();
  const result = checkDesignTraceability(fx.read, fx.exists);
  assert.deepEqual(result.errors, []);
  assert.equal(result.invariantCount, 2);
  assert.equal(result.scenarioCount, 2);
});

test("fails when an invariant is missing a contract clause or cites a non-existent test file", () => {
  const fx = makeValidFixture();
  fx.files.set(
    detailedDesignPath,
    fx.files
      .get(detailedDesignPath)
      .replace("`03 §4.1`", "无契约")
      .replace("tests/unit/iso.test.ts", "tests/unit/deleted.test.ts"),
  );
  const result = checkDesignTraceability(fx.read, fx.exists);
  assert.ok(
    result.errors.some(
      (e) => e.includes("INV-02") && e.includes("contract clause"),
    ),
  );
  assert.ok(
    result.errors.some(
      (e) => e.includes("INV-01") && e.includes("deleted.test.ts"),
    ),
  );
});

test("fails when an invariant or scenario row is omitted or missing Issue when marked 缺失", () => {
  const fx = makeValidFixture();
  fx.files.set(
    detailedDesignPath,
    fx.files
      .get(detailedDesignPath)
      .replace(
        "| `INV-02` | 只读 | `03 §4.1` | 无守护 | 无守护，见 `#999` |\n",
        "",
      )
      .replace("见 `#998`", "待定"),
  );
  const result = checkDesignTraceability(fx.read, fx.exists);
  assert.ok(result.errors.some((e) => e.includes("missing invariant INV-02")));
  assert.ok(
    result.errors.some((e) => e.includes("S0.2") && e.includes("GitHub Issue")),
  );
});
