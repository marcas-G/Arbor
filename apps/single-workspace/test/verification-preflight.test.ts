import type {
  OsEnforcedSandboxProcessPolicy,
  SandboxHandle,
  SandboxProcessPortService,
} from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { runVerificationPreflight } from "../src/sandbox/verification-preflight.js";

const fakePolicy = {} as OsEnforcedSandboxProcessPolicy;
const fakeHandle = {
  handleId: "sbx_test",
  rootPath: "/tmp/test",
  mounts: [],
  writableRegions: [],
} as SandboxHandle;

describe("B1-1: Phase 0 deterministic verification pre-flight", () => {
  it("short-circuits on the first failing command with zero extra executions", async () => {
    const executed: string[] = [];
    const sandboxProcess: SandboxProcessPortService = {
      capabilities: () => Effect.succeed([]),
      run: (req) =>
        Effect.sync(() => {
          const cmd = req.args[1] ?? "";
          executed.push(cmd);
          if (cmd === "pytest tests/fail.py") {
            return {
              _tag: "Completed" as const,
              exitCode: 1,
              stdout: "FAILED test_edge_case",
              stderr: "AssertionError: 1 != 2",
              timedOut: false,
              truncated: false,
            };
          }
          return {
            _tag: "Completed" as const,
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            timedOut: false,
            truncated: false,
          };
        }),
    };

    const summary = await Effect.runPromise(
      runVerificationPreflight({
        commands: ["pytest tests/fail.py", "pytest tests/should-not-run.py"],
        policy: fakePolicy,
        handle: fakeHandle,
        sandboxProcess,
      }),
    );

    expect(summary.allPassed).toBe(false);
    expect(executed).toEqual(["pytest tests/fail.py"]);
    expect(summary.results).toHaveLength(1);
    expect(summary.formattedEvidence).toContain("FAILED");
    expect(summary.formattedEvidence).toContain("AssertionError: 1 != 2");
  });

  it("runs all commands and formats tool-bound evidence when all pass", async () => {
    const sandboxProcess: SandboxProcessPortService = {
      capabilities: () => Effect.succeed([]),
      run: () =>
        Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "3 passed in 0.12s",
          stderr: "",
          timedOut: false,
          truncated: false,
        }),
    };

    const summary = await Effect.runPromise(
      runVerificationPreflight({
        commands: ["pytest -q tests/a.py", "pytest -q tests/b.py"],
        policy: fakePolicy,
        handle: fakeHandle,
        sandboxProcess,
      }),
    );

    expect(summary.allPassed).toBe(true);
    expect(summary.results).toHaveLength(2);
    expect(summary.formattedEvidence).toContain("ALL PASSED");
    expect(summary.formattedEvidence).toContain("3 passed in 0.12s");
  });
});
