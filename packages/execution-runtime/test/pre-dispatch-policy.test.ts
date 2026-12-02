import {
  CommandId,
  type Execution,
  ExecutionId,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  type ClockService,
  type CurrentSandboxAuthoritySnapshotPortService,
  type SandboxPolicyDecisionStoreService,
  type SandboxProviderUnavailableStoreService,
  type TransactionPortService,
  WorkspaceSandboxPolicyBindingPort,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import { checkExecutionPolicyBeforeDispatch } from "../src/execution/pre-dispatch-policy.js";

const id = "018f2b3c-4d5e-7abc-8def-0123456789b2";
const projectId = parse(ProjectId)(`prj_${id}`);
const workspaceId = parse(WorkspaceId)(`ws_${id}`);
const executionId = parse(ExecutionId)(`exe_${id}`);
const workId = parse(WorkId)(`wrk_${id}`);
const now = "2026-12-01T00:00:00.000Z";
const episode = {
  _tag: "WorkEpisode" as const,
  workId,
  targetWorkRevision: parse(WorkRevision)(1),
};
const execution: Execution = {
  projectId,
  workspaceId,
  executionId,
  sessionId: parse(SessionId)(`ses_${id}`),
  admittedAt: now,
  binding: workspaceEpisodeExecution(workspaceId, episode),
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
};

const makeCurrentPolicy = () => ({
  decision: {
    authorityKind: "WorkspaceAuthorization" as const,
    projectId,
    workspaceId,
    executionId,
    workspaceAuthorizationRevision: 1,
    decisionCommandId: parse(CommandId)(`cmd_${id}`),
    issuedAt: now,
    expiresAt: "2026-12-01T01:00:00.000Z",
    profile: "WorkspaceWrite" as const,
    providerId: "linux-bwrap" as const,
    networkPolicy: {
      kind: "OsEnforced" as const,
      policy: {
        version: 1 as const,
        mode: "Enabled" as const,
        destinations: [],
      },
    },
    policyRevision: 1,
    policyDigest: "a".repeat(64),
    episodeBinding: episode,
    expectedExecutionRevision: 0,
  },
  result: {
    version: 3 as const,
    projectId,
    workspaceId,
    executionId,
    commandId: parse(CommandId)(`cmd_${id}`),
    workspaceAuthorizationRevision: 1,
    policyRevision: 1,
    policyDigest: "a".repeat(64),
    episodeBinding: episode,
    effectivePolicySnapshot: {
      version: 2 as const,
      kind: "OsEnforced" as const,
      projectId,
      workspaceId,
      executionId,
      episodeBinding: episode,
      policyRevision: 1,
      profile: "WorkspaceWrite" as const,
      providerId: "linux-bwrap" as const,
      providerVersion: "1.0.0",
      capabilityRevision: 1,
      osBuild: "linux-6.8",
      qualificationEvidenceRef: `blob:sha256:${"d".repeat(64)}`,
      networkPolicy: {
        version: 1 as const,
        mode: "Enabled" as const,
        destinations: [],
      },
      authorityBundleRevision: 1,
      authorityBundleDigest: "b".repeat(64),
      operatorConfigRevision: 1,
      operatorConfigDigest: "c".repeat(64),
      providerRegistryRevision: 1,
      providerRegistryDigest: "e".repeat(64),
      expiresAt: "2026-12-01T01:00:00.000Z",
    },
  },
});

const makeUnavailableFact = () => ({
  attentionFactId: "sbf_018f2b3c-4d5e-7abc-8def-0123456789b2",
  eventId: "evt_018f2b3c-4d5e-7abc-8def-0123456789b2" as never,
  projectId,
  executionId,
  workspaceId,
  episodeBinding: episode,
  policyRevision: 1,
  policyDigest: "a".repeat(64),
  profileId: "WorkspaceWrite" as const,
  providerId: "linux-bwrap" as const,
  providerVersion: "1.0.0",
  probeEvidenceRef: null,
  failureCode: "ProviderUnavailable",
  firstDetectedAt: now,
});

const makeHostSnapshot = (capabilityRevision: number) =>
  ({
    _tag: "Available" as const,
    currentHost: { osFamily: "Linux" as const, osBuild: "linux-6.8" },
    snapshot: {
      bundleDigest: "b".repeat(64),
      bundle: {
        bundleRevision: 1,
        operatorConfigRevision: 1,
        operatorConfigDigest: "c".repeat(64),
        providerRegistryRevision: 1,
        providerRegistryDigest: "e".repeat(64),
        providerRegistry: {
          entries: [
            {
              status: "Supported" as const,
              providerId: "linux-bwrap" as const,
              providerVersion: "1.0.0",
              capabilityRevision,
              osFamily: "Linux" as const,
              osBuild: "linux-6.8",
              qualificationEvidenceRef: `blob:sha256:${"d".repeat(64)}`,
              tuple: {
                profile: "WorkspaceWrite" as const,
                networkMode: "Enabled" as const,
                networkPolicyCodecVersion: 1 as const,
                enforcementRuleSetDigest: "f".repeat(64),
              },
            },
          ],
        },
      },
    },
  }) as unknown as ReturnType<
    CurrentSandboxAuthoritySnapshotPortService["loadCurrentVerifiedV2"]
  > extends Effect.Effect<infer A, unknown, unknown>
    ? A
    : never;

describe("checkExecutionPolicyBeforeDispatch (BE-P0-09)", () => {
  const tx: TransactionPortService = {
    transact: (effect) => effect,
  } as TransactionPortService;
  const clock: ClockService = {
    now: () => Effect.succeed(now),
  } as ClockService;

  it("blocks dispatch without calling ensureForExecution when an active unavailable fact exists and host capabilities are unchanged", async () => {
    const ensureForExecution = vi.fn(() =>
      Effect.succeed({ _tag: "Ready" as const, policyRevision: 2 }),
    );
    const decisions = {
      findCurrentForExecution: () =>
        Effect.succeed(Option.some(makeCurrentPolicy())),
    } as unknown as SandboxPolicyDecisionStoreService;
    const unavailable = {
      findByExecutionAndRevision: () => Effect.succeed(makeUnavailableFact()),
    } as unknown as SandboxProviderUnavailableStoreService;
    const hostPort = {
      loadCurrentVerifiedV2: () => Effect.succeed(makeHostSnapshot(1)),
    } as unknown as CurrentSandboxAuthoritySnapshotPortService;

    const result = await Effect.runPromise(
      Effect.provideService(
        checkExecutionPolicyBeforeDispatch(
          execution,
          executionId,
          tx,
          clock,
          Option.none(),
          Option.some(hostPort),
          Option.some(decisions),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.some(unavailable),
        ),
        WorkspaceSandboxPolicyBindingPort,
        { ensureForExecution },
      ),
    );

    expect(result).toEqual({ _tag: "RecoveryBlocked" });
    expect(ensureForExecution).not.toHaveBeenCalled();
  });

  it("permits ensureForExecution re-binding once host capabilities change after provider unavailability", async () => {
    let currentRevision = 1;
    const ensureForExecution = vi.fn(() =>
      Effect.sync(() => {
        currentRevision = 2;
        return { _tag: "Ready" as const, policyRevision: 2 };
      }),
    );
    const decisions = {
      findCurrentForExecution: () => {
        const base = makeCurrentPolicy();
        return Effect.succeed(
          Option.some({
            ...base,
            decision: { ...base.decision, policyRevision: currentRevision },
            result: {
              ...base.result,
              policyRevision: currentRevision,
              effectivePolicySnapshot: {
                ...base.result.effectivePolicySnapshot,
                policyRevision: currentRevision,
                capabilityRevision: currentRevision,
              },
            },
          }),
        );
      },
    } as unknown as SandboxPolicyDecisionStoreService;
    const unavailable = {
      findByExecutionAndRevision: (_execId: ExecutionId, rev: number) =>
        Effect.succeed(rev === 1 ? makeUnavailableFact() : undefined),
    } as unknown as SandboxProviderUnavailableStoreService;
    const hostPort = {
      loadCurrentVerifiedV2: () => Effect.succeed(makeHostSnapshot(2)),
    } as unknown as CurrentSandboxAuthoritySnapshotPortService;

    const result = await Effect.runPromise(
      Effect.provideService(
        checkExecutionPolicyBeforeDispatch(
          execution,
          executionId,
          tx,
          clock,
          Option.none(),
          Option.some(hostPort),
          Option.some(decisions),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.none(),
          Option.some(unavailable),
        ),
        WorkspaceSandboxPolicyBindingPort,
        { ensureForExecution },
      ),
    );

    expect(result).toBeUndefined();
    expect(ensureForExecution).toHaveBeenCalledOnce();
  });
});
