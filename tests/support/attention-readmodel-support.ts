import { Effect } from "effect";
import {
  parse,
  WorkId,
  WorkspaceId,
} from "../../packages/domain/dist/index.js";
import type {
  AttentionFacts,
  AttentionRow,
} from "../../packages/projection-runtime/src/index.js";
import {
  insertDependencyRow,
  insertEventRow,
  insertExecutionRow,
  insertProjectRootRow,
  insertVerificationRow,
  insertWorkRow,
  insertWorkspaceRow,
  p10Child,
  p10Flagged,
  p10Leaf,
  p10Project,
  p10Root,
  seedCanonical,
} from "./fixture-support.js";

export const WS_CONSUMER = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-0000000000c1",
);
export const WS_A = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-0000000000a1",
);
export const WS_B = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-0000000000b1",
);
export const WS_X = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-0000000000e1",
);
export const WS_VACANT = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-0000000000d1",
);
export const WS_RETIRED_PRODUCER = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000091",
);
export const W_CONS = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000c1");
export const W_A = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000a1");
export const W_B = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000b1");

export const sixSourceFacts: AttentionFacts = {
  unfulfillableEvents: [
    {
      dependencyId: "dep_u1",
      dependencyRevision: 2,
      consumerWorkId: W_CONS,
      occurredAt: "t1",
    },
  ],
  deadlockEvents: [
    {
      cycleWorkIds: [W_A, W_B],
      dependencyIds: ["dep_d1", "dep_d2"],
      detectedAt: "t2",
    },
  ],
  safetyStopSettlements: [
    { executionId: "exe_s1", workspaceId: WS_X, settledAt: "t3" },
  ],
  reconciliationEscalatedEvents: [
    {
      executionId: "exe_r1",
      invocationRefsFingerprint: "fp1",
      workspaceId: WS_X,
      occurredAt: "t4",
    },
  ],
  openVerifications: [
    {
      verificationId: "ver_o1",
      ownerWorkspaceId: p10Leaf,
      executionIds: ["exe_v1"],
      workId: W_CONS,
      targetWorkRevision: 1,
    },
  ],
  executionSettlements: [
    { executionId: "exe_v1", settled: true, settledAt: "t5" },
  ],
  vacantProducerCandidates: [
    {
      dependencyId: "dep_g1",
      producerWorkspaceId: WS_VACANT,
      consumerWorkId: W_CONS,
    },
    {
      // GAP-01 negative: retired producer with no Open Work must NOT report
      dependencyId: "dep_g2",
      producerWorkspaceId: WS_RETIRED_PRODUCER,
      consumerWorkId: W_CONS,
    },
  ],
  workspaceVacancies: [
    { workspaceId: WS_VACANT, lifecycle: "Active", hasOpenWork: false },
    {
      workspaceId: WS_RETIRED_PRODUCER,
      lifecycle: "Retired",
      hasOpenWork: false,
    },
  ],
  workOwners: [
    { workId: W_CONS, workspaceId: WS_CONSUMER },
    { workId: W_A, workspaceId: WS_A },
    { workId: W_B, workspaceId: WS_B },
  ],
};

export const rowsOf = (
  source: AttentionRow["source"],
  rows: ReadonlyArray<AttentionRow>,
): ReadonlyArray<AttentionRow> => rows.filter((row) => row.source === source);

export const W_CONS_LIVE = parse(WorkId)(
  "wrk_00000000-0000-7000-8000-0000000000c1",
);
export const W_LEAF_LIVE = parse(WorkId)(
  "wrk_00000000-0000-7000-8000-0000000000e1",
);
export const W_FLAG_LIVE = parse(WorkId)(
  "wrk_00000000-0000-7000-8000-0000000000f1",
);

export const seedAttention = seedCanonical(
  Effect.gen(function* () {
    yield* insertProjectRootRow(p10Root, p10Project);
    yield* insertWorkspaceRow(
      { workspaceId: p10Root, parentWorkspaceId: null, name: "root" },
      p10Project,
    );
    yield* insertWorkspaceRow(
      { workspaceId: p10Child, parentWorkspaceId: p10Root, name: "child" },
      p10Project,
    );
    yield* insertWorkspaceRow(
      { workspaceId: p10Leaf, parentWorkspaceId: p10Child, name: "leaf" },
      p10Project,
    );
    yield* insertWorkspaceRow(
      { workspaceId: p10Flagged, parentWorkspaceId: p10Root, name: "flagged" },
      p10Project,
    );
    yield* insertWorkspaceRow(
      {
        workspaceId: WS_CONSUMER,
        parentWorkspaceId: p10Root,
        name: "consumer",
      },
      p10Project,
    );
    yield* insertWorkspaceRow(
      { workspaceId: WS_VACANT, parentWorkspaceId: p10Root, name: "vacant" },
      p10Project,
    );
    yield* insertWorkspaceRow(
      {
        workspaceId: WS_RETIRED_PRODUCER,
        parentWorkspaceId: p10Root,
        name: "retired-producer",
        lifecycle: "Retired",
      },
      p10Project,
    );

    yield* insertWorkRow(
      { workId: W_CONS_LIVE, workspaceId: WS_CONSUMER, objective: "consume" },
      p10Project,
    );
    yield* insertWorkRow(
      { workId: W_LEAF_LIVE, workspaceId: p10Leaf, objective: "verify-me" },
      p10Project,
    );
    yield* insertWorkRow(
      { workId: W_FLAG_LIVE, workspaceId: p10Flagged, objective: "cycle" },
      p10Project,
    );

    // source 1: DependencyMarkedUnfulfillable event + transitioned row
    yield* insertDependencyRow({
      dependencyId: "dep_u1",
      consumerWorkId: W_CONS_LIVE,
      producerWorkspaceId: WS_VACANT,
      state: "Unfulfillable",
      revision: 2,
    });
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-00000000u01",
      projectId: p10Project,
      eventType: "DependencyMarkedUnfulfillable",
      payload: {
        dependencyId: "dep_u1",
        dependencyRevision: 2,
        justification: "producer gone",
      },
      occurredAt: "t1",
    });

    // source 2: DeadlockAttentionRequested (No.42 gate emission)
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-00000000d01",
      projectId: p10Project,
      eventType: "DeadlockAttentionRequested",
      payload: {
        cycleWorkIds: [W_FLAG_LIVE],
        dependencyIds: ["dep_d1"],
        detectedAt: "t2",
      },
      occurredAt: "t2",
    });

    // source 3: Interrupted(RuntimeSafetyStop) settlement
    yield* insertExecutionRow(
      {
        executionId: "exe_s1",
        workspaceId: p10Leaf,
        focusWorkId: W_LEAF_LIVE,
        settlement: {
          _tag: "Interrupted",
          result: {
            _tag: "ControlledInterruption",
            reason: "RuntimeSafetyStop",
          },
        },
        settledAt: "t3",
      },
      p10Project,
    );

    // source 4: ReconciliationEscalated (unreconcilable side effect)
    yield* insertExecutionRow(
      {
        executionId: "exe_r1",
        workspaceId: p10Leaf,
        focusWorkId: W_LEAF_LIVE,
        settlement: {
          _tag: "OutcomeUnknown",
          reconciliation: {
            _tag: "ReconciliationRequired",
            invocationRefs: ["ref-1"],
          },
        },
        settledAt: "t4",
      },
      p10Project,
    );
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-00000000r01",
      projectId: p10Project,
      eventType: "ReconciliationEscalated",
      aggregateRef: "exe_r1",
      payload: {
        executionId: "exe_r1",
        invocationRefsFingerprint: "fp1",
        refs: ["ref-1"],
      },
      occurredAt: "t4",
    });

    // source 5: verifier orphan (open verification × settled execution)
    yield* insertExecutionRow(
      {
        executionId: "exe_v1",
        workspaceId: p10Leaf,
        focusWorkId: W_LEAF_LIVE,
        settlement: {
          _tag: "Completed",
          result: { _tag: "CoordinationCompleted" },
        },
        settledAt: "t5",
      },
      p10Project,
    );
    yield* insertVerificationRow({
      verificationId: "ver_o1",
      workId: W_LEAF_LIVE,
      targetWorkRevision: 0,
      ownerWorkspaceId: p10Leaf,
      executionIds: ["exe_v1"],
    });
    // negative: bound execution still active → not an orphan
    yield* insertExecutionRow(
      {
        executionId: "exe_v2",
        workspaceId: p10Leaf,
        focusWorkId: W_LEAF_LIVE,
      },
      p10Project,
    );
    yield* insertVerificationRow({
      verificationId: "ver_o2",
      workId: W_LEAF_LIVE,
      targetWorkRevision: 1,
      ownerWorkspaceId: p10Leaf,
      executionIds: ["exe_v2"],
    });

    // source 6 (GAP-01): Unsatisfied ∧ WorkspaceBound × vacant-and-active
    // producer (positive) and retired producer (mandatory negative)
    yield* insertDependencyRow({
      dependencyId: "dep_g1",
      consumerWorkId: W_CONS_LIVE,
      producerWorkspaceId: WS_VACANT,
    });
    yield* insertDependencyRow({
      dependencyId: "dep_g2",
      consumerWorkId: W_CONS_LIVE,
      producerWorkspaceId: WS_RETIRED_PRODUCER,
    });
  }),
);
