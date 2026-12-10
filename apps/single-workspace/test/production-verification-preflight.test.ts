import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { runProductionVerificationPreflight } from "../src/production/verification-preflight-runner.js";

describe("Production Phase 0 Verification Pre-flight Runner", () => {
  const makeBaseVerification = (preflightCommands?: ReadonlyArray<string>) =>
    ({
      verificationId: "ver_01960000-0000-7000-8000-000000000001",
      projectId: "prj_01960000-0000-7000-8000-000000000001",
      workId: "wrk_01960000-0000-7000-8000-000000000001",
      targetWorkRevision: 0,
      ownerWorkspaceId: "ws_01960000-0000-7000-8000-000000000001",
      verificationExecutionIds: ["exe_01960000-0000-7000-8000-000000000001"],
      state: { status: "Open" as const },
      missionSnapshot: {
        goal: "Verify feature implementation",
        criteria: [
          {
            criterionId: "c1",
            requirement: "Unit tests pass",
            required: true,
          },
        ],
        riskRequirements: [],
        ...(preflightCommands !== undefined ? { preflightCommands } : {}),
      },
      evidenceRefs: [],
      summaryRef: null,
      criteriaResults: null,
      snapshotStatus: "Pending" as const,
      createdAt: "2026-12-10T00:00:00.000Z",
    }) as never;

  it("fast-fails and concludes Fail via CommandGateway with 0 LLM calls when a preflight command fails", async () => {
    const submittedCommands: string[] = [];
    const settledExecutions: string[] = [];
    let execExists = false;

    const outcome = await Effect.runPromise(
      runProductionVerificationPreflight(
        {
          verification: makeBaseVerification(["pytest -q"]),
          projectId: "prj_01960000-0000-7000-8000-000000000001" as never,
          ownerWorkspaceId: "ws_01960000-0000-7000-8000-000000000001" as never,
          verifierExecutionId:
            "exe_01960000-0000-7000-8000-000000000001" as never,
        },
        {
          executePreflight: () =>
            Effect.succeed({
              allPassed: false,
              results: [
                {
                  command: "pytest -q",
                  exitCode: 1,
                  timedOut: false,
                  stdoutExcerpt: "FAILED tests/test_core.py::test_feature",
                  stderrExcerpt: "",
                  durationMs: 120,
                },
              ],
              formattedEvidence:
                "[Phase 0 Deterministic Verification Pre-flight: FAILED]\n1. `pytest -q` -> exitCode=1",
            }),
          gateway: {
            execute: (envelope: { commandType: string }) => {
              submittedCommands.push(envelope.commandType);
              if (envelope.commandType === "AdmitExecution") execExists = true;
              return Effect.succeed({
                resolution: { _tag: "Committed", result: {} },
              } as never);
            },
          } as never,
          verifications: {
            findById: () =>
              Effect.succeed(Option.some(makeBaseVerification(["pytest -q"]))),
            bindExecution: () => Effect.void,
          } as never,
          executions: {
            findById: () =>
              Effect.succeed(
                execExists ? Option.some({} as never) : Option.none(),
              ),
            tryAcquireLease: () =>
              Effect.succeed(
                Option.some({
                  generation: 1,
                  workerId: "arbor-preflight",
                  workerIncarnationId: "arbor-preflight-1",
                  expiresAt: "2026-12-10T01:00:00.000Z",
                } as never),
              ),
            settle: (execId: string) => {
              settledExecutions.push(execId);
              return Effect.void;
            },
          } as never,
          tx: { transact: (eff: Effect.Effect<unknown>) => eff } as never,
          clock: {
            now: () => Effect.succeed("2026-12-10T00:00:01.000Z"),
          } as never,
          principal: "system:arbor" as never,
        },
      ),
    );

    expect(outcome._tag).toBe("FailedAndConcluded");
    expect(submittedCommands).toContain("RecordVerificationEvidence");
    expect(submittedCommands).toContain("ConcludeVerification");
    expect(settledExecutions).toEqual([
      "exe_01960000-0000-7000-8000-000000000001",
    ]);
  });

  it("returns Passed with formatted evidence to seed Phase 1 LLM Verifier", async () => {
    const outcome = await Effect.runPromise(
      runProductionVerificationPreflight(
        {
          verification: makeBaseVerification(["pytest -q"]),
          projectId: "prj_01960000-0000-7000-8000-000000000001" as never,
          ownerWorkspaceId: "ws_01960000-0000-7000-8000-000000000001" as never,
          verifierExecutionId:
            "exe_01960000-0000-7000-8000-000000000001" as never,
        },
        {
          executePreflight: () =>
            Effect.succeed({
              allPassed: true,
              results: [
                {
                  command: "pytest -q",
                  exitCode: 0,
                  timedOut: false,
                  stdoutExcerpt: "12 passed in 0.42s",
                  stderrExcerpt: "",
                  durationMs: 420,
                },
              ],
              formattedEvidence:
                "[Phase 0 Deterministic Verification Pre-flight: ALL PASSED]\n1. `pytest -q` -> exitCode=0\nstdout:\n12 passed in 0.42s",
            }),
          gateway: {} as never,
          verifications: {} as never,
          executions: {
            findById: () => Effect.succeed(Option.none()),
          } as never,
          tx: { transact: (eff: Effect.Effect<unknown>) => eff } as never,
          clock: {
            now: () => Effect.succeed("2026-12-10T00:00:01.000Z"),
          } as never,
          principal: "system:arbor" as never,
        },
      ),
    );

    expect(outcome._tag).toBe("Passed");
    if (outcome._tag === "Passed") {
      expect(outcome.formattedEvidence).toContain("ALL PASSED");
      expect(outcome.formattedEvidence).toContain("12 passed");
    }
  });
});
