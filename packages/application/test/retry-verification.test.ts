import { TransactionScope } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { makeRetryVerificationHandler } from "../src/commands/retry-verification.js";

const VER = (tail: string) => `ver_00000000-0000-7000-8000-00000000000${tail}`;
const EXE = (tail: string) => `exe_00000000-0000-7000-8000-00000000000${tail}`;
const WORK = "wrk_00000000-0000-7000-8000-000000000001";
const PROJECT = "prj_00000000-0000-7000-8000-000000000001";
const OWNER = "ws_00000000-0000-7000-8000-000000000001";
const CHILD = "ws_00000000-0000-7000-8000-000000000002";

const mission = {
  goal: "independently verify the work",
  criteria: [
    {
      criterionId: "proof",
      requirement: "proof.txt is correct",
      required: true,
    },
  ],
  riskRequirements: [],
};

interface SetupOverrides {
  readonly workWorkspaceId?: string;
  readonly rootWorkspaceId?: string;
  readonly principal?: string;
  readonly governance?: {
    readonly authenticatedHumans: ReadonlyArray<string>;
    readonly directParentOf: ReadonlyArray<{
      readonly workspaceId: string;
      readonly parentPrincipal: string;
    }>;
  };
}

const setup = (overrides: SetupOverrides = {}) => {
  const workWorkspaceId = overrides.workWorkspaceId ?? OWNER;
  const rootWorkspaceId = overrides.rootWorkspaceId ?? OWNER;
  const principal = overrides.principal ?? "user:local";
  const governance = overrides.governance ?? {
    authenticatedHumans: [],
    directParentOf: [],
  };
  const work = {
    workId: WORK,
    projectId: PROJECT,
    workspaceId: workWorkspaceId,
    objective: "produce independently verifiable proof",
    why: "exercise the exact RetryVerification handoff",
    constraints: ["preserve the revision-bound verification mission"],
    completionExpectation: "the proof is independently verified",
    verificationMission: mission,
    revision: 1,
    lifecycle: "Open",
  };
  const old = {
    verificationId: VER("1"),
    workId: WORK,
    targetWorkRevision: 1,
    ownerWorkspaceId: workWorkspaceId,
    missionSnapshot: mission,
    targetDeliverables: [],
    targetArtifactVersions: [],
    targetEnvironmentRevision: null,
    environmentSnapshotRef: null,
    evidenceRefs: [],
    verificationExecutionIds: [EXE("1")],
    summaryRef: null,
    state: { status: "Open" },
  };
  const execution = {
    executionId: EXE("1"),
    projectId: PROJECT,
    workspaceId: workWorkspaceId,
    binding: {
      _tag: "ExecutionBoundAgentBinding",
      parentExecutionId: null,
      mission: "verify",
    },
    sessionId: "ses_00000000-0000-7000-8000-000000000001",
    admittedAt: "2026-10-12T00:00:00.000Z",
    stopRequestedAt: null,
    state: {
      status: "Settled",
      settlement: { _tag: "Completed", result: { _tag: "NoOp" } },
    },
  };
  let stored: typeof old | undefined = old;
  let storedSummary: Uint8Array | undefined;
  let storedOrigin: unknown;
  const verifications = {
    findById: (id: string) =>
      Effect.succeed(
        stored?.verificationId === id
          ? Option.some(stored as never)
          : Option.none(),
      ),
    findByExecutionId: (id: string) =>
      Effect.succeed(
        stored?.verificationExecutionIds.includes(id as never)
          ? Option.some(stored as never)
          : Option.none(),
      ),
    findOpenByWorkRevision: () =>
      Effect.succeed(
        stored?.state.status === "Open"
          ? Option.some(stored as never)
          : Option.none(),
      ),
    concludeIfOpen: (
      id: string,
      verdict: string,
      summaryRef: string,
      conclusionReason: string,
    ) => {
      if (stored?.verificationId !== id || stored.state.status !== "Open")
        return Effect.succeed(Option.none());
      stored = {
        ...stored,
        summaryRef,
        state: { status: "Concluded", verdict, conclusionReason },
      } as never;
      return Effect.succeed(Option.some(stored as never));
    },
    insert: (
      verification: unknown,
      _projectId: string,
      ownerWorkspaceId: string,
    ) => {
      stored = { ...(verification as typeof old), ownerWorkspaceId };
      return Effect.void;
    },
  };
  const handler = makeRetryVerificationHandler({
    works: {
      findById: () => Effect.succeed(Option.some(work as never)),
    } as never,
    verifications: verifications as never,
    executions: {
      findById: () => Effect.succeed(Option.some(execution as never)),
    } as never,
    projects: {
      findById: () => Effect.succeed(Option.some({ rootWorkspaceId } as never)),
    } as never,
    workspaces: {
      findById: (id: string) =>
        Effect.succeed(
          id === workWorkspaceId
            ? Option.some({
                workspaceId: workWorkspaceId,
                projectId: PROJECT,
              } as never)
            : Option.none(),
        ),
    } as never,
    origins: {
      insertOrigin: (origin: unknown) => {
        storedOrigin = origin;
        return Effect.void;
      },
    } as never,
    clock: { now: () => Effect.succeed("2026-10-12T00:00:01.000Z") } as never,
    blobs: {
      put: (bytes: Uint8Array) => {
        storedSummary = bytes.slice();
        return Effect.succeed("blob:summary");
      },
      get: () => Effect.succeed(storedSummary ?? new Uint8Array()),
    } as never,
    governance: governance as never,
    start: {
      works: { findById: () => Effect.succeed(Option.some(work as never)) },
      verifications,
      environmentRevisions: { current: () => Effect.succeed(Option.none()) },
      deliverables: {
        findById: () => Effect.succeed(Option.none()),
        listArtifacts: () => Effect.succeed([]),
      },
    } as never,
    conclude: {
      verifications,
      evidence: { listByVerification: () => Effect.succeed([]) },
      works: { findById: () => Effect.succeed(Option.some(work as never)) },
    } as never,
  });
  const envelope = {
    commandType: "RetryVerification",
    commandId: "cmd_00000000-0000-7000-8000-000000000001",
    projectId: PROJECT,
    actor: principal,
    issuedAt: "2026-10-12T00:00:00.000Z",
    resolvedAuthority: {
      _tag: "RetryVerificationAuthority",
      principal,
      commandId: "cmd_00000000-0000-7000-8000-000000000001",
      semanticRequestFingerprint: "fp-retry-test",
      projectId: PROJECT,
      targetWorkspaceId: workWorkspaceId,
      currentOwnerId: workWorkspaceId,
      workId: WORK,
      expectedWorkRevision: 1,
      verificationId: VER("1"),
      settledVerifierExecutionIds: [EXE("1")],
    },
    payload: {
      workId: WORK,
      verificationId: VER("1"),
      expectedWorkRevision: 1,
      summaryContent: "settled before conclusion",
      successorVerificationId: VER("2"),
      verifierExecutionId: EXE("2"),
    },
  };
  const context = { _tag: "External", principal };
  return {
    handler,
    envelope,
    context,
    getStored: () => stored,
    getOrigin: () => storedOrigin,
  };
};

describe("RetryVerification handoff", () => {
  it.effect(
    "concludes the exact orphan and creates the preallocated successor under one handler outcome",
    () =>
      Effect.gen(function* () {
        const test = setup();
        const response = yield* Effect.provideService(
          test.handler.execute(test.envelope as never, test.context as never),
          TransactionScope,
          { session: { id: "retry-verification-test" } },
        );
        expect(response.ok).toBe(true);
        if (!response.ok) return;
        expect(response.value.result).toMatchObject({
          orphanedVerificationId: VER("1"),
          successorVerificationId: VER("2"),
          verifierExecutionId: EXE("2"),
          state: "OrphanedAndRetried",
        });
        expect(response.value.events.map((event) => event.eventType)).toEqual([
          "VerificationConcluded",
          "VerificationStarted",
        ]);
        expect(test.getStored()).toMatchObject({
          verificationId: VER("2"),
          ownerWorkspaceId: OWNER,
          verificationExecutionIds: [EXE("2")],
          state: { status: "Open" },
        });
        expect(test.getOrigin()).toEqual({
          commandId: "cmd_00000000-0000-7000-8000-000000000001",
          projectId: PROJECT,
          actor: "user:local",
          sourceVerificationId: VER("1"),
          sourceWorkId: WORK,
          successorVerificationId: VER("2"),
          successorVerifierExecutionId: EXE("2"),
          createdAt: "2026-10-12T00:00:01.000Z",
        });
      }),
  );

  it.effect(
    "does not let an Agent or an agent PermissionGrant invoke the human retry face",
    () =>
      Effect.gen(function* () {
        const test = setup();
        const response = yield* Effect.provideService(
          test.handler.execute(
            test.envelope as never,
            { _tag: "External", principal: "agent:worker" } as never,
          ),
          TransactionScope,
          { session: { id: "retry-verification-test" } },
        );
        expect(response).toMatchObject({
          ok: false,
          error: { _tag: "AuthorityDenied" },
        });
        expect(test.getStored()).toMatchObject({
          verificationId: VER("1"),
          state: { status: "Open" },
        });
      }),
  );

  it.effect(
    "commits OrphanedAndRetried on a child workspace for authenticated local single-user human without directParentOf",
    () =>
      Effect.gen(function* () {
        const test = setup({
          workWorkspaceId: CHILD,
          rootWorkspaceId: OWNER,
          principal: "user:local",
          governance: {
            authenticatedHumans: ["user:local"],
            directParentOf: [],
          },
        });
        const response = yield* Effect.provideService(
          test.handler.execute(test.envelope as never, test.context as never),
          TransactionScope,
          { session: { id: "retry-verification-child-local" } },
        );
        expect(response.ok).toBe(true);
        if (!response.ok) return;
        expect(response.value.result).toMatchObject({
          workId: WORK,
          orphanedVerificationId: VER("1"),
          successorVerificationId: VER("2"),
          verifierExecutionId: EXE("2"),
          state: "OrphanedAndRetried",
        });
        expect(test.getStored()).toMatchObject({
          verificationId: VER("2"),
          ownerWorkspaceId: CHILD,
          verificationExecutionIds: [EXE("2")],
          state: { status: "Open" },
        });
        expect(test.getOrigin()).toMatchObject({
          actor: "user:local",
          sourceVerificationId: VER("1"),
          successorVerificationId: VER("2"),
        });
      }),
  );

  it.effect(
    "fails closed on a child workspace for non-local authenticated humans without a directParentOf edge",
    () =>
      Effect.gen(function* () {
        const test = setup({
          workWorkspaceId: CHILD,
          rootWorkspaceId: OWNER,
          principal: "user:other",
          governance: {
            authenticatedHumans: ["user:other"],
            directParentOf: [],
          },
        });
        const response = yield* Effect.provideService(
          test.handler.execute(test.envelope as never, test.context as never),
          TransactionScope,
          { session: { id: "retry-verification-child-other" } },
        );
        expect(response).toMatchObject({
          ok: false,
          error: { _tag: "AuthorityDenied" },
        });
        expect(test.getStored()).toMatchObject({
          verificationId: VER("1"),
          state: { status: "Open" },
        });
        expect(test.getOrigin()).toBeUndefined();
      }),
  );

  it.effect(
    "fails closed on a child workspace for user:local when absent from authenticatedHumans and directParentOf",
    () =>
      Effect.gen(function* () {
        const test = setup({
          workWorkspaceId: CHILD,
          rootWorkspaceId: OWNER,
          principal: "user:local",
          governance: {
            authenticatedHumans: [],
            directParentOf: [],
          },
        });
        const response = yield* Effect.provideService(
          test.handler.execute(test.envelope as never, test.context as never),
          TransactionScope,
          { session: { id: "retry-verification-child-unauth-local" } },
        );
        expect(response).toMatchObject({
          ok: false,
          error: { _tag: "AuthorityDenied" },
        });
        expect(test.getStored()).toMatchObject({
          verificationId: VER("1"),
          state: { status: "Open" },
        });
        expect(test.getOrigin()).toBeUndefined();
      }),
  );
});
