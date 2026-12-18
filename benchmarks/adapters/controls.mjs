import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const oracleAdapter = {
  name: "oracle",
  version: () => "swe-bench-pro-v2-gold-patch",

  async run({ task, repoDir }) {
    const startMs = Date.now();
    if (!task.goldPatchPath) {
      return {
        status: "error",
        timedOut: false,
        durationMs: Date.now() - startMs,
        usage: { totalTokens: 0, turns: 0 },
        extra: {},
        error: "gold_patch.diff missing for task",
      };
    }
    const patch = readFileSync(task.goldPatchPath, "utf8");
    const apply = spawnSync("git", ["apply", "--verbose", "-"], {
      cwd: repoDir,
      input: patch,
      encoding: "utf8",
    });
    return {
      status: apply.status === 0 ? "ok" : "error",
      timedOut: false,
      durationMs: Date.now() - startMs,
      usage: { totalTokens: 0, turns: 0 },
      extra: { exitCode: apply.status },
      error: apply.status === 0 ? null : apply.stderr,
    };
  },
};

export const nopAdapter = {
  name: "nop",
  version: () => "empty-patch-baseline",

  async run() {
    return {
      status: "ok",
      timedOut: false,
      durationMs: 0,
      usage: { totalTokens: 0, turns: 0 },
      extra: {},
      error: null,
    };
  },
};
