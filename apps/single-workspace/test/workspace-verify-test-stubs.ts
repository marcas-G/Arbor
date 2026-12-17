import {
  makeWorkspacePolicy,
  type ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  startVerification,
  type Verification,
  type VerificationId,
  WorkRevision,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  BlobRef,
  BlobStorePortService,
  VerificationRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export const makeRootAndChildTestWorkspaces = (input: {
  readonly projectId: ProjectId;
  readonly rootId: WorkspaceId;
  readonly childId: WorkspaceId;
  readonly parentRepoDir: string;
  readonly childWorktreeDir: string;
  readonly baseCommitSha: string;
}): {
  readonly rootWorkspace: Workspace;
  readonly childWorkspace: Workspace;
} => ({
  rootWorkspace: {
    workspaceId: input.rootId,
    projectId: input.projectId,
    parentWorkspaceId: null,
    name: "root-ws",
    responsibilityDefinition: {
      purpose: "Root coordination",
      ownedResponsibilities: ["all"],
      obligations: [],
      includes: [],
      excludes: [],
      interfaces: [],
    },
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceBoundary: {
      basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
      addresses: [{ _tag: "FileTree", path: input.parentRepoDir }],
    },
    isolationRoot: {
      _tag: "ProjectRootDirect",
      hostRealPath: input.parentRepoDir,
    },
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
    agentBinding: responsibilityBound(input.rootId),
    primarySessionId: parse(SessionId)(
      "ses_01950000-0000-7000-8000-00000000f002",
    ),
    currentWorkId: null,
    lifecycle: "Active",
    workspacePolicy: makeWorkspacePolicy({}),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
  },
  childWorkspace: {
    workspaceId: input.childId,
    projectId: input.projectId,
    parentWorkspaceId: input.rootId,
    name: "backend-child",
    responsibilityDefinition: {
      purpose: "Backend service",
      ownedResponsibilities: ["backend"],
      obligations: [],
      includes: ["src/backend/**"],
      excludes: [],
      interfaces: [],
    },
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceBoundary: {
      basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
      addresses: [{ _tag: "FileTree", path: input.childWorktreeDir }],
    },
    responsibilityScope: {
      allowedWriteGlobs: ["src/backend/**"],
    },
    isolationRoot: {
      _tag: "IsolatedGitWorktree",
      worktreePath: input.childWorktreeDir,
      branchName: "arbor/child-backend",
      baseCommitSha: input.baseCommitSha,
    },
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
    agentBinding: responsibilityBound(input.childId),
    primarySessionId: parse(SessionId)(
      "ses_01950000-0000-7000-8000-00000000f003",
    ),
    currentWorkId: null,
    lifecycle: "Active",
    workspacePolicy: makeWorkspacePolicy({}),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
  },
});

export const makeInMemoryVerifyTestHarness = () => {
  const canonicalVerifications: Verification[] = [];
  const blobStoreMap = new Map<string, Uint8Array>();
  let blobSeq = 0;
  let triggerSpawnCount = 0;

  const verifications: VerificationRepositoryService = {
    insert: (verification) =>
      Effect.sync(() => {
        const now = new Date(
          Date.now() + canonicalVerifications.length * 1000,
        ).toISOString();
        canonicalVerifications.unshift({
          ...verification,
          createdAt: verification.createdAt ?? now,
          updatedAt: verification.updatedAt ?? now,
        });
      }),
    findById: (id) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          canonicalVerifications.find((v) => v.verificationId === id),
        ),
      ),
    findByExecutionId: (executionId) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          canonicalVerifications.find((v) =>
            v.verificationExecutionIds.includes(executionId),
          ),
        ),
      ),
    findOpenByWorkRevision: () => Effect.succeed(Option.none()),
    listOpen: () =>
      Effect.sync(() =>
        canonicalVerifications.filter((v) => v.state.status === "Open"),
      ),
    bindExecution: () => Effect.void,
    findOpenByWorkspace: (workspaceId) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          canonicalVerifications.find(
            (v) =>
              v.ownerWorkspaceId === workspaceId && v.state.status === "Open",
          ),
        ),
      ),
    findLatestPassedByWorkspaceAndDigest: (workspaceId, changesetDigest) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          canonicalVerifications.find(
            (v) =>
              v.ownerWorkspaceId === workspaceId &&
              v.changesetDigest === changesetDigest &&
              v.state.status === "Concluded" &&
              v.state.verdict === "Pass",
          ),
        ),
      ),
    listByWork: () => Effect.succeed([]),
    listByWorkspace: (workspaceId, limit = 20) =>
      Effect.sync(() =>
        canonicalVerifications
          .filter((v) => v.ownerWorkspaceId === workspaceId)
          .slice(0, limit),
      ),
    concludeIfOpen: (
      verificationId,
      verdict,
      summaryRef,
      conclusionReason,
      criteriaResults,
    ) =>
      Effect.sync(() => {
        const idx = canonicalVerifications.findIndex(
          (v) =>
            v.verificationId === verificationId && v.state.status === "Open",
        );
        if (idx < 0) return Option.none();
        const prev = canonicalVerifications[idx];
        if (prev === undefined) return Option.none();
        const concluded: Verification = {
          ...prev,
          state: {
            status: "Concluded",
            verdict,
            ...(conclusionReason === undefined ? {} : { conclusionReason }),
          },
          summaryRef,
          ...(criteriaResults === undefined ? {} : { criteriaResults }),
          updatedAt: new Date(Date.now() + 10_000).toISOString(),
        };
        canonicalVerifications[idx] = concluded;
        return Option.some(concluded);
      }),
  };

  const blobs: Pick<BlobStorePortService, "put" | "get"> = {
    put: (bytes) =>
      Effect.sync(() => {
        const ref =
          `blob:sha256:${String(++blobSeq).padStart(64, "0")}` as BlobRef;
        blobStoreMap.set(ref, new Uint8Array(bytes));
        return ref;
      }),
    get: (ref) =>
      Effect.sync(() => blobStoreMap.get(String(ref)) ?? new Uint8Array()),
  };

  const gateway = {
    execute: (envelope: {
      readonly commandType: string;
      readonly payload: {
        readonly verificationId: VerificationId;
        readonly workspaceId: WorkspaceId;
        readonly triggerKind: "DeliveryGate" | "HumanManual";
        readonly tier: "Fast" | "Standard";
        readonly missionSnapshot: Verification["missionSnapshot"];
        readonly verifierExecutionId: Verification["verificationExecutionIds"][number];
        readonly changesetDigest?: string | null;
      };
    }) =>
      Effect.sync(() => {
        if (envelope.commandType === "StartWorkspaceVerification") {
          const p = envelope.payload;
          const started = startVerification({
            verificationId: p.verificationId,
            workId: null,
            ownerWorkspaceId: p.workspaceId,
            targetWorkRevision: parse(WorkRevision)(0),
            missionSnapshot: p.missionSnapshot,
            verificationExecutionIds: [p.verifierExecutionId],
            triggerKind: p.triggerKind,
            verificationTier: p.tier,
            changesetDigest: p.changesetDigest ?? null,
          });
          const now = new Date(
            Date.now() + canonicalVerifications.length * 1000,
          ).toISOString();
          canonicalVerifications.unshift({
            ...started,
            createdAt: now,
            updatedAt: now,
          });
          return {
            resolution: {
              _tag: "Committed" as const,
              result: {
                verificationId: p.verificationId,
                ownerWorkspaceId: p.workspaceId,
                triggerKind: p.triggerKind,
                verificationTier: p.tier,
                state: "Open" as const,
                verifierExecutionId: p.verifierExecutionId,
              },
            },
          };
        }
        return { resolution: { _tag: "Committed" as const, result: {} } };
      }),
  } as never;

  return {
    canonicalVerifications,
    blobStoreMap,
    verifications,
    blobs: blobs as BlobStorePortService,
    gateway,
    getTriggerSpawnCount: () => triggerSpawnCount,
    triggerVerifySpawn: async () => {
      triggerSpawnCount += 1;
    },
  };
};
