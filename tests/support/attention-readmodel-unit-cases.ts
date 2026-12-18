import { describe, expect, it } from "vitest";
import type { WorkspaceId } from "../../packages/domain/dist/index.js";
import {
  type ProcessExecutionUnavailableProjectionRow,
  processExecutionUnavailableAttentionFactIdV1,
} from "../../packages/ports/src/index.js";
import {
  attentionCountsByWorkspace,
  deadlockCycleFingerprint,
  deriveAttentionRows,
  subtreeAttentionAggregate,
} from "../../packages/projection-runtime/src/index.js";
import {
  rowsOf,
  sixSourceFacts,
  W_A,
  W_B,
  W_CONS,
  WS_A,
  WS_B,
  WS_CONSUMER,
  WS_VACANT,
  WS_X,
} from "./attention-readmodel-support.js";
import { p10Child, p10Leaf, p10Root } from "./fixture-support.js";

export const registerAttentionReadmodelUnitTests = (): void => {
  describe("Native process-mode denial identity", () => {
    it("uses the frozen ordered canonical preimage for its stable attentionFactId", () => {
      const row = {
        executionId: "exe_1",
        workspaceId: "ws_1" as WorkspaceId,
        invocationId: "tin_1",
        providerTurnId: "ptn_1",
        logicalStepNo: 2,
        repairAttempt: 1,
        logicalActionId: "lac_1",
        actionIndex: 3,
        callRef: "call_1",
        reasonCode: "ProcessExecutionDisabled",
      } satisfies Omit<
        ProcessExecutionUnavailableProjectionRow,
        "attentionFactId" | "occurredAt" | "projectId"
      >;
      expect(processExecutionUnavailableAttentionFactIdV1(row)).toBe(
        "6c946a78a2803b402a3cdc3df973560356064e0a7671c7853642141290eb7e2d",
      );
      expect(
        processExecutionUnavailableAttentionFactIdV1({
          ...row,
          reasonCode: "NativeOsTupleUnavailable",
        }),
      ).not.toBe(processExecutionUnavailableAttentionFactIdV1(row));
    });
  });

  describe("LegacyAdoptionEvidenceInsufficient P10 source", () => {
    it("uses only the exact Execution Workspace, fact dedup, fixed code and safe summary", () => {
      const rows = deriveAttentionRows({
        unfulfillableEvents: [],
        deadlockEvents: [],
        safetyStopSettlements: [],
        reconciliationEscalatedEvents: [],
        legacyAdoptionEvidenceFailureEvents: [
          {
            attentionFactId: "att_ah14",
            executionId: "exe_ah14",
            targetWorkspaceId: WS_X,
            failureCode: "LegacyActionDispositionUnproven",
            firstDetectedAt: "2026-10-17T00:00:01.000Z",
          },
        ],
        openVerifications: [],
        executionSettlements: [],
        vacantProducerCandidates: [],
        workspaceVacancies: [],
        workOwners: [],
      });
      expect(rowsOf("LegacyAdoptionEvidenceInsufficient", rows)).toEqual([
        {
          source: "LegacyAdoptionEvidenceInsufficient",
          severity: "ActionRequired",
          targetWorkspaceId: WS_X,
          dedupKey: "att_ah14",
          summary:
            "Legacy action outcome cannot be proven; operator review is required.",
          occurredAt: "2026-10-17T00:00:01.000Z",
          failureCode: "LegacyActionDispositionUnproven",
          executionId: "exe_ah14",
        },
      ]);
    });
  });

  describe("Attention read-model — six sources / severity / target / dedupKey (02 §1)", () => {
    it("Normal is the absence of facts — no rows, no Normal rows", () => {
      expect(
        deriveAttentionRows({
          unfulfillableEvents: [],
          deadlockEvents: [],
          safetyStopSettlements: [],
          reconciliationEscalatedEvents: [],
          openVerifications: [],
          executionSettlements: [],
          vacantProducerCandidates: [],
          workspaceVacancies: [],
          workOwners: [],
        }),
      ).toEqual([]);
    });

    it("one example per source with the frozen severity/target/dedupKey mapping", () => {
      const rows = deriveAttentionRows(sixSourceFacts);

      const unfulfillable = rowsOf("DependencyUnfulfillable", rows);
      expect(unfulfillable).toHaveLength(1);
      expect(unfulfillable[0]).toMatchObject({
        severity: "Attention",
        targetWorkspaceId: WS_CONSUMER,
        dedupKey: "unfulfillable:dep_u1:2",
        occurredAt: "t1",
      });

      // Deadlock: emitted only under the No.42 project-idle gate — every
      // emitted fact is already Action Required; each cycle-member
      // workspace gets its own row (gate semantics, no conditional branch).
      const deadlocks = rowsOf("Deadlock", rows);
      expect(deadlocks).toHaveLength(2);
      expect(deadlocks.every((row) => row.severity === "ActionRequired")).toBe(
        true,
      );
      expect(new Set(deadlocks.map((row) => row.targetWorkspaceId))).toEqual(
        new Set([WS_A, WS_B]),
      );
      const fingerprint = deadlockCycleFingerprint(
        [W_A, W_B],
        ["dep_d1", "dep_d2"],
      );
      expect(deadlocks.map((row) => row.dedupKey).sort()).toEqual(
        [
          `deadlock:${fingerprint}:${WS_A}`,
          `deadlock:${fingerprint}:${WS_B}`,
        ].sort(),
      );

      const safety = rowsOf("RuntimeSafetyEnvelope", rows);
      expect(safety).toHaveLength(1);
      expect(safety[0]).toMatchObject({
        severity: "Attention",
        targetWorkspaceId: WS_X,
        dedupKey: "safety-stop:exe_s1",
      });

      const escalation = rowsOf("ReconciliationEscalated", rows);
      expect(escalation).toHaveLength(1);
      expect(escalation[0]).toMatchObject({
        severity: "ActionRequired",
        targetWorkspaceId: WS_X,
        dedupKey: "reconciliation-escalated:exe_r1:fp1",
        occurredAt: "t4",
      });

      // Verifier orphan: open verification × settled executions → Attention
      // → owner workspace; occurredAt = when the last bound verifier settled.
      const orphan = rowsOf("VerifierOrphan", rows);
      expect(orphan).toHaveLength(1);
      expect(orphan[0]).toMatchObject({
        severity: "Attention",
        targetWorkspaceId: p10Leaf,
        dedupKey: "verifier-orphan:ver_o1",
        occurredAt: "t5",
      });

      // GAP-01 positive: vacant-and-active producer → Attention → consumer
      // workspace, view label WaitingOnVacantProducer.
      const vacant = rowsOf("WaitingOnVacantProducer", rows);
      expect(vacant).toHaveLength(1);
      expect(vacant[0]).toMatchObject({
        severity: "Attention",
        targetWorkspaceId: WS_CONSUMER,
        dedupKey: "vacant-producer:dep_g1",
        occurredAt: null,
      });
      expect(vacant[0]?.summary).toContain("vacant producer");

      // GAP-01 negative: the retired producer emitted nothing.
      expect(
        rows.some((row) => row.dedupKey === "vacant-producer:dep_g2"),
      ).toBe(false);

      expect(rows).toHaveLength(7);
    });

    it("AssignWork binding failures map to Action Required at the Parent with fact-id dedup", () => {
      const attentionFactId = `att_${"a".repeat(64)}`;
      const rows = deriveAttentionRows({
        ...sixSourceFacts,
        assignWorkBindingFailureEvents: [
          {
            attentionFactId,
            executionId: "exe_assign_work_binding",
            targetWorkspaceId: WS_A,
            logicalActionId: "lac_assign_work_binding",
            committedCommandId: "cmd_assign_work_binding",
            failureCode: "ReceiptMismatch",
            occurredAt: "t6",
          },
          {
            attentionFactId,
            executionId: "exe_assign_work_binding",
            targetWorkspaceId: WS_A,
            logicalActionId: "lac_assign_work_binding",
            committedCommandId: "cmd_assign_work_binding",
            failureCode: "ReceiptMismatch",
            occurredAt: "t6",
          },
        ],
      });
      expect(rowsOf("AssignWorkTargetBindingFailure", rows)).toEqual([
        {
          source: "AssignWorkTargetBindingFailure",
          severity: "ActionRequired",
          targetWorkspaceId: WS_A,
          dedupKey: attentionFactId,
          summary: expect.stringContaining("ReceiptMismatch"),
          occurredAt: "t6",
          executionId: "exe_assign_work_binding",
        },
      ]);
    });

    it("Submitted DecisionEpisode binding failures map to safe Action Required with fact-id dedup", () => {
      const attentionFactId = `att_${"b".repeat(64)}`;
      const rows = deriveAttentionRows({
        ...sixSourceFacts,
        submittedDecisionBindingFailureEvents: [
          {
            attentionFactId,
            executionId: "exe_submitted_decision_binding",
            workspaceId: WS_A,
            firstDetectedAt: "t7",
          },
          {
            attentionFactId,
            executionId: "exe_submitted_decision_binding",
            workspaceId: WS_A,
            firstDetectedAt: "t7",
          },
        ],
      });
      expect(rowsOf("SubmittedDecisionBindingFailure", rows)).toEqual([
        {
          source: "SubmittedDecisionBindingFailure",
          severity: "ActionRequired",
          targetWorkspaceId: WS_A,
          dedupKey: attentionFactId,
          summary:
            "A Scheduler decision action could not be safely recovered; review is required.",
          occurredAt: "t7",
          executionId: "exe_submitted_decision_binding",
        },
      ]);
    });

    it("GAP-01 predicate edge: active producer WITH Open Work does not report", () => {
      const rows = deriveAttentionRows({
        ...sixSourceFacts,
        vacantProducerCandidates: [
          {
            dependencyId: "dep_g3",
            producerWorkspaceId: WS_VACANT,
            consumerWorkId: W_CONS,
          },
        ],
        workspaceVacancies: [
          { workspaceId: WS_VACANT, lifecycle: "Active", hasOpenWork: true },
        ],
      });
      expect(rowsOf("WaitingOnVacantProducer", rows)).toEqual([]);
    });

    it("verifier-orphan derived condition: active bound execution or no bound execution are not orphans", () => {
      const base = {
        ...sixSourceFacts,
        vacantProducerCandidates: [],
      };
      const active = deriveAttentionRows({
        ...base,
        executionSettlements: [
          { executionId: "exe_v1", settled: false, settledAt: null },
        ],
      });
      expect(rowsOf("VerifierOrphan", active)).toEqual([]);

      const unbound = deriveAttentionRows({
        ...base,
        openVerifications: [
          {
            verificationId: "ver_o2",
            ownerWorkspaceId: p10Leaf,
            executionIds: [],
            workId: W_CONS,
            targetWorkRevision: 1,
          },
        ],
      });
      expect(rowsOf("VerifierOrphan", unbound)).toEqual([]);
    });

    it("dedup on read keyed by the frozen identities — re-emissions collapse, distinct facts stay", () => {
      const rows = deriveAttentionRows({
        ...sixSourceFacts,
        deadlockEvents: [
          {
            cycleWorkIds: [W_A, W_B],
            dependencyIds: ["dep_d1", "dep_d2"],
            detectedAt: "t2",
          },
          {
            // same cycle, detected again later — same fingerprint
            cycleWorkIds: [W_B, W_A],
            dependencyIds: ["dep_d2", "dep_d1"],
            detectedAt: "t6",
          },
        ],
        reconciliationEscalatedEvents: [
          {
            executionId: "exe_r1",
            invocationRefsFingerprint: "fp1",
            workspaceId: WS_X,
            occurredAt: "t4",
          },
          {
            executionId: "exe_r1",
            invocationRefsFingerprint: "fp1",
            workspaceId: WS_X,
            occurredAt: "t7",
          },
          {
            // same execution, different refs fingerprint — distinct fact
            executionId: "exe_r1",
            invocationRefsFingerprint: "fp2",
            workspaceId: WS_X,
            occurredAt: "t8",
          },
        ],
      });
      expect(rowsOf("Deadlock", rows)).toHaveLength(2);
      const escalations = rowsOf("ReconciliationEscalated", rows);
      expect(escalations).toHaveLength(2);
      expect(new Set(escalations.map((row) => row.dedupKey))).toEqual(
        new Set([
          "reconciliation-escalated:exe_r1:fp1",
          "reconciliation-escalated:exe_r1:fp2",
        ]),
      );
    });
  });

  describe("bubbling (02 §2; SD §12.3)", () => {
    const rows = deriveAttentionRows(sixSourceFacts);

    it("subtree summary = aggregated severity counts over self + descendants; context never copied upward", () => {
      const parentOf = (workspaceId: typeof p10Leaf) =>
        workspaceId === p10Leaf
          ? p10Child
          : workspaceId === p10Child
            ? p10Root
            : null;
      const summaries = subtreeAttentionAggregate(rows, parentOf);

      // leaf owns the verifier orphan (Attention); child and root bubble it
      expect(summaries.get(p10Leaf)).toEqual({
        attention: 1,
        actionRequired: 0,
      });
      expect(summaries.get(p10Child)).toEqual({
        attention: 1,
        actionRequired: 0,
      });
      expect(summaries.get(p10Root)).toEqual({
        attention: 1,
        actionRequired: 0,
      });

      // with the deadlock members also under root via WS_A/WS_B parents:
      const summariesWithCycle = subtreeAttentionAggregate(
        rows,
        (workspaceId) =>
          workspaceId === WS_A || workspaceId === WS_B
            ? p10Root
            : parentOf(workspaceId),
      );
      // bubbling aggregates deduplicated facts: 2 deadlock rows (ActionRequired)
      expect(summariesWithCycle.get(p10Root)).toEqual({
        attention: 1,
        actionRequired: 2,
      });

      // structurally: the summary carries counts only — no context fields
      for (const summary of summariesWithCycle.values()) {
        expect(Object.keys(summary).sort()).toEqual([
          "actionRequired",
          "attention",
        ]);
      }
    });

    it("attentionCountsByWorkspace feeds the status overlay (attentionFacts)", () => {
      const counts = attentionCountsByWorkspace(rows);
      expect(counts.get(WS_A)).toBe(1);
      expect(counts.get(WS_CONSUMER)).toBe(2);
      expect(counts.get(p10Root)).toBeUndefined();
    });
  });
};
