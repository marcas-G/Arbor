import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkCommandContract,
  commandPayloadsPath,
  detailedDesignPath,
  extractDocumentedCommands,
  extractPayloadCommands,
} from "./check-command-contract.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

test("live repository command-payloads.ts matches 03 §3 completely", () => {
  const result = checkCommandContract((relPath) =>
    readFileSync(join(repoRoot, relPath), "utf8"),
  );
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.missingFromDesign, []);
  assert.ok(result.payloadCommandCount >= 23);
  assert.ok(result.documentedActiveCount >= 23);
});

test("fails when a command in HumanActionableCommandPayloadMap is missing from 03 §3", () => {
  const files = new Map([
    [
      commandPayloadsPath,
      `export interface HumanActionableCommandPayloadMap {
        readonly CreateProject: { readonly name: string };
        readonly UndocumentedCommand: { readonly id: string };
      }`,
    ],
    [
      detailedDesignPath,
      `## 3. 应用命令契约

| 命令 | 调用主体 | 语义与事务不变量 |
|---|---|---|
| \`CreateProject\` | 人类 | 创建项目 |

## 4. 工具面`,
    ],
  ]);

  const result = checkCommandContract((relPath) => {
    const content = files.get(relPath);
    if (content === undefined) throw new Error(`missing ${relPath}`);
    return content;
  });

  assert.deepEqual(result.missingFromDesign, ["UndocumentedCommand"]);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /UndocumentedCommand/u);
});

test("accepts retired compatibility commands listed in 03 §3 reconciliation block, ignores prose-only mentions in column 3", () => {
  const files = new Map([
    [
      commandPayloadsPath,
      `export interface HumanActionableCommandPayloadMap {
        readonly CreateProject: { readonly name: string };
        readonly GrantPermission: { readonly id: string };
        readonly ProseOnlyCommand: { readonly id: string };
      }`,
    ],
    [
      detailedDesignPath,
      `## 3. 应用命令契约

| 命令 | 调用主体 | 语义与事务不变量 |
|---|---|---|
| \`CreateProject\` | 人类 | 仅在说明里顺带提到 \`ProseOnlyCommand\` 不能算登记 |

> - **退役兼容**：\`GrantPermission\`。

## 4. 工具面`,
    ],
  ]);

  const result = checkCommandContract((relPath) => files.get(relPath));
  assert.deepEqual(result.missingFromDesign, ["ProseOnlyCommand"]);
  assert.equal(result.documentedRetiredCount, 1);
});

test("fails closed when HumanActionableCommandPayloadMap is missing or empty", () => {
  assert.throws(
    () => extractPayloadCommands("export interface Other { readonly a: 1; }"),
    /HumanActionableCommandPayloadMap/u,
  );
  assert.throws(
    () =>
      extractPayloadCommands(
        "export interface HumanActionableCommandPayloadMap {}",
      ),
    /contains no commands/u,
  );
});

test("extractDocumentedCommands parses multiple slash-separated commands in column 1", () => {
  const parsed = extractDocumentedCommands(`
| 命令 | 调用主体 | 语义 |
|---|---|---|
| \`RenameProject\` / \`CloseProject\` | 人类 | 项目管理 |
`);
  assert.deepEqual(parsed.activeCommands, ["CloseProject", "RenameProject"]);
});
