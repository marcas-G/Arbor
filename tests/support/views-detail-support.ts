import { Effect } from "effect";
import { parse, WorkId } from "../../packages/domain/dist/index.js";
import {
  insertAcceptanceRow,
  insertDependencyRow,
  insertEventRow,
  insertEvidenceRow,
  insertExecutionRow,
  insertInboxRow,
  insertProjectRootRow,
  insertProposalRow,
  insertVerificationRow,
  insertWorkRow,
  insertWorkspaceRow,
  p10Child,
  p10Leaf,
  p10Project,
  p10Root,
  seedCanonical,
  setCurrentWork,
} from "./fixture-support.js";

export const W_ROOT = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000d1");
export const W_PEND = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000d2");
export const W_DONE = parse(WorkId)("wrk_00000000-0000-7000-8000-0000000000d3");
export const W_CHILD = parse(WorkId)(
  "wrk_00000000-0000-7000-8000-0000000000d4",
);
export const W_CANCEL = parse(WorkId)(
  "wrk_00000000-0000-7000-8000-0000000000d5",
);
export const EXE_ROOT = "exe_00000000-0000-7000-8000-0000000000d1";

export const seedDetail = seedCanonical(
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

    // root: current work + pending work + completed work + active main
    yield* insertWorkRow(
      {
        workId: W_ROOT,
        workspaceId: p10Root,
        objective: "current objective",
        revision: 7,
      },
      p10Project,
    );
    yield* insertWorkRow(
      { workId: W_PEND, workspaceId: p10Root, objective: "pending objective" },
      p10Project,
    );
    yield* insertWorkRow(
      {
        workId: W_DONE,
        workspaceId: p10Root,
        objective: "done",
        lifecycle: "Completed",
      },
      p10Project,
    );
    // child workspace's own work (dep_d2 consumer)
    yield* insertWorkRow(
      { workId: W_CHILD, workspaceId: p10Child, objective: "child objective" },
      p10Project,
    );
    yield* setCurrentWork(p10Root, W_ROOT);
    yield* insertExecutionRow(
      { executionId: EXE_ROOT, workspaceId: p10Root, focusWorkId: W_ROOT },
      p10Project,
    );

    // dependencies: open + satisfied (satisfiedBy)
    yield* insertDependencyRow({
      dependencyId: "dep_d1",
      consumerWorkId: W_ROOT,
      producerWorkspaceId: p10Child,
      state: "Unsatisfied",
    });
    yield* insertDependencyRow({
      dependencyId: "dep_d2",
      consumerWorkId: W_CHILD,
      producerWorkspaceId: p10Leaf,
      state: "Unsatisfied",
    });
    yield* insertDependencyRow({
      dependencyId: "dep_d3",
      consumerWorkId: W_ROOT,
      producerWorkspaceId: p10Child,
      state: "Satisfied",
    });
    yield* insertDependencyRow({
      dependencyId: "dep_d4",
      consumerWorkId: W_ROOT,
      producerWorkspaceId: p10Leaf,
      state: "Withdrawn",
    });

    // inbox: one live, one consumed
    yield* insertInboxRow({
      workspaceId: p10Root,
      entryKey: "msg:msg_d1",
      kind: "Message",
      summary: "a report",
      admittedAt: "t1",
    });
    yield* insertInboxRow({
      workspaceId: p10Root,
      entryKey: "msg:msg_d0",
      kind: "Message",
      summary: "old",
      admittedAt: "t0",
      consumedAt: "t1",
    });

    // verification for the current work: open + evidence + acceptance
    yield* insertVerificationRow({
      verificationId: "ver_d1",
      workId: W_ROOT,
      targetWorkRevision: 7,
      ownerWorkspaceId: p10Root,
      executionIds: [],
      state: "Open",
      criteria: [
        {
          criterionId: "c1",
          requirement: "tests pass",
          required: true,
        },
        {
          criterionId: "c2",
          requirement: "lint clean",
          required: false,
        },
      ],
    });
    yield* insertEvidenceRow({
      evidenceId: "evd_00000000-0000-7000-8000-0000000000d1",
      verificationId: "ver_d1",
      criterionId: "c1",
      kind: "Observation",
      recordedByExecutionId: EXE_ROOT,
      recordedAt: "t3",
    });
    yield* insertAcceptanceRow({
      acceptanceId: "acc_00000000-0000-7000-8000-0000000000d1",
      workId: W_ROOT,
      targetWorkRevision: 7,
      verificationId: "ver_d1",
      actor: "user:gov",
      acceptedAt: "t4",
    });

    // audit timeline facts (journal-sequenced):
    // 1. unrelated event type for the workspace — filtered by type
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e1",
      projectId: p10Project,
      eventType: "WorkAssigned",
      payload: { workId: W_ROOT },
      occurredAt: "t1",
    });
    // 2. intervention targeting the workspace
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e2",
      projectId: p10Project,
      eventType: "HumanInterventionApplied",
      payload: {
        actor: "user:gov",
        targetWorkspaceId: p10Root,
        summaryRef: "blob:s1",
        occurredAt: "t2",
        kind: "Steer",
      },
      occurredAt: "t2",
    });
    // 3. steer of ANOTHER workspace's work — filtered by scope
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e3",
      projectId: p10Project,
      eventType: "WorkSteered",
      payload: {
        workId: W_CHILD,
        fromRevision: 0,
        toRevision: 1,
        severity: "Normal",
      },
      occurredAt: "t3",
    });
    // 4. steer of this workspace's work
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e4",
      projectId: p10Project,
      eventType: "WorkSteered",
      payload: {
        workId: W_ROOT,
        fromRevision: 0,
        toRevision: 1,
        severity: "Critical",
      },
      occurredAt: "t4",
    });
    // 5. governance decision on a proposal originating here
    yield* insertProposalRow({
      proposalId: "prp_00000000-0000-7000-8000-0000000000d1",
      parentWorkspaceId: p10Root,
    });
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e5",
      projectId: p10Project,
      eventType: "DecisionRecorded",
      payload: {
        proposalId: "prp_00000000-0000-7000-8000-0000000000d1",
        proposalRevision: 1,
        decision: "Approve",
        decidedBy: "user:gov",
      },
      occurredAt: "t5",
    });
    // 6. decision on ANOTHER workspace's proposal — filtered by scope
    yield* insertProposalRow({
      proposalId: "prp_00000000-0000-7000-8000-0000000000d2",
      parentWorkspaceId: p10Child,
    });
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e6",
      projectId: p10Project,
      eventType: "DecisionRecorded",
      payload: {
        proposalId: "prp_00000000-0000-7000-8000-0000000000d2",
        proposalRevision: 1,
        decision: "Reject",
        decidedBy: "user:gov",
      },
      occurredAt: "t6",
    });
    // 7. intervention on a DESCENDANT workspace — not this workspace
    yield* insertEventRow({
      eventId: "evt_00000000-0000-7000-8000-0000000000e7",
      projectId: p10Project,
      eventType: "HumanInterventionApplied",
      payload: {
        actor: "user:gov",
        targetWorkspaceId: p10Child,
        summaryRef: "blob:s2",
        occurredAt: "t7",
        kind: "Stop",
      },
      occurredAt: "t7",
    });
  }),
);
