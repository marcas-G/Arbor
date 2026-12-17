import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeOrphanVerificationRecovery } from "../src/production/daemon-sweeps.js";
import {
  cleanupOrphanVerificationDirectories,
  MAX_ORPHAN_VERIFICATION_RETRIES,
  ORPHAN_VERIFICATION_GRACE_WINDOW_MS,
  registerActiveVerificationRun,
  shouldAutoRetryOrphanedVerification,
  unregisterActiveVerificationRun,
} from "../src/sandbox/verification-runtime-directory.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("orphan verification cleanup and retry cap (BE-P1-06 / BE-P1-16)", () => {
  it("enforces MAX_ORPHAN_VERIFICATION_RETRIES = 2", () => {
    expect(MAX_ORPHAN_VERIFICATION_RETRIES).toBe(2);
    expect(shouldAutoRetryOrphanedVerification(0)).toBe(true);
    expect(shouldAutoRetryOrphanedVerification(1)).toBe(true);
    expect(shouldAutoRetryOrphanedVerification(2)).toBe(false);
    expect(shouldAutoRetryOrphanedVerification(3)).toBe(false);
  });

  it("cleans stale ver_* and verification-* directories while preserving active ones and never following symlinks", () => {
    const runtimeDir = makeTempDir("arbor-ver-runs-");
    const outsideDir = makeTempDir("arbor-ver-outside-");
    const outsideSentinel = join(outsideDir, "keep.txt");
    writeFileSync(outsideSentinel, "precious");

    const staleVer = join(
      runtimeDir,
      "ver_00000000-0000-7000-8000-000000000001",
    );
    const activeVer = join(
      runtimeDir,
      "ver_00000000-0000-7000-8000-000000000002",
    );
    const legacyStale = join(runtimeDir, "verification-legacy123");
    const unrelatedDir = join(runtimeDir, "custom-notes");
    mkdirSync(staleVer, { mode: 0o700 });
    mkdirSync(activeVer, { mode: 0o700 });
    mkdirSync(legacyStale, { mode: 0o700 });
    mkdirSync(unrelatedDir, { mode: 0o700 });
    const oldTime = new Date(
      Date.now() - ORPHAN_VERIFICATION_GRACE_WINDOW_MS - 30_000,
    );
    utimesSync(staleVer, oldTime, oldTime);
    utimesSync(legacyStale, oldTime, oldTime);
    symlinkSync(
      outsideDir,
      join(runtimeDir, "ver_00000000-0000-7000-8000-000000000099"),
    );

    const removed = cleanupOrphanVerificationDirectories(
      runtimeDir,
      new Set(["ver_00000000-0000-7000-8000-000000000002"]),
    );

    expect([...removed].sort()).toEqual([
      "ver_00000000-0000-7000-8000-000000000001",
      "verification-legacy123",
    ]);
    expect(existsSync(staleVer)).toBe(false);
    expect(existsSync(legacyStale)).toBe(false);
    expect(existsSync(activeVer)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(outsideSentinel)).toBe(true);
  });

  it("skips directories in the 60s grace window and process-local in-flight verification runs (P0-2)", () => {
    const runtimeDir = makeTempDir("arbor-ver-inflight-");
    const freshVerId = "ver_00000000-0000-7000-8000-0000000000a1";
    const inFlightVerId = "ver_00000000-0000-7000-8000-0000000000a2";
    const freshVerDir = join(runtimeDir, freshVerId);
    const inFlightVerDir = join(runtimeDir, inFlightVerId);
    mkdirSync(freshVerDir, { mode: 0o700 });
    mkdirSync(inFlightVerDir, { mode: 0o700 });

    const oldTime = new Date(
      Date.now() - ORPHAN_VERIFICATION_GRACE_WINDOW_MS - 60_000,
    );
    utimesSync(inFlightVerDir, oldTime, oldTime);

    registerActiveVerificationRun(inFlightVerId);
    try {
      const removedWhileActive = cleanupOrphanVerificationDirectories(
        runtimeDir,
        new Set(),
      );
      expect(removedWhileActive).toEqual([]);
      expect(existsSync(freshVerDir)).toBe(true);
      expect(existsSync(inFlightVerDir)).toBe(true);
    } finally {
      unregisterActiveVerificationRun(inFlightVerId);
    }

    const removedAfterRelease = cleanupOrphanVerificationDirectories(
      runtimeDir,
      new Set(),
    );
    expect(removedAfterRelease).toEqual([inFlightVerId]);
    expect(existsSync(inFlightVerDir)).toBe(false);
    expect(existsSync(freshVerDir)).toBe(true);
  });

  it("retries orphaned open verifications up to cap and escalates once cap is reached", async () => {
    const runtimeDir = makeTempDir("arbor-orphan-recovery-");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000010",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_00000000-0000-7000-8000-000000000011",
    );
    const workId = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000012");
    const verRetryable = parse(VerificationId)(
      "ver_00000000-0000-7000-8000-000000000013",
    );
    const verCapped = parse(VerificationId)(
      "ver_00000000-0000-7000-8000-000000000014",
    );
    const exe1 = parse(ExecutionId)("exe_00000000-0000-7000-8000-000000000015");
    const exe2 = parse(ExecutionId)("exe_00000000-0000-7000-8000-000000000016");
    mkdirSync(join(runtimeDir, verRetryable), { mode: 0o700 });
    mkdirSync(join(runtimeDir, verCapped), { mode: 0o700 });
    const oldTime = new Date(
      Date.now() - ORPHAN_VERIFICATION_GRACE_WINDOW_MS - 30_000,
    );
    utimesSync(join(runtimeDir, verRetryable), oldTime, oldTime);
    utimesSync(join(runtimeDir, verCapped), oldTime, oldTime);

    const submittedRetries: string[] = [];
    let idCounter = 1;
    const makeRecovery = (
      openVerId: VerificationId,
      settledExeId: ExecutionId,
      priorCount: number,
    ) =>
      makeOrphanVerificationRecovery({
        sql: {
          unsafe: () =>
            Effect.succeed([
              { verification_id: openVerId, project_id: projectId },
            ]),
        } as never,
        tx: {
          transact: (eff: Effect.Effect<unknown, unknown, TransactionScope>) =>
            Effect.provideService(eff, TransactionScope, {
              session: { id: "tx" },
            } as never),
        } as never,
        verifications: {
          findById: () =>
            Effect.succeed(
              Option.some({
                verificationId: openVerId,
                workId,
                ownerWorkspaceId: workspaceId,
                targetWorkRevision: parse(WorkRevision)(1),
                verificationExecutionIds: [settledExeId],
                state: { status: "Open" as const },
              }),
            ),
          listByWork: () =>
            Effect.succeed([
              {
                verificationId: openVerId,
                targetWorkRevision: parse(WorkRevision)(1),
              },
              ...Array.from({ length: priorCount }, (_, i) => ({
                verificationId: `ver_00000000-0000-7000-8000-00000000010${i}`,
                targetWorkRevision: parse(WorkRevision)(1),
              })),
            ]),
        } as never,
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId: settledExeId,
                state: {
                  status: "Settled" as const,
                  settlement: { _tag: "Aborted" as const },
                },
              }),
            ),
        } as never,
        gateway: {
          execute: (envelope: {
            readonly commandType: string;
            readonly payload: { readonly verificationId: string };
          }) =>
            Effect.sync(() => {
              submittedRetries.push(envelope.payload.verificationId);
              return { resolution: { _tag: "Committed" } };
            }),
        } as never,
        clock: {
          now: () => Effect.succeed("2026-12-02T00:00:00.000Z"),
        } as never,
        ids: {
          generate: (prefix: string) =>
            Effect.succeed(`${prefix}_${idCounter++}` as never),
        } as never,
        principal: parse(Principal)("system:daemon"),
        runtimeDirectory: runtimeDir,
      });

    const retried = await Effect.runPromise(
      makeRecovery(verRetryable, exe1, 1),
    );
    expect(retried.retriedVerificationIds).toEqual([verRetryable]);
    expect(retried.escalatedVerificationIds).toEqual([]);
    expect(retried.cleanedDirectories).toContain(verRetryable);
    expect(submittedRetries).toEqual([verRetryable]);

    const escalated = await Effect.runPromise(makeRecovery(verCapped, exe2, 2));
    expect(escalated.retriedVerificationIds).toEqual([]);
    expect(escalated.escalatedVerificationIds).toEqual([verCapped]);
    expect(submittedRetries).toEqual([verRetryable]);
  });

  it("ignores normal Fail verifications when counting orphan retries and stops after 2 Orphaned retries", async () => {
    const runtimeDir = makeTempDir("arbor-orphan-fail-cap-");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000020",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_00000000-0000-7000-8000-000000000021",
    );
    const workId = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000022");
    const openVerId = parse(VerificationId)(
      "ver_00000000-0000-7000-8000-000000000023",
    );
    const settledExeId = parse(ExecutionId)(
      "exe_00000000-0000-7000-8000-000000000024",
    );
    const retried: string[] = [];
    let counter = 1;

    const runWithPriors = (
      priors: ReadonlyArray<{
        readonly verificationId: string;
        readonly conclusionReason: "Orphaned" | null;
      }>,
    ) =>
      Effect.runPromise(
        makeOrphanVerificationRecovery({
          sql: {
            unsafe: () =>
              Effect.succeed([
                { verification_id: openVerId, project_id: projectId },
              ]),
          } as never,
          tx: {
            transact: (
              eff: Effect.Effect<unknown, unknown, TransactionScope>,
            ) =>
              Effect.provideService(eff, TransactionScope, {
                session: { id: "tx" },
              } as never),
          } as never,
          verifications: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  verificationId: openVerId,
                  workId,
                  ownerWorkspaceId: workspaceId,
                  targetWorkRevision: parse(WorkRevision)(1),
                  verificationExecutionIds: [settledExeId],
                  state: { status: "Open" as const },
                }),
              ),
            listByWork: () =>
              Effect.succeed([
                {
                  verificationId: openVerId,
                  targetWorkRevision: parse(WorkRevision)(1),
                  state: { status: "Open" as const },
                },
                ...priors.map((p) => ({
                  verificationId: p.verificationId,
                  targetWorkRevision: parse(WorkRevision)(1),
                  state: {
                    status: "Concluded" as const,
                    verdict:
                      p.conclusionReason === "Orphaned" ? "Unknown" : "Fail",
                    conclusionReason: p.conclusionReason,
                  },
                })),
              ]),
          } as never,
          executions: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  executionId: settledExeId,
                  state: {
                    status: "Settled" as const,
                    settlement: {
                      _tag: "Failed" as const,
                      failure: {
                        _tag: "ExecutionFailure" as const,
                        reason: "ProviderFailure:StreamInterrupted",
                      },
                    },
                  },
                }),
              ),
          } as never,
          gateway: {
            execute: (envelope: {
              readonly payload: { readonly verificationId: string };
            }) =>
              Effect.sync(() => {
                retried.push(envelope.payload.verificationId);
                return { resolution: { _tag: "Committed" } };
              }),
          } as never,
          clock: {
            now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
          } as never,
          ids: {
            generate: (prefix: string) =>
              Effect.succeed(`${prefix}_${counter++}` as never),
          } as never,
          principal: parse(Principal)("system:daemon"),
          runtimeDirectory: runtimeDir,
        }),
      );

    // 3 prior normal Fail verdicts should NOT block orphan self-healing
    const withNormalFails = await runWithPriors([
      { verificationId: "ver_f1", conclusionReason: null },
      { verificationId: "ver_f2", conclusionReason: null },
      { verificationId: "ver_f3", conclusionReason: null },
    ]);
    expect(withNormalFails.retriedVerificationIds).toEqual([openVerId]);
    expect(withNormalFails.escalatedVerificationIds).toEqual([]);

    // 2 prior Orphaned retries DO exhaust the cap
    const withTwoOrphans = await runWithPriors([
      { verificationId: "ver_o1", conclusionReason: "Orphaned" },
      { verificationId: "ver_o2", conclusionReason: "Orphaned" },
    ]);
    expect(withTwoOrphans.retriedVerificationIds).toEqual([]);
    expect(withTwoOrphans.escalatedVerificationIds).toEqual([openVerId]);
  });

  it("refuses auto-retry and escalates on non-retryable provider/outcome failures or active SandboxProviderUnavailable", async () => {
    const runtimeDir = makeTempDir("arbor-orphan-fail-closed-");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000030",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_00000000-0000-7000-8000-000000000031",
    );
    const workId = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000032");
    const openVerId = parse(VerificationId)(
      "ver_00000000-0000-7000-8000-000000000033",
    );
    const settledExeId = parse(ExecutionId)(
      "exe_00000000-0000-7000-8000-000000000034",
    );

    const runCase = (
      settlement: unknown,
      sandboxUnavailableFactsForWs: ReadonlyArray<{
        workspaceId: WorkspaceId;
      }> = [],
    ) => {
      let gatewayCalled = 0;
      return Effect.runPromise(
        makeOrphanVerificationRecovery({
          sql: {
            unsafe: () =>
              Effect.succeed([
                { verification_id: openVerId, project_id: projectId },
              ]),
          } as never,
          tx: {
            transact: (
              eff: Effect.Effect<unknown, unknown, TransactionScope>,
            ) =>
              Effect.provideService(eff, TransactionScope, {
                session: { id: "tx" },
              } as never),
          } as never,
          verifications: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  verificationId: openVerId,
                  workId,
                  ownerWorkspaceId: workspaceId,
                  targetWorkRevision: parse(WorkRevision)(1),
                  verificationExecutionIds: [settledExeId],
                  state: { status: "Open" as const },
                }),
              ),
            listByWork: () => Effect.succeed([]),
          } as never,
          executions: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  executionId: settledExeId,
                  state: {
                    status: "Settled" as const,
                    settlement,
                  },
                }),
              ),
          } as never,
          sandboxUnavailableFacts: Option.some({
            list: () => Effect.succeed(sandboxUnavailableFactsForWs),
          } as never),
          gateway: {
            execute: () => {
              gatewayCalled += 1;
              return Effect.succeed({ resolution: { _tag: "Committed" } });
            },
          } as never,
          clock: {
            now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
          } as never,
          ids: {
            generate: (prefix: string) =>
              Effect.succeed(`${prefix}_1` as never),
          } as never,
          principal: parse(Principal)("system:daemon"),
          runtimeDirectory: runtimeDir,
        }),
      ).then((res) => ({ ...res, gatewayCalled }));
    };

    for (const reason of [
      "ProviderFailure:ProviderUnavailable",
      "ProviderFailure:AuthenticationFailed",
      "ProviderFailure:AuthorizationFailed",
      "ProviderFailure:QuotaExceeded",
      "ProviderFailure:RequestRejected",
      "ProviderFailure:ContextLimitExceeded",
    ]) {
      const res = await runCase({
        _tag: "Failed",
        failure: { _tag: "ExecutionFailure", reason },
      });
      expect(res.gatewayCalled).toBe(0);
      expect(res.retriedVerificationIds).toEqual([]);
      expect(res.escalatedVerificationIds).toEqual([openVerId]);
    }

    const unknownRes = await runCase({
      _tag: "OutcomeUnknown",
      reconciliation: {
        _tag: "ReconciliationRequired",
        invocationRefs: [],
      },
    });
    expect(unknownRes.gatewayCalled).toBe(0);
    expect(unknownRes.escalatedVerificationIds).toEqual([openVerId]);

    const sandboxBlockedRes = await runCase(
      {
        _tag: "Failed",
        failure: {
          _tag: "ExecutionFailure",
          reason: "ProviderFailure:StreamInterrupted",
        },
      },
      [{ workspaceId }],
    );
    expect(sandboxBlockedRes.gatewayCalled).toBe(0);
    expect(sandboxBlockedRes.escalatedVerificationIds).toEqual([openVerId]);
  });
});

describe("Orphan workspace-level verification recovery (work_id IS NULL / DeliveryGate)", () => {
  const projectId = parse(ProjectId)(
    "prj_01950000-0000-7000-8000-00000000e000",
  );
  const verifyWsId = parse(WorkspaceId)(
    "ws_01950000-0000-7000-8000-00000000e001",
  );
  const openVerId = parse(VerificationId)(
    "ver_01950000-0000-7000-8000-00000000e002",
  );
  const settledExeId = parse(ExecutionId)(
    "exe_01950000-0000-7000-8000-00000000e003",
  );

  it("concludes Unknown(Orphaned) and restarts DeliveryGate verification under retry cap, and stops without wedging once cap is reached", async () => {
    const runtimeDir = makeTempDir("arbor-ws-orphan-recovery-");
    const runWithPriors = async (priorOrphanCount: number) => {
      const commands: Array<{
        readonly commandType: string;
        readonly payload: Record<string, unknown>;
      }> = [];
      let counter = 1;
      const result = await Effect.runPromise(
        makeOrphanVerificationRecovery({
          sql: {
            unsafe: () =>
              Effect.succeed([
                { verification_id: openVerId, project_id: projectId },
              ]),
          } as never,
          tx: {
            transact: (
              eff: Effect.Effect<unknown, unknown, TransactionScope>,
            ) =>
              Effect.provideService(eff, TransactionScope, {
                session: { id: "tx" },
              } as never),
          } as never,
          verifications: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  verificationId: openVerId,
                  workId: null,
                  ownerWorkspaceId: verifyWsId,
                  targetWorkRevision: parse(WorkRevision)(0),
                  triggerKind: "DeliveryGate" as const,
                  verificationTier: "Standard" as const,
                  changesetDigest: "sha256:abc",
                  missionSnapshot: {
                    goal: "Verify delivery",
                    criteria: [
                      {
                        criterionId: "delivery",
                        requirement: "Pass tests",
                        required: true,
                      },
                    ],
                    riskRequirements: [],
                  },
                  verificationExecutionIds: [settledExeId],
                  state: { status: "Open" as const },
                }),
              ),
            listByWorkspace: () =>
              Effect.succeed([
                {
                  verificationId: openVerId,
                  workId: null,
                  changesetDigest: "sha256:abc",
                  state: { status: "Open" as const },
                },
                ...Array.from({ length: priorOrphanCount }, (_, idx) => ({
                  verificationId: `ver_01950000-0000-7000-8000-00000000e10${idx}`,
                  workId: null,
                  changesetDigest: "sha256:abc",
                  state: {
                    status: "Concluded" as const,
                    verdict: "Unknown" as const,
                    conclusionReason: "Orphaned" as const,
                  },
                })),
              ]),
          } as never,
          executions: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  executionId: settledExeId,
                  state: {
                    status: "Settled" as const,
                    settlement: {
                      _tag: "Failed" as const,
                      failure: {
                        _tag: "ExecutionFailure" as const,
                        reason: "ProviderFailure:StreamInterrupted",
                      },
                    },
                  },
                }),
              ),
          } as never,
          gateway: {
            execute: (envelope: {
              readonly commandType: string;
              readonly payload: Record<string, unknown>;
            }) =>
              Effect.sync(() => {
                commands.push(envelope);
                return { resolution: { _tag: "Committed" } };
              }),
          } as never,
          clock: {
            now: () => Effect.succeed("2026-12-17T00:00:00.000Z"),
          } as never,
          ids: {
            generate: (prefix: string) =>
              Effect.succeed(`${prefix}_${counter++}` as never),
          } as never,
          principal: parse(Principal)("system:daemon"),
          runtimeDirectory: runtimeDir,
        }),
      );
      return { result, commands };
    };

    // Under retry cap: concludes orphaned row AND launches successor StartWorkspaceVerification(force: true)
    const retried = await runWithPriors(1);
    expect(retried.result.retriedVerificationIds).toEqual([openVerId]);
    expect(retried.result.escalatedVerificationIds).toEqual([]);
    expect(retried.commands.map((c) => c.commandType)).toEqual([
      "ConcludeVerification",
      "StartWorkspaceVerification",
    ]);
    expect(retried.commands[0]?.payload).toMatchObject({
      verificationId: openVerId,
      verdict: "Unknown",
      conclusionReason: "Orphaned",
    });
    expect(retried.commands[1]?.payload).toMatchObject({
      workspaceId: verifyWsId,
      triggerKind: "DeliveryGate",
      force: true,
      changesetDigest: "sha256:abc",
    });

    // At retry cap: concludes Unknown(Orphaned) WITHOUT launching another verification so DeliveryGate settles cleanly
    const capped = await runWithPriors(2);
    expect(capped.result.retriedVerificationIds).toEqual([]);
    expect(capped.result.escalatedVerificationIds).toEqual([openVerId]);
    expect(capped.commands.map((c) => c.commandType)).toEqual([
      "ConcludeVerification",
    ]);
    expect(capped.commands[0]?.payload).toMatchObject({
      verificationId: openVerId,
      verdict: "Unknown",
      conclusionReason: "Orphaned",
    });
  });

  it("does NOT spawn a retry verification when DeliveryGate verifier settled Interrupted(ExecutableToolInvocationRejected)", async () => {
    const runtimeDir = makeTempDir("arbor-ws-orphan-nonretryable-");
    const commands: Array<{
      readonly commandType: string;
      readonly payload: Record<string, unknown>;
    }> = [];
    const result = await Effect.runPromise(
      makeOrphanVerificationRecovery({
        sql: {
          unsafe: () =>
            Effect.succeed([
              { verification_id: openVerId, project_id: projectId },
            ]),
        } as never,
        tx: {
          transact: (eff: Effect.Effect<unknown, unknown, TransactionScope>) =>
            Effect.provideService(eff, TransactionScope, {
              session: { id: "tx" },
            } as never),
        } as never,
        verifications: {
          findById: () =>
            Effect.succeed(
              Option.some({
                verificationId: openVerId,
                workId: null,
                ownerWorkspaceId: verifyWsId,
                targetWorkRevision: parse(WorkRevision)(0),
                triggerKind: "DeliveryGate" as const,
                verificationTier: "Standard" as const,
                changesetDigest: "sha256:def",
                missionSnapshot: {
                  goal: "Verify delivery",
                  criteria: [],
                  riskRequirements: [],
                },
                verificationExecutionIds: [settledExeId],
                state: { status: "Open" as const },
              }),
            ),
          listByWorkspace: () => Effect.succeed([]),
        } as never,
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId: settledExeId,
                state: {
                  status: "Settled" as const,
                  settlement: {
                    _tag: "Interrupted" as const,
                    result: {
                      _tag: "ControlledInterruption" as const,
                      reason: "ExecutableToolInvocationRejected",
                    },
                  },
                },
              }),
            ),
        } as never,
        gateway: {
          execute: (envelope: {
            readonly commandType: string;
            readonly payload: Record<string, unknown>;
          }) =>
            Effect.sync(() => {
              commands.push(envelope);
              return { resolution: { _tag: "Committed" } };
            }),
        } as never,
        clock: {
          now: () => Effect.succeed("2026-12-17T00:00:00.000Z"),
        } as never,
        ids: {
          generate: (prefix: string) => Effect.succeed(`${prefix}_1` as never),
        } as never,
        principal: parse(Principal)("system:daemon"),
        runtimeDirectory: runtimeDir,
      }),
    );

    expect(result.retriedVerificationIds).toEqual([]);
    expect(result.escalatedVerificationIds).toEqual([openVerId]);
    expect(commands.map((c) => c.commandType)).toEqual([
      "ConcludeVerification",
    ]);
    expect(commands[0]?.payload).toMatchObject({
      verificationId: openVerId,
      verdict: "Unknown",
      conclusionReason: "Orphaned",
    });
  });
});
