import type {
  AttentionRow,
  CurrentWorkSummary,
  WorkDetailRes,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";

export type SelfHealingScenario =
  | { readonly kind: "sandbox-missing" }
  | {
      readonly kind: "outcome-unknown";
      readonly executionId?: string | undefined;
      readonly actionId?: string | undefined;
      readonly actionSummary?: string | undefined;
      readonly targetWorkId?: string | undefined;
    }
  | {
      readonly kind: "provider-blocked";
      readonly failureCode?: string | undefined;
      readonly occurredAt?: string | undefined;
      readonly targetWorkId?: string | undefined;
    }
  | {
      readonly kind: "sealed-readonly";
      readonly targetType: "work" | "project";
      readonly objective?: string | undefined;
    };

export interface SelfHealingWorkBinding {
  readonly workId: string;
  readonly objective: string;
  readonly expectedWorkRevision: number;
}

export function deriveWorkSelfHealingScenario(
  work: WorkDetailRes,
): SelfHealingScenario | null {
  const sealed: unknown = Reflect.get(work, "sealed");
  const sealedReadOnly: unknown = Reflect.get(work, "sealedReadOnly");
  const disposition: unknown = Reflect.get(work, "disposition");
  const stage: unknown = Reflect.get(work, "stage");
  const outcomeUnknown: unknown = Reflect.get(work, "outcomeUnknown");
  if (
    sealed === true ||
    sealedReadOnly === true ||
    disposition === "ReadOnlySealed" ||
    disposition === "UnboundLegacy" ||
    work.terminalProviderFailure?.kind === "TerminalProviderFailureIntegrity"
  ) {
    return {
      kind: "sealed-readonly",
      targetType: "work",
      objective: work.objective,
    };
  }
  if (work.terminalProviderFailure !== undefined) {
    return {
      kind: "provider-blocked",
      failureCode: work.terminalProviderFailure.failureCode,
      occurredAt: work.terminalProviderFailure.occurredAt,
      targetWorkId: work.workId,
    };
  }
  if (
    stage === "BlockedOutcomeUnknown" ||
    stage === "OutcomeUnknown" ||
    outcomeUnknown !== undefined
  ) {
    const ou =
      typeof outcomeUnknown === "object" && outcomeUnknown !== null
        ? (outcomeUnknown as Record<string, unknown>)
        : undefined;
    const refs = Array.isArray(ou?.invocationRefs)
      ? ou.invocationRefs.filter(
          (ref): ref is string => typeof ref === "string" && ref.length > 0,
        )
      : [];
    return {
      kind: "outcome-unknown",
      executionId:
        typeof ou?.executionId === "string" ? ou.executionId : undefined,
      actionId: typeof ou?.actionId === "string" ? ou.actionId : refs[0],
      actionSummary:
        typeof ou?.actionSummary === "string" ? ou.actionSummary : undefined,
    };
  }
  if (work.blockedEpisode !== undefined) {
    const actions = work.blockedEpisode.blockers.flatMap(
      (blocker) => blocker.failedActions,
    );
    const hasSandboxMissing = actions.some(
      (action) =>
        action.denialCategory === "NativeOsTupleUnavailable" ||
        action.denialCategory === "ProcessExecutionDisabled",
    );
    if (hasSandboxMissing) {
      return { kind: "sandbox-missing" };
    }
  }
  return null;
}

export function deriveAttentionSelfHealingScenario(
  row: AttentionRow,
): SelfHealingScenario | null {
  const rawSource: string = row.source;
  switch (rawSource) {
    case "SandboxProviderUnavailable":
    case "ProcessExecutionUnavailable":
      return { kind: "sandbox-missing" };
    case "ToolObservationReplayEvidenceFailure":
    case "DeliverReplayFailure":
    case "RecoveryEscalation":
    case "ReconciliationEscalated":
    case "F18VerificationSignalReconciliation":
    case "VerificationSignalReconciliation":
      return { kind: "outcome-unknown", targetWorkId: row.workId };
    case "TerminalProviderFailure":
      return {
        kind: "provider-blocked",
        failureCode:
          row.terminalProviderFailure?.failureCode ?? row.failureCode,
        occurredAt: row.terminalProviderFailure?.occurredAt ?? row.occurredAt,
        targetWorkId: row.terminalProviderFailure?.workId ?? row.workId,
      };
    case "LegacyAdoptionEvidenceInsufficient":
      return { kind: "sealed-readonly", targetType: "project" };
    case "AssignWorkTargetBindingFailure":
    case "SandboxRecoveryBindingFailure":
    case "TerminalProviderFailureIntegrity":
      return { kind: "sealed-readonly", targetType: "work" };
    default:
      return null;
  }
}

export function deriveWorkspaceSelfHealingScenario(
  detail: WorkspaceDetailRes | undefined,
): SelfHealingScenario | null {
  if (detail === undefined) return null;
  if (detail.executionSummary?.sandboxPolicy?.status === "Unavailable") {
    return { kind: "sandbox-missing" };
  }
  const hasUnboundLegacy = Array.isArray(detail.inboxUnconsumed)
    ? detail.inboxUnconsumed.some(
        (entry) => entry.target?.kind === "RetryVerificationUnboundLegacy",
      )
    : false;
  if (hasUnboundLegacy) {
    return { kind: "sealed-readonly", targetType: "work" };
  }
  return null;
}

export function deriveAttentionRowWorkBinding(
  row: AttentionRow,
  currentWork: CurrentWorkSummary | null | undefined,
): SelfHealingWorkBinding | undefined {
  const explicitWorkId = row.terminalProviderFailure?.workId ?? row.workId;
  const explicitRevision =
    row.terminalProviderFailure?.workRevision ?? row.targetWorkRevision;
  if (explicitWorkId !== undefined && explicitRevision !== undefined) {
    return {
      workId: explicitWorkId,
      expectedWorkRevision: explicitRevision,
      objective: currentWork?.objective ?? "",
    };
  }
  if (currentWork?.workId !== undefined) {
    return {
      workId: currentWork.workId,
      expectedWorkRevision: currentWork.revision,
      objective: currentWork.objective,
    };
  }
  return undefined;
}
