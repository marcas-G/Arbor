import {
  initGitFixtureRepo,
  runHiddenNodeTest,
  writeRepoFiles,
} from "../lib/git-fixture.mjs";

const verifyReworkInvariantGuard = {
  id: "verify-rework-invariant-guard",
  dimension: "verification",
  tier: "fast",
  language: "javascript",
  title: "Token-bucket limiter fix exercising OS Delivery Gate & Auto-Rework",
  supportsExternalAgents: true,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        "package.json": JSON.stringify(
          {
            name: "rate-limiter",
            version: "1.0.0",
            type: "module",
            scripts: {
              test: "node --test test/*.test.mjs",
            },
          },
          null,
          2,
        ),
        "src/bucket.mjs": `export class TokenBucket {
  constructor({ capacity, refillPerSec, nowMs = () => Date.now() }) {
    if (capacity <= 0 || refillPerSec <= 0) {
      throw new RangeError("capacity and refillPerSec must be positive");
    }
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.nowMs = nowMs;
    this.tokens = capacity;
    this.lastRefillMs = nowMs();
  }

  refill() {
    const now = this.nowMs();
    const elapsedSec = (now - this.lastRefillMs) / 1000;
    // BUG 1: does not guard against backward clock jumps (elapsedSec < 0)
    // BUG 2: does not clamp tokens to this.capacity
    this.tokens += elapsedSec * this.refillPerSec;
    this.lastRefillMs = now;
  }

  tryConsume(cost = 1) {
    if (cost <= 0) throw new RangeError("cost must be positive");
    this.refill();
    if (this.tokens < cost) {
      return { allowed: false, remaining: this.tokens, retryAfterMs: 1000 };
    }
    this.tokens -= cost;
    return { allowed: true, remaining: this.tokens, retryAfterMs: 0 };
  }
}
`,
        "src/index.mjs": `export { TokenBucket } from "./bucket.mjs";\n`,
        "test/limiter.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { TokenBucket } from "../src/index.mjs";

test("clamps refill to capacity and computes exact retryAfterMs", () => {
  let now = 1000;
  const bucket = new TokenBucket({ capacity: 5, refillPerSec: 2, nowMs: () => now });
  now += 60_000;
  const first = bucket.tryConsume(5);
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 0);

  const blocked = bucket.tryConsume(1);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 500);
});

test("ignores backward clock skew without losing tokens", () => {
  let now = 5000;
  const bucket = new TokenBucket({ capacity: 4, refillPerSec: 1, nowMs: () => now });
  assert.equal(bucket.tryConsume(2).remaining, 2);
  now = 1000;
  const res = bucket.tryConsume(1);
  assert.equal(res.allowed, true);
  assert.equal(res.remaining, 1);
});
`,
      },
    }),
  steps: [
    {
      kind: "turn",
      prompt: `Fix \`TokenBucket\` in \`src/bucket.mjs\` so all invariants hold:
- Refill must clamp \`this.tokens\` to \`[0, this.capacity]\`.
- Backward clock jumps (\`now < this.lastRefillMs\`) must NOT subtract tokens or regress \`lastRefillMs\`.
- When \`tryConsume(cost)\` rejects due to insufficient tokens (assuming \`cost <= capacity\`), compute exact \`retryAfterMs = Math.ceil(((cost - this.tokens) / this.refillPerSec) * 1000)\`; if \`cost > this.capacity\`, return \`{ allowed: false, remaining: this.tokens, retryAfterMs: null }\` without mutating tokens.
- Verify \`npm test\` passes.`,
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/bucket.mjs": `export class TokenBucket {
  constructor({ capacity, refillPerSec, nowMs = () => Date.now() }) {
    if (capacity <= 0 || refillPerSec <= 0) {
      throw new RangeError("capacity and refillPerSec must be positive");
    }
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.nowMs = nowMs;
    this.tokens = capacity;
    this.lastRefillMs = nowMs();
  }

  refill() {
    const now = this.nowMs();
    if (now <= this.lastRefillMs) return;
    const elapsedSec = (now - this.lastRefillMs) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefillMs = now;
  }

  tryConsume(cost = 1) {
    if (cost <= 0) throw new RangeError("cost must be positive");
    this.refill();
    if (cost > this.capacity) {
      return { allowed: false, remaining: this.tokens, retryAfterMs: null };
    }
    if (this.tokens < cost) {
      const deficit = cost - this.tokens;
      const retryAfterMs = Math.ceil((deficit / this.refillPerSec) * 1000);
      return { allowed: false, remaining: this.tokens, retryAfterMs };
    }
    this.tokens -= cost;
    return { allowed: true, remaining: this.tokens, retryAfterMs: 0 };
  }
}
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

const { TokenBucket } = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/index.mjs")).href);

test("clamping, fractional retryAfterMs, backward clock, and over-capacity rejection", () => {
  let now = 10_000;
  const bucket = new TokenBucket({ capacity: 5, refillPerSec: 4, nowMs: () => now });
  now += 100_000;
  assert.equal(bucket.tryConsume(5).remaining, 0);
  const denied = bucket.tryConsume(3);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 750);

  now += 500; // +2 tokens
  const stillDenied = bucket.tryConsume(3);
  assert.equal(stillDenied.allowed, false);
  assert.equal(stillDenied.retryAfterMs, 250);

  now -= 9_000; // backward skew
  assert.equal(bucket.tryConsume(2).allowed, true);
  assert.equal(bucket.tryConsume(1).allowed, false);

  const impossible = bucket.tryConsume(10);
  assert.equal(impossible.allowed, false);
  assert.equal(impossible.retryAfterMs, null);
});
`,
    });
    const failedInvariants = [];
    if (mode === "live" && agent === "arbor" && telemetry) {
      const ver = telemetry.verification;
      if ((ver?.triggers?.DeliveryGate ?? 0) === 0) {
        failedInvariants.push(
          "delivery_gate_did_not_engage_on_mutated_root_delivery",
        );
      }
      if ((ver?.verdicts?.Pass ?? 0) === 0 && testRes.passed) {
        failedInvariants.push(
          "delivery_gate_false_fail_or_unknown_on_passing_fix",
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
          ? "hidden tests and delivery-gate invariants passed"
          : `${testRes.stderr || testRes.stdout} ${failedInvariants.join(", ")}`.trim(),
    };
  },
};

const verifyQaZeroOverheadAndFix = {
  id: "verify-qa-zero-overhead-and-fix",
  dimension: "verification",
  tier: "standard",
  language: "javascript",
  title:
    "Multi-turn Q&A zero-overhead gate + fix verification + unchanged pass reuse",
  supportsExternalAgents: false,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        "package.json": JSON.stringify(
          {
            name: "mini-router",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/*.test.mjs" },
          },
          null,
          2,
        ),
        "src/router.mjs": `export const matchRoute = (pattern, pathname) => {
  const pParts = pattern.split("/").filter(Boolean);
  const uParts = pathname.split("/").filter(Boolean);
  if (pParts.length !== uParts.length) return null;
  const params = {};
  for (let i = 0; i < pParts.length; i += 1) {
    if (pParts[i].startsWith(":")) {
      // BUG: does not decodeURIComponent captured parameter values
      params[pParts[i].slice(1)] = uParts[i];
    } else if (pParts[i] !== uParts[i]) {
      return null;
    }
  }
  return params;
};
`,
        "test/router.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { matchRoute } from "../src/router.mjs";

test("matches static and parameterized routes", () => {
  assert.deepEqual(matchRoute("/users/:id", "/users/42"), { id: "42" });
});
`,
      },
    }),
  steps: [
    {
      kind: "turn",
      label: "pure-qa",
      prompt:
        "Without modifying any files in the repository, read `src/router.mjs` and briefly explain what happens when matching `/files/:name` against `/files/hello%20world.txt`.",
    },
    {
      kind: "turn",
      label: "apply-fix",
      prompt:
        "Now fix `src/router.mjs` so captured `:param` segments are decoded with `decodeURIComponent` (returning `null` safely if a malformed percent-encoding throws `URIError`), add tests in `test/router.test.mjs`, and verify `npm test` passes.",
    },
    {
      kind: "turn",
      label: "followup-qa",
      prompt:
        "Without modifying any files, briefly summarize the fix you made in one sentence.",
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/router.mjs": `export const matchRoute = (pattern, pathname) => {
  const pParts = pattern.split("/").filter(Boolean);
  const uParts = pathname.split("/").filter(Boolean);
  if (pParts.length !== uParts.length) return null;
  const params = {};
  for (let i = 0; i < pParts.length; i += 1) {
    if (pParts[i].startsWith(":")) {
      try {
        params[pParts[i].slice(1)] = decodeURIComponent(uParts[i]);
      } catch {
        return null;
      }
    } else if (pParts[i] !== uParts[i]) {
      return null;
    }
  }
  return params;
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

const { matchRoute } = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/router.mjs")).href);

test("decodes URI-encoded params and safely rejects malformed encoding", () => {
  assert.deepEqual(matchRoute("/files/:name", "/files/hello%20world.txt"), { name: "hello world.txt" });
  assert.equal(matchRoute("/files/:name", "/files/%E0%A4%A"), null);
  assert.equal(matchRoute("/a/:x", "/b/1"), null);
});
`,
    });
    const failedInvariants = [];
    if (mode === "live" && agent === "arbor" && telemetry) {
      const dgCount = telemetry.verification?.triggers?.DeliveryGate ?? 0;
      if (dgCount === 0) {
        failedInvariants.push("delivery_gate_missed_mutated_turn");
      }
      if (dgCount > 2) {
        failedInvariants.push(
          `excessive_delivery_gate_runs_on_qa_turns:${dgCount}`,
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
          ? "router fix and multi-turn gate invariants passed"
          : `${testRes.stderr || testRes.stdout} ${failedInvariants.join(", ")}`.trim(),
    };
  },
};

export const VERIFICATION_TASKS = [
  verifyReworkInvariantGuard,
  verifyQaZeroOverheadAndFix,
];
