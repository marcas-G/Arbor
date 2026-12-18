import type { ProjectId } from "@arbor/domain";
import { Effect } from "effect";
import {
  type AttentionRow,
  deriveAttentionRows,
  isVerificationSignalReconciliationSource,
  toReconciliationAttentionRow,
} from "../attention.js";
import type { ProjectionReadResultError } from "../errors.js";
import { loadAttentionFacts } from "./load-facts.js";
import { activeWorkBoundExecutions } from "./source-bindings.js";
import type {
  AttentionReadDeps,
  ConversationNeedsAttentionReadFact,
  TerminalProviderFailureReadFact,
} from "./types.js";

const applyProjectedAssignWorkFailures = (
  projectId: ProjectId,
  rows: ReadonlyArray<AttentionRow>,
  deps: AttentionReadDeps,
): Effect.Effect<ReadonlyArray<AttentionRow>, ProjectionReadResultError> =>
  Effect.gen(function* () {
    if (deps.listProjectedAssignWorkBindingFailures === undefined) return rows;
    const materialized =
      yield* deps.listProjectedAssignWorkBindingFailures(projectId);
    const active = yield* activeWorkBoundExecutions(
      projectId,
      materialized.map((row) => ({
        executionId: row.sourceExecutionId,
        workspaceId: row.targetWorkspaceId,
        targetWorkspaceId: row.targetWorkspaceId,
        sourceKind: "AssignWorkTargetBindingFailure" as const,
      })),
      deps,
    );
    return [
      ...rows.filter((row) => row.source !== "AssignWorkTargetBindingFailure"),
      ...materialized
        .filter((row) => active.has(row.sourceExecutionId))
        .map((row) => ({
          source: row.source,
          severity: row.severity,
          targetWorkspaceId: row.targetWorkspaceId,
          dedupKey: row.dedupKey,
          summary: row.summary,
          occurredAt: row.occurredAt,
          executionId: row.sourceExecutionId,
        })),
    ];
  });

const applyProjectedDeliverReplayFailures = (
  projectId: ProjectId,
  rows: ReadonlyArray<AttentionRow>,
  deps: AttentionReadDeps,
): Effect.Effect<ReadonlyArray<AttentionRow>, ProjectionReadResultError> =>
  Effect.gen(function* () {
    if (deps.listProjectedDeliverReplayFailures === undefined) return rows;
    const materialized =
      yield* deps.listProjectedDeliverReplayFailures(projectId);
    const active = yield* activeWorkBoundExecutions(
      projectId,
      materialized.map((row) => ({
        executionId: row.sourceExecutionId,
        workspaceId: row.targetWorkspaceId,
        targetWorkspaceId: row.targetWorkspaceId,
        sourceKind: "DeliverReplayFailure" as const,
      })),
      deps,
    );
    return [
      ...rows.filter((row) => row.source !== "DeliverReplayFailure"),
      ...materialized
        .filter((row) => active.has(row.sourceExecutionId))
        .map((row) => ({
          source: row.source,
          severity: row.severity,
          targetWorkspaceId: row.targetWorkspaceId,
          dedupKey: row.dedupKey,
          summary: row.summary,
          occurredAt: row.occurredAt,
          failureCode: row.failureCode,
          executionId: row.sourceExecutionId,
        })),
    ];
  });

const applyProjectedLegacyAdoptionFailures = (
  projectId: ProjectId,
  rows: ReadonlyArray<AttentionRow>,
  deps: AttentionReadDeps,
): Effect.Effect<ReadonlyArray<AttentionRow>, ProjectionReadResultError> =>
  Effect.gen(function* () {
    if (deps.listProjectedLegacyAdoptionFailures === undefined) return rows;
    const materialized =
      yield* deps.listProjectedLegacyAdoptionFailures(projectId);
    const active = yield* activeWorkBoundExecutions(
      projectId,
      materialized.map((row) => ({
        executionId: row.sourceExecutionId,
        workspaceId: row.workspaceId,
        targetWorkspaceId: row.workspaceId,
        sourceKind: "LegacyAdoptionEvidenceInsufficient" as const,
      })),
      deps,
    );
    return [
      ...rows.filter(
        (row) => row.source !== "LegacyAdoptionEvidenceInsufficient",
      ),
      ...materialized
        .filter((row) => active.has(row.sourceExecutionId))
        .map((row) => ({
          source: "LegacyAdoptionEvidenceInsufficient" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: row.attentionFactId,
          summary:
            "Legacy action outcome cannot be proven; operator review is required.",
          occurredAt: row.firstDetectedAt,
          failureCode: row.failureCode,
          executionId: row.sourceExecutionId,
        })),
    ];
  });

const mapTerminalProviderFailureRow = (
  fact: TerminalProviderFailureReadFact,
): AttentionRow =>
  "source" in fact
    ? {
        source: "TerminalProviderFailure" as const,
        severity: "ActionRequired" as const,
        targetWorkspaceId: fact.workspaceId,
        dedupKey: `terminal-provider-failure:${fact.workId}:${String(fact.workRevision)}:${fact.source.failureFingerprint}`,
        summary:
          "The model provider could not complete this Work execution. Review the provider configuration or connection, then explicitly steer the Work to retry.",
        occurredAt: fact.occurredAt,
        failureCode: fact.source.failureKind,
        workId: fact.workId,
        targetWorkRevision: fact.workRevision,
        terminalProviderFailure: {
          kind: "TerminalProviderFailure" as const,
          workId: fact.workId,
          workRevision: fact.workRevision,
          occurredAt: fact.occurredAt,
          failureCode: fact.source.failureKind,
          failureFingerprint: fact.source.failureFingerprint,
        },
      }
    : {
        source: "TerminalProviderFailureIntegrity" as const,
        severity: "ActionRequired" as const,
        targetWorkspaceId: fact.workspaceId,
        dedupKey: `terminal-provider-failure-integrity:${fact.executionId}:${fact.logicalStepNo}:${fact.repairAttempt}:${fact.failureCode}`,
        summary:
          "Arbor cannot safely verify a terminal provider-failure recovery record. Execution remains blocked; inspect the bounded integrity code before retrying.",
        occurredAt: fact.occurredAt,
        failureCode: fact.failureCode,
        workId: fact.workId,
        targetWorkRevision: fact.workRevision,
        terminalProviderFailure: {
          kind: "TerminalProviderFailureIntegrity" as const,
          workId: fact.workId,
          workRevision: fact.workRevision,
          occurredAt: fact.occurredAt,
          failureCode: fact.failureCode,
        },
      };

const applyRuntimeAndSandboxProjectedRows = (
  projectId: ProjectId,
  initialRows: ReadonlyArray<AttentionRow>,
  deps: AttentionReadDeps,
): Effect.Effect<ReadonlyArray<AttentionRow>, ProjectionReadResultError> =>
  Effect.gen(function* () {
    let rows = initialRows;
    if (deps.listProjectedWorkspaceResourceActivations !== undefined) {
      const activationRows =
        yield* deps.listProjectedWorkspaceResourceActivations(projectId);
      rows = [
        ...rows,
        ...activationRows.map((row) => ({
          source: "WorkspaceResourceActivationPending" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: `resource-activation:${row.projectId}:${row.workspaceId}:${row.resourceBoundaryRevision}`,
          summary:
            "Project resource activation is pending; file actions are unavailable.",
          occurredAt: row.occurredAt,
        })),
      ];
    }
    if (deps.listProjectedToolObservationReplayFailures !== undefined) {
      const replayRows =
        yield* deps.listProjectedToolObservationReplayFailures(projectId);
      rows = [
        ...rows,
        ...replayRows.map((row) => ({
          source: row.source,
          severity: row.severity,
          targetWorkspaceId: row.targetWorkspaceId,
          dedupKey: row.dedupKey,
          summary: row.summary,
          occurredAt: row.occurredAt,
        })),
      ];
    }
    if (
      deps.listProjectedVerificationSignalReconciliationFailures !== undefined
    ) {
      const reconciliation =
        yield* deps.listProjectedVerificationSignalReconciliationFailures(
          projectId,
        );
      rows = [
        ...rows.filter(
          (row) => !isVerificationSignalReconciliationSource(row.source),
        ),
        ...reconciliation.map(toReconciliationAttentionRow),
      ];
    }
    if (deps.listProjectedSandboxProviderUnavailableFailures !== undefined) {
      const unavailable =
        yield* deps.listProjectedSandboxProviderUnavailableFailures(projectId);
      rows = [
        ...rows.filter((row) => row.source !== "SandboxProviderUnavailable"),
        ...unavailable.map((row) => ({
          source: "SandboxProviderUnavailable" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: row.attentionFactId,
          summary:
            "Required sandbox capabilities are unavailable; execution did not start.",
          occurredAt: row.firstDetectedAt,
          executionId: row.executionId,
        })),
      ];
    }
    if (deps.listProjectedProcessExecutionUnavailable !== undefined) {
      const unavailable =
        yield* deps.listProjectedProcessExecutionUnavailable(projectId);
      rows = [
        ...rows.filter((row) => row.source !== "ProcessExecutionUnavailable"),
        ...unavailable.map((row) => ({
          source: "ProcessExecutionUnavailable" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: row.attentionFactId,
          summary:
            row.reasonCode === "ProcessExecutionDisabled"
              ? "Process execution is disabled for this daemon; the action was not started."
              : "No qualified Native OS process tuple is available; the action was not started.",
          occurredAt: row.occurredAt,
          failureCode: row.reasonCode,
          executionId: row.executionId,
        })),
      ];
    }
    if (deps.listSandboxRecoveryBindingFailures !== undefined) {
      const failures =
        yield* deps.listSandboxRecoveryBindingFailures(projectId);
      rows = [
        ...rows,
        ...failures.map((row) => ({
          source: "SandboxRecoveryBindingFailure" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: row.attentionFactId,
          summary:
            "Sandbox recovery binding evidence is missing or invalid; execution is paused.",
          occurredAt: row.intentAt,
          executionId: row.executionId,
        })),
      ];
    }
    if (deps.listSandboxPolicyDecisionRequired !== undefined) {
      const pending = yield* deps.listSandboxPolicyDecisionRequired(projectId);
      rows = [
        ...rows,
        ...pending.map((row) => ({
          source: "SandboxPolicyDecisionRequired" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: row.attentionFactId,
          summary:
            "A sandbox policy decision is required before execution can continue.",
          occurredAt: row.intentAt,
          executionId: row.executionId,
        })),
      ];
    }
    return rows;
  });

const mapConversationNeedsAttentionRow = (
  fact: ConversationNeedsAttentionReadFact,
): AttentionRow => ({
  source: "ConversationNeedsAttention" as const,
  severity: "ActionRequired" as const,
  targetWorkspaceId: fact.workspaceId,
  dedupKey: `conversation-needs-attention:${fact.messageId}`,
  summary: `Conversation response requires attention (${fact.attentionReason}). Review the diagnostic, then resume or cancel the response.`,
  occurredAt: fact.occurredAt,
  failureCode: fact.attentionReason,
  ...(fact.safeDiagnostic === undefined
    ? {}
    : { diagnosticSummary: fact.safeDiagnostic }),
  conversationAttention: {
    messageId: fact.messageId,
    jobRevision: fact.jobRevision,
    attentionReason: fact.attentionReason,
    canResume: true,
    canCancel: true,
    ...(fact.safeDiagnostic === undefined
      ? {}
      : { safeDiagnostic: fact.safeDiagnostic }),
  },
  availableActions: [
    "ResumeConversationResponse",
    "CancelConversationResponse",
  ] as const,
});

const compareConversationAttentionFacts = (
  left: ConversationNeedsAttentionReadFact,
  right: ConversationNeedsAttentionReadFact,
): number => {
  if (left.occurredAt !== right.occurredAt) {
    return left.occurredAt > right.occurredAt ? -1 : 1;
  }
  return left.messageId.localeCompare(right.messageId);
};

/** Attention view entry: pure function of canonical state + journal —
 * load facts, derive deduplicated rows (P10 `02` §3). Zero canonical
 * mutation; disposition of any row is a human/parent governance command. */
export const deriveProjectAttention = (
  projectId: ProjectId,
  deps: AttentionReadDeps,
): Effect.Effect<ReadonlyArray<AttentionRow>, ProjectionReadResultError> =>
  Effect.gen(function* () {
    let rows: ReadonlyArray<AttentionRow> = deriveAttentionRows(
      yield* loadAttentionFacts(projectId, deps),
    );
    rows = yield* applyProjectedAssignWorkFailures(projectId, rows, deps);
    rows = yield* applyProjectedDeliverReplayFailures(projectId, rows, deps);
    if (deps.listProjectedSubmittedDecisionBindingFailures !== undefined) {
      const materialized =
        yield* deps.listProjectedSubmittedDecisionBindingFailures(projectId);
      rows = [
        ...rows.filter(
          (row) => row.source !== "SubmittedDecisionBindingFailure",
        ),
        ...materialized.map((row) => ({
          source: "SubmittedDecisionBindingFailure" as const,
          severity: "ActionRequired" as const,
          targetWorkspaceId: row.workspaceId,
          dedupKey: row.attentionFactId,
          summary:
            "A Scheduler decision action could not be safely recovered; review is required.",
          occurredAt: row.firstDetectedAt,
          executionId: row.sourceExecutionId,
        })),
      ];
    }
    rows = yield* applyProjectedLegacyAdoptionFailures(projectId, rows, deps);
    rows = yield* applyRuntimeAndSandboxProjectedRows(projectId, rows, deps);
    if (deps.listTerminalProviderFailures !== undefined) {
      const failures = yield* deps.listTerminalProviderFailures(projectId);
      rows = [
        ...rows.filter(
          (row) =>
            row.source !== "TerminalProviderFailure" &&
            row.source !== "TerminalProviderFailureIntegrity",
        ),
        ...failures.map(mapTerminalProviderFailureRow),
      ];
    }
    if (deps.listConversationNeedsAttention !== undefined) {
      const conversationRows = [
        ...(yield* deps.listConversationNeedsAttention(projectId)),
      ].sort(compareConversationAttentionFacts);
      rows = [
        ...rows.filter((row) => row.source !== "ConversationNeedsAttention"),
        ...conversationRows.map(mapConversationNeedsAttentionRow),
      ];
    }
    if (deps.resolveOutcomeUnknownDetails !== undefined) {
      const escalationExecIds = Array.from(
        new Set(
          rows
            .filter(
              (row) =>
                row.source === "ReconciliationEscalated" &&
                typeof row.executionId === "string" &&
                row.executionId.length > 0,
            )
            .map((row) => row.executionId as string),
        ),
      );
      if (escalationExecIds.length > 0) {
        const detailsByExec = yield* deps.resolveOutcomeUnknownDetails(
          projectId,
          escalationExecIds,
        );
        rows = rows.map((row) => {
          if (
            row.source !== "ReconciliationEscalated" ||
            row.executionId === undefined
          ) {
            return row;
          }
          const detail = detailsByExec.get(row.executionId);
          if (detail === undefined) return row;
          return {
            ...row,
            ...(detail.workId === undefined ? {} : { workId: detail.workId }),
            ...(detail.targetWorkRevision === undefined
              ? {}
              : { targetWorkRevision: detail.targetWorkRevision }),
            outcomeUnknown: detail,
          };
        });
      }
    }
    if (deps.listAcknowledgedAttentionKeys !== undefined) {
      const acknowledged = yield* deps.listAcknowledgedAttentionKeys(projectId);
      if (acknowledged.size > 0) {
        rows = rows.filter(
          (row) =>
            !acknowledged.has(`${row.dedupKey}::${row.occurredAt ?? ""}`) &&
            !acknowledged.has(row.dedupKey),
        );
      }
    }
    return rows;
  });
