import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  AcceptanceRepositoryLive,
  ClockLive,
  CommandStoreLive,
  DeliverableRepositoryLive,
  DependencyRepositoryLive,
  DomainEventJournalLive,
  EvidenceRepositoryLive,
  ExecutionRepositoryLive,
  FormationFulfillmentStoreLive,
  FormationProposalStoreLive,
  IdGeneratorLive,
  InboxProjectionStoreLive,
  layer,
  MessageStoreLive,
  makeAttentionProjectionStoreLive,
  makeRecoveryAttentionFactStoreLive,
  ProjectRepositoryLive,
  TransactionPortLive,
  VerificationRepositoryLive,
  WorkRepositoryLive,
  WorkspaceRepositoryLive,
  WorkWaitStoreLive,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { DependencyAwareRunnableWorkSourceLive } from "../../../apps/single-workspace/src/runtime/dependency-aware-runnable-work-source.js";
import {
  ProjectId,
  parse,
  WorkspaceId,
} from "../../../packages/domain/dist/index.js";
import type {
  AttentionReadDeps,
  CurrentWorkDeps,
  DependencyViewDeps,
  EffectiveFactsDeps,
  InboxReconcileDeps,
  InboxViewDeps,
  projectionReadError,
  TranscriptDeps,
  TreeViewDeps,
  UsageDeps,
  VerificationViewDeps,
  WorkDetailDeps,
  WorkspaceDetailDeps,
} from "../../../packages/projection-runtime/src/index.js";
import { NoHoldWorkReadmissionGateStoreLive } from "../../../packages/testkit/src/index.js";

export const p10Project = parse(ProjectId)(
  "prj_00000000-0000-7000-8000-000000000010",
);
export const p10Root = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000001",
);
export const p10Child = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000002",
);
export const p10Leaf = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000003",
);
export const p10Retired = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000004",
);
export const p10Flagged = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000005",
);

/** sqlite infra + the classification source; no command gateway (fixtures
 * seed canonical rows directly via SQL). */
export const makeProjectionFixtureApp = (
  filename = ":memory:",
  options: {
    readonly includeSubmittedDecisionFactStore?: boolean;
    readonly includeSubmittedDecisionMarkerStore?: boolean;
  } = {},
) => {
  const base = layer({ filename });
  const infra = Layer.mergeAll(base, ClockLive, IdGeneratorLive);
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const submittedDecisionFacts = options.includeSubmittedDecisionFactStore
    ? Layer.provide(
        makeRecoveryAttentionFactStoreLive(),
        Layer.mergeAll(infra, journal),
      )
    : undefined;
  const submittedDecisionMarkers = options.includeSubmittedDecisionMarkerStore
    ? Layer.provide(makeAttentionProjectionStoreLive(), infra)
    : undefined;
  const stores = Layer.mergeAll(
    Layer.provide(TransactionPortLive, infra),
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(WorkRepositoryLive, infra),
    Layer.provide(ExecutionRepositoryLive, infra),
    Layer.provide(WorkWaitStoreLive, infra),
    Layer.provide(DependencyRepositoryLive, infra),
    Layer.provide(DeliverableRepositoryLive, infra),
    Layer.provide(FormationProposalStoreLive, infra),
    Layer.provide(FormationFulfillmentStoreLive, infra),
    Layer.provide(CommandStoreLive, infra),
    NoHoldWorkReadmissionGateStoreLive,
    Layer.provide(VerificationRepositoryLive, infra),
    Layer.provide(EvidenceRepositoryLive, infra),
    Layer.provide(AcceptanceRepositoryLive, infra),
    journal,
    Layer.provide(MessageStoreLive, infra),
    Layer.provide(InboxProjectionStoreLive, infra),
    ...(submittedDecisionFacts === undefined ? [] : [submittedDecisionFacts]),
    ...(submittedDecisionMarkers === undefined
      ? []
      : [submittedDecisionMarkers]),
  );
  return Layer.mergeAll(
    infra,
    stores,
    Layer.provide(DependencyAwareRunnableWorkSourceLive, stores),
  ) as unknown as Layer.Layer<SqlClient>;
};

export const runProjectionFixture = <A, R>(
  program: Effect.Effect<A, unknown, SqlClient | R>,
  app: Layer.Layer<SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.provide(program as Effect.Effect<A, unknown, SqlClient>, app),
    ),
  );

// --- read-only deps assembled from canonical faces + minimal SQL ---

export interface FixtureDependencies {
  readonly tree: TreeViewDeps;
  readonly attention: AttentionReadDeps;
  readonly workspaceDetail: WorkspaceDetailDeps;
  readonly workDetail: WorkDetailDeps;
  readonly currentWork: CurrentWorkDeps;
  readonly verificationView: VerificationViewDeps;
  readonly dependencyView: DependencyViewDeps;
  readonly transcript: TranscriptDeps;
  readonly usage: UsageDeps;
  readonly inboxView: InboxViewDeps;
  readonly effectiveFacts: EffectiveFactsDeps;
  readonly inboxReconcile: InboxReconcileDeps;
  readonly projectIdOfWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ProjectId, ReturnType<typeof projectionReadError>>;
  readonly journalLastSequence: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ReturnType<typeof projectionReadError>>;
}
