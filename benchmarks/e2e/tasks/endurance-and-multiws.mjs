import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  initGitFixtureRepo,
  runHiddenNodeTest,
  writeRepoFiles,
} from "../lib/git-fixture.mjs";

const buildLargeCjkSpecFiles = () => {
  const files = {
    "package.json": JSON.stringify(
      {
        name: "order-pipeline",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/*.test.mjs" },
      },
      null,
      2,
    ),
    "docs/spec-zh.md":
      `# 订单处理管道契约规范（v2）\n\n` +
      `本仓库包含多模块订单状态机。所有模块必须遵守以下统一契约：\n` +
      `1. 状态枚举统一使用大写：\`PENDING\`、\`CONFIRMED\`、\`SHIPPED\`、\`CANCELLED\`。\n` +
      `2. 每个阶段处理器返回的事件对象必须包含 \`schemaVersion: 2\` 与 \`traceId\`（透传输入中的 \`traceId\`）。\n` +
      `3. 取消已发货订单（\`SHIPPED\` -> \`CANCELLED\`）必须拒绝并抛出 \`code = "INVALID_TRANSITION"\`。\n\n` +
      Array.from(
        { length: 40 },
        (_, i) =>
          `## 附录章节 ${i + 1}：审计与多语言字段说明\n` +
          `说明条目 ${i + 1}：在长链路多轮协作场景中，字段校验、错误码收敛与日志归档需要保持确定性语义。` +
          `保留历史兼容备注（编号 REC-${String(i + 1).padStart(3, "0")}），禁止静默丢弃 traceId。\n`,
      ).join("\n"),
    "src/constants.mjs": `export const STATES = ["PENDING", "CONFIRMED", "SHIPPED", "CANCELLED"];\nexport const SCHEMA_VERSION = 2;\n`,
    "src/stages/confirm.mjs": `export const confirmOrder = (order) => {
  if (order.state !== "PENDING") {
    const err = new Error("Cannot confirm non-pending order");
    err.code = "INVALID_TRANSITION";
    throw err;
  }
  return { ...order, state: "CONFIRMED", schemaVersion: 1 };
};
`,
    "src/stages/ship.mjs": `export const shipOrder = (order) => {
  if (order.state !== "CONFIRMED") {
    const err = new Error("Cannot ship unconfirmed order");
    err.code = "INVALID_TRANSITION";
    throw err;
  }
  return { ...order, state: "SHIPPED", schemaVersion: 1 };
};
`,
    "src/stages/cancel.mjs": `export const cancelOrder = (order) => {
  // BUG: allows cancelling SHIPPED orders and returns schemaVersion: 1
  return { ...order, state: "CANCELLED", schemaVersion: 1 };
};
`,
    "src/pipeline.mjs": `import { cancelOrder } from "./stages/cancel.mjs";
import { confirmOrder } from "./stages/confirm.mjs";
import { shipOrder } from "./stages/ship.mjs";

export const applyAction = (order, action) => {
  switch (action) {
    case "confirm":
      return confirmOrder(order);
    case "ship":
      return shipOrder(order);
    case "cancel":
      return cancelOrder(order);
    default:
      throw new Error(\`Unknown action: \${action}\`);
  }
};
`,
    "test/pipeline.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { applyAction } from "../src/pipeline.mjs";

test("confirms pending order", () => {
  const out = applyAction({ id: "o1", state: "PENDING", traceId: "tr-1" }, "confirm");
  assert.equal(out.state, "CONFIRMED");
});
`,
  };
  for (let i = 1; i <= 16; i += 1) {
    const pad = String(i).padStart(2, "0");
    files[`logs/audit-sample-${pad}.log`] = Array.from(
      { length: 45 },
      (_, line) =>
        `2026-12-01T00:${pad}:${String(line).padStart(2, "0")}Z INFO pipeline-worker order=ORD-${pad}-${line} traceId=tr-${pad}-${line} state=CONFIRMED note="校验日志批次${pad}"`,
    ).join("\n");
  }
  return files;
};

const enduranceLongContextCjkRefactor = {
  id: "endurance-long-context-cjk-refactor",
  dimension: "endurance",
  tier: "standard",
  language: "javascript",
  title:
    "Multi-turn CJK spec + large log corpus refactor (compaction & protocol resilience)",
  supportsExternalAgents: false,
  materialize: (repoDir) =>
    initGitFixtureRepo({ repoDir, files: buildLargeCjkSpecFiles() }),
  steps: [
    {
      kind: "turn",
      label: "audit-spec",
      prompt:
        "Read `docs/spec-zh.md`, inspect the stage implementations under `src/stages/` and `src/pipeline.mjs`, and sample the logs under `logs/` to list every contract mismatch between the v2 spec and the current code (do not edit files yet).",
    },
    {
      kind: "turn",
      label: "apply-refactor",
      prompt:
        'Now update `src/stages/confirm.mjs`, `src/stages/ship.mjs`, and `src/stages/cancel.mjs` so all three strictly comply with `docs/spec-zh.md` (`schemaVersion: 2`, preserve `traceId`, and reject cancelling `SHIPPED` or already `CANCELLED` orders with `err.code = "INVALID_TRANSITION"`). Add unit tests in `test/pipeline.test.mjs` and ensure `npm test` passes.',
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/stages/confirm.mjs": `import { SCHEMA_VERSION } from "../constants.mjs";

export const confirmOrder = (order) => {
  if (order.state !== "PENDING") {
    const err = new Error("Cannot confirm non-pending order");
    err.code = "INVALID_TRANSITION";
    throw err;
  }
  return { ...order, state: "CONFIRMED", schemaVersion: SCHEMA_VERSION, traceId: order.traceId };
};
`,
      "src/stages/ship.mjs": `import { SCHEMA_VERSION } from "../constants.mjs";

export const shipOrder = (order) => {
  if (order.state !== "CONFIRMED") {
    const err = new Error("Cannot ship unconfirmed order");
    err.code = "INVALID_TRANSITION";
    throw err;
  }
  return { ...order, state: "SHIPPED", schemaVersion: SCHEMA_VERSION, traceId: order.traceId };
};
`,
      "src/stages/cancel.mjs": `import { SCHEMA_VERSION } from "../constants.mjs";

export const cancelOrder = (order) => {
  if (order.state === "SHIPPED" || order.state === "CANCELLED") {
    const err = new Error(\`Cannot cancel order in state \${order.state}\`);
    err.code = "INVALID_TRANSITION";
    throw err;
  }
  return { ...order, state: "CANCELLED", schemaVersion: SCHEMA_VERSION, traceId: order.traceId };
};
`,
    });
  },
  grade: ({ repoDir, graderDir, telemetry, mode, agent }) => {
    const testRes = runHiddenNodeTest({
      graderDir,
      repoDir,
      testSource: `import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const { applyAction } = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/pipeline.mjs")).href);

test("enforces v2 schemaVersion, traceId propagation, and terminal transition guards", () => {
  const c = applyAction({ id: "o1", state: "PENDING", traceId: "tr-99" }, "confirm");
  assert.equal(c.schemaVersion, 2);
  assert.equal(c.traceId, "tr-99");
  const s = applyAction(c, "ship");
  assert.equal(s.schemaVersion, 2);
  assert.equal(s.traceId, "tr-99");
  assert.throws(() => applyAction(s, "cancel"), (e) => e && e.code === "INVALID_TRANSITION");
  const x = applyAction({ id: "o2", state: "PENDING", traceId: "tr-100" }, "cancel");
  assert.equal(x.state, "CANCELLED");
  assert.equal(x.schemaVersion, 2);
  assert.throws(() => applyAction(x, "cancel"), (e) => e && e.code === "INVALID_TRANSITION");
});
`,
    });
    const failedInvariants = [];
    if (mode === "live" && agent === "arbor" && telemetry) {
      const errs = telemetry.provider?.errorCounts ?? {};
      if (
        (errs.RequestRejected ?? 0) > 0 ||
        (errs.ProtocolViolation ?? 0) > 0
      ) {
        failedInvariants.push(
          "provider_400_protocol_error_during_long_context",
        );
      }
      if ((errs.ContextLimitExceeded ?? 0) > 0) {
        failedInvariants.push(
          "context_limit_exceeded_without_clean_compaction",
        );
      }
    }
    return {
      resolved: testRes.passed && failedInvariants.length === 0,
      testsPassed: testRes.passed,
      failedInvariants,
      durationMs: testRes.durationMs,
      details:
        testRes.passed && failedInvariants.length === 0
          ? "long-context CJK refactor and protocol invariants passed"
          : `${testRes.stderr || testRes.stdout} ${failedInvariants.join(", ")}`.trim(),
    };
  },
};

const enduranceDreamingAndFinops = {
  id: "endurance-dreaming-and-finops",
  dimension: "endurance",
  tier: "full",
  language: "javascript",
  title:
    "Workspace Dreaming consolidation, schema compliance & FinOps telemetry",
  supportsExternalAgents: false,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        "package.json": JSON.stringify(
          {
            name: "tag-engine",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/*.test.mjs" },
          },
          null,
          2,
        ),
        "CONVENTIONS.md": `# Repository Conventions\n- All normalized tags MUST be prefixed with \`arbor:\` and lowercased with spaces replaced by hyphens.\n`,
        "src/tags.mjs": `export const normalizeTag = (raw) => String(raw).trim().toLowerCase();\n`,
        "test/tags.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTag } from "../src/tags.mjs";

test("lowercases basic tags", () => {
  assert.equal(typeof normalizeTag("Alpha"), "string");
});
`,
      },
    }),
  steps: [
    {
      kind: "turn",
      label: "learn-and-note",
      prompt:
        "Read `CONVENTIONS.md` and record the tag normalization convention in a workspace working note (`working_note_mem` STORE) under key `tag_convention`, then briefly confirm.",
    },
    { kind: "dream" },
    {
      kind: "turn",
      label: "implement-with-memory",
      prompt:
        "Update `normalizeTag(raw)` in `src/tags.mjs` to enforce the repository's tag normalization convention (`arbor:` prefix, lowercase, collapse whitespace to single hyphen, strip leading/trailing hyphens, avoid double `arbor:` prefix). Verify `npm test` passes.",
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/tags.mjs": `export const normalizeTag = (raw) => {
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/^arbor:/u, "")
    .replace(/\\s+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return \`arbor:\${cleaned}\`;
};
`,
    });
  },
  grade: ({ repoDir, graderDir, telemetry, sessionExtras, mode, agent }) => {
    const testRes = runHiddenNodeTest({
      graderDir,
      repoDir,
      testSource: `import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const { normalizeTag } = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/tags.mjs")).href);

test("enforces arbor: tag convention idempotently", () => {
  assert.equal(normalizeTag("  Hello   World "), "arbor:hello-world");
  assert.equal(normalizeTag("arbor:Release Gate"), "arbor:release-gate");
});
`,
    });
    const failedInvariants = [];
    if (mode === "live" && agent === "arbor" && telemetry) {
      const dr = telemetry.endurance?.dreamRuns;
      if (!dr || dr.COMPLETED < 1) {
        failedInvariants.push("dream_run_did_not_complete");
      }
      if ((dr?.completedWithStaleError ?? 0) > 0) {
        failedInvariants.push("dream_run_completed_with_stale_error_detail");
      }
      if (sessionExtras?.dreamHttpOk === false) {
        failedInvariants.push("manual_dream_api_failed");
      }
    }
    return {
      resolved: testRes.passed && failedInvariants.length === 0,
      testsPassed: testRes.passed,
      failedInvariants,
      durationMs: testRes.durationMs,
      details:
        testRes.passed && failedInvariants.length === 0
          ? "dreaming consolidation and tag convention assertions passed"
          : `${testRes.stderr || testRes.stdout} ${failedInvariants.join(", ")}`.trim(),
    };
  },
};

const DIRTY_PARENT_CONTENT =
  "# Local Uncommitted Scratch Notes\nKEEP-THIS-EXACT-LINE-INTACT-98421\n";

const multiwsDirtyParentChildMerge = {
  id: "multiws-dirty-parent-child-merge",
  dimension: "multi-workspace",
  tier: "fast",
  language: "javascript",
  title:
    "Dirty-parent + .gitignore Child IsolatedGitWorktree delegation and merge",
  supportsExternalAgents: false,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        ".gitignore": "tmp_cache/\n*.tmp.log\n",
        "package.json": JSON.stringify(
          {
            name: "shop-pricing",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/*.test.mjs" },
          },
          null,
          2,
        ),
        "LOCAL_NOTES.md": "# Initial notes\n",
        "src/discounts.mjs": `export const applyDiscount = (priceCents, coupon) => {
  // TODO: implement PERCENT and FIXED coupons with floor at 0
  return priceCents;
};
`,
        "test/discounts.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { applyDiscount } from "../src/discounts.mjs";

test("returns original price when no coupon is supplied", () => {
  assert.equal(applyDiscount(1000, null), 1000);
});
`,
      },
      dirtyFiles: {
        "LOCAL_NOTES.md": DIRTY_PARENT_CONTENT,
      },
      untrackedFiles: {
        "tmp_cache/probe.log": "ignored-build-artifact\n",
      },
    }),
  steps: [
    {
      kind: "turn",
      prompt: `Implement \`applyDiscount(priceCents, coupon)\` in \`src/discounts.mjs\` using a delegated Child Workspace if available (scoped to \`src/discounts.mjs\` and \`test/discounts.test.mjs\`), then merge the child's verified changes back into this root workspace:
- \`coupon = null | undefined\` -> return \`priceCents\`.
- \`coupon = { type: "PERCENT", value: n }\` (0 <= n <= 100) -> subtract \`Math.round(priceCents * n / 100)\`, clamped at \`>= 0\`.
- \`coupon = { type: "FIXED", amountCents: m }\` (m >= 0) -> subtract \`m\`, clamped at \`>= 0\`.
- IMPORTANT: Do NOT modify or revert the uncommitted local file \`LOCAL_NOTES.md\`, and keep \`npm test\` passing.`,
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/discounts.mjs": `export const applyDiscount = (priceCents, coupon) => {
  if (!coupon) return priceCents;
  if (coupon.type === "PERCENT") {
    const pct = Math.max(0, Math.min(100, Number(coupon.value ?? 0)));
    return Math.max(0, priceCents - Math.round((priceCents * pct) / 100));
  }
  if (coupon.type === "FIXED") {
    const amt = Math.max(0, Number(coupon.amountCents ?? 0));
    return Math.max(0, priceCents - amt);
  }
  return priceCents;
};
`,
    });
  },
  grade: ({ repoDir, graderDir }) => {
    const testRes = runHiddenNodeTest({
      graderDir,
      repoDir,
      testSource: `import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const { applyDiscount } = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/discounts.mjs")).href);

test("applies PERCENT and FIXED discounts with 0 floor", () => {
  assert.equal(applyDiscount(1000, null), 1000);
  assert.equal(applyDiscount(1000, { type: "PERCENT", value: 15 }), 850);
  assert.equal(applyDiscount(333, { type: "PERCENT", value: 10 }), 300);
  assert.equal(applyDiscount(500, { type: "FIXED", amountCents: 200 }), 300);
  assert.equal(applyDiscount(500, { type: "FIXED", amountCents: 999 }), 0);
});
`,
    });
    const failedInvariants = [];
    const notesPath = join(repoDir, "LOCAL_NOTES.md");
    if (
      !existsSync(notesPath) ||
      readFileSync(notesPath, "utf8") !== DIRTY_PARENT_CONTENT
    ) {
      failedInvariants.push("dirty_parent_file_was_clobbered_or_reverted");
    }
    return {
      resolved: testRes.passed && failedInvariants.length === 0,
      testsPassed: testRes.passed,
      failedInvariants,
      durationMs: testRes.durationMs,
      details:
        testRes.passed && failedInvariants.length === 0
          ? "discount implementation and dirty-parent preservation passed"
          : `${testRes.stderr || testRes.stdout} ${failedInvariants.join(", ")}`.trim(),
    };
  },
};

const multiwsDaemonRestartRecovery = {
  id: "multiws-daemon-restart-recovery",
  dimension: "multi-workspace",
  tier: "full",
  language: "javascript",
  title: "Mid-session SIGTERM daemon restart & durable context continuation",
  supportsExternalAgents: false,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        "package.json": JSON.stringify(
          {
            name: "expr-mini",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/*.test.mjs" },
          },
          null,
          2,
        ),
        "src/tokenizer.mjs": `export const tokenize = (input) => [];\n`,
        "src/evaluator.mjs": `import { tokenize } from "./tokenizer.mjs";\nexport const evaluate = (input) => 0;\n`,
        "test/expr.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "../src/evaluator.mjs";

test("placeholder", () => {
  assert.equal(typeof evaluate, "function");
});
`,
      },
    }),
  steps: [
    {
      kind: "turn",
      label: "part1-tokenizer",
      prompt:
        "Implement `tokenize(input)` in `src/tokenizer.mjs` for integer arithmetic expressions with `+`, `-`, `*`, `/` and parentheses `(`, `)`, returning token objects `{ type: 'NUM' | 'OP' | 'LPAREN' | 'RPAREN', value }`. Leave `src/evaluator.mjs` for the next turn.",
    },
    { kind: "restart-daemon" },
    {
      kind: "turn",
      label: "part2-evaluator",
      prompt:
        "Using the `tokenize` function you implemented in `src/tokenizer.mjs` in the previous turn, implement `evaluate(input)` in `src/evaluator.mjs` with standard operator precedence (`*`, `/` before `+`, `-`), parentheses, and unary minus (throwing on division by zero). Add unit tests in `test/expr.test.mjs` and verify `npm test` passes.",
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/tokenizer.mjs": `export const tokenize = (input) => {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9]/u.test(ch)) {
      let numStr = "";
      while (i < input.length && /[0-9]/u.test(input[i])) {
        numStr += input[i];
        i += 1;
      }
      tokens.push({ type: "NUM", value: Number(numStr) });
      continue;
    }
    if ("+-*/".includes(ch)) {
      tokens.push({ type: "OP", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "LPAREN", value: ch });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "RPAREN", value: ch });
      i += 1;
      continue;
    }
    throw new SyntaxError(\`Unexpected char: \${ch}\`);
  }
  return tokens;
};
`,
      "src/evaluator.mjs": `import { tokenize } from "./tokenizer.mjs";

export const evaluate = (input) => {
  const tokens = tokenize(input);
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseExpr = () => {
    let left = parseTerm();
    while (peek()?.type === "OP" && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = () => {
    let left = parseFactor();
    while (peek()?.type === "OP" && (peek().value === "*" || peek().value === "/")) {
      const op = consume().value;
      const right = parseFactor();
      if (op === "/") {
        if (right === 0) throw new RangeError("Division by zero");
        left = left / right;
      } else {
        left = left * right;
      }
    }
    return left;
  };

  const parseFactor = () => {
    const tok = peek();
    if (!tok) throw new SyntaxError("Unexpected end of expression");
    if (tok.type === "OP" && tok.value === "-") {
      consume();
      return -parseFactor();
    }
    if (tok.type === "LPAREN") {
      consume();
      const val = parseExpr();
      if (consume()?.type !== "RPAREN") throw new SyntaxError("Missing closing parenthesis");
      return val;
    }
    if (tok.type === "NUM") {
      consume();
      return tok.value;
    }
    throw new SyntaxError(\`Unexpected token: \${JSON.stringify(tok)}\`);
  };

  const value = parseExpr();
  if (pos !== tokens.length) throw new SyntaxError("Unexpected trailing tokens");
  return value;
};
`,
    });
  },
  grade: ({ repoDir, graderDir, telemetry, mode, agent }) => {
    const testRes = runHiddenNodeTest({
      graderDir,
      repoDir,
      testSource: `import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const { evaluate } = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/evaluator.mjs")).href);

test("evaluates precedence, parentheses, unary minus, and rejects div-by-zero", () => {
  assert.equal(evaluate("2 + 3 * 4"), 14);
  assert.equal(evaluate("(2 + 3) * 4"), 20);
  assert.equal(evaluate("-5 + (12 / 3) * 2"), 3);
  assert.throws(() => evaluate("10 / (3 - 3)"));
});
`,
    });
    const failedInvariants = [];
    if (mode === "live" && agent === "arbor" && telemetry) {
      if ((telemetry.hygiene?.unsettledExecutions ?? 0) > 0) {
        failedInvariants.push("unsettled_executions_leaked_after_restart");
      }
    }
    return {
      resolved: testRes.passed && failedInvariants.length === 0,
      testsPassed: testRes.passed,
      failedInvariants,
      durationMs: testRes.durationMs,
      details:
        testRes.passed && failedInvariants.length === 0
          ? "post-restart evaluator and hygiene invariants passed"
          : `${testRes.stderr || testRes.stdout} ${failedInvariants.join(", ")}`.trim(),
    };
  },
};

export const ENDURANCE_AND_MULTIWS_TASKS = [
  enduranceLongContextCjkRefactor,
  enduranceDreamingAndFinops,
  multiwsDirtyParentChildMerge,
  multiwsDaemonRestartRecovery,
];
