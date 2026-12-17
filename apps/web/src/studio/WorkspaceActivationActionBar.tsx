import type { AttentionRow } from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import {
  activateWorkspaceResourcesApi,
  fetchWorkspaceActivationStatus,
  type WorkspaceActivationStatusDto,
} from "../api/workspaceFilesFinops.js";
import { isWorkEpisodeBlockedRow } from "../components/AttentionBlockerActions.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import {
  BLOCKED_ACTION_DENIAL_MAP,
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { SessionContext } from "../session/SessionContext.js";

export const BOILERPLATE_ACTIVATION_SUMMARY =
  "Project resource activation is pending; file actions are unavailable.";

export const BOILERPLATE_WORK_BLOCKED_SUMMARY =
  "Work is blocked by a terminal no-effect action denial.";

function resolveConversationAttentionReasonLabel(
  rawReason: string | undefined,
  t: ReturnType<typeof useI18n>["t"],
): string | null {
  const code = rawReason?.trim();
  if (code === undefined || code.length === 0) return null;
  const provider = resolveEnumLabel(PROVIDER_FAILURE_CODE_MAP, code, t);
  if (provider.known) return provider.label;
  switch (code) {
    case "DeterministicFailure":
      return t("views.conversationTab.reasons.deterministicFailure");
    case "RequestRejected":
      return t("views.conversationTab.reasons.requestRejected");
    case "ContextBlocked":
      return t("views.conversationTab.reasons.contextBlocked");
    case "ReconciliationRequired":
      return t("views.conversationTab.reasons.reconciliationRequired");
    case "RetryBudgetExhausted":
      return t("views.conversationTab.reasons.retryBudgetExhausted");
    default:
      return null;
  }
}

export function formatAttentionRowSummary(
  row: Pick<
    AttentionRow,
    | "source"
    | "summaryRef"
    | "targetWorkspaceId"
    | "failureCode"
    | "safeDiagnostic"
  >,
  t: ReturnType<typeof useI18n>["t"],
  options?: {
    readonly workspaceName?: string | undefined;
    readonly isChildWorkspace?: boolean | undefined;
    readonly humanizeSandboxSummary?: boolean | undefined;
  },
): string {
  const trimmed = row.summaryRef.trim();
  const rawSource: string = row.source;

  if (
    row.source === "WorkspaceResourceActivationPending" &&
    trimmed === BOILERPLATE_ACTIVATION_SUMMARY
  ) {
    if (options?.isChildWorkspace === true && options.workspaceName) {
      return t("views.attentionPage.activationPendingSummaryChild", {
        name: options.workspaceName,
      });
    }
    return t("views.attentionPage.activationPendingSummaryRoot");
  }

  if (
    isWorkEpisodeBlockedRow(row) &&
    (trimmed.length === 0 ||
      trimmed === BOILERPLATE_WORK_BLOCKED_SUMMARY ||
      trimmed.startsWith("Work is blocked by "))
  ) {
    const code = row.failureCode?.trim();
    if (code !== undefined && code.length > 0) {
      const denial = resolveEnumLabel(BLOCKED_ACTION_DENIAL_MAP, code, t);
      if (denial.known) {
        return t("views.attentionPage.workEpisodeBlockedSummaryReason", {
          reason: denial.label,
        });
      }
      const provider = resolveEnumLabel(PROVIDER_FAILURE_CODE_MAP, code, t);
      if (provider.known) {
        return t("views.attentionPage.workEpisodeBlockedSummaryReason", {
          reason: provider.label,
        });
      }
    }
    return t("views.attentionPage.workEpisodeBlockedSummary");
  }

  if (
    row.source === "RuntimeSafetyEnvelope" &&
    /^execution \S+ interrupted by runtime safety envelope \(RuntimeSafetyStop\)$/i.test(
      trimmed,
    )
  ) {
    return t("views.attentionPage.summaries.runtimeSafetyEnvelope");
  }

  if (
    (rawSource === "RecoveryEscalation" ||
      rawSource === "ReconciliationEscalated") &&
    /^unreconcilable side effect:\s*execution \S+ escalated/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.reconciliationEscalated");
  }

  if (
    row.source === "VerifierOrphan" &&
    /^open verification \S+ has no active verifier execution/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.verifierOrphan");
  }

  if (
    row.source === "DependencyUnfulfillable" &&
    /^dependency \S+ marked unfulfillable/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.dependencyUnfulfillable");
  }

  if (
    row.source === "Deadlock" &&
    /^deadlock cycle \[.*\] awaits governance/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.deadlock");
  }

  if (
    rawSource === "VacantProducer" ||
    rawSource === "WaitingOnVacantProducer"
  ) {
    if (/^dependency \S+ waits on vacant producer workspace/i.test(trimmed)) {
      return t("views.attentionPage.summaries.vacantProducerBound");
    }
    if (/^An AnyProducer dependency is waiting/i.test(trimmed)) {
      return t("views.attentionPage.summaries.vacantProducerAny");
    }
  }

  if (
    row.source === "AssignWorkTargetBindingFailure" &&
    /^A committed AssignWork could not be proven/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.assignWorkBindingFailure");
  }

  if (
    rawSource === "SubmittedDecisionBindingFailure" &&
    /^A Scheduler decision action could not be safely recovered/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.submittedDecisionBindingFailure");
  }

  if (
    row.source === "LegacyAdoptionEvidenceInsufficient" &&
    /^Legacy action outcome cannot be proven/i.test(trimmed)
  ) {
    return t(
      "views.attentionPage.summaries.legacyAdoptionEvidenceInsufficient",
    );
  }

  if (row.source === "ProcessExecutionUnavailable") {
    if (/^Process execution is disabled/i.test(trimmed)) {
      return t("views.attentionPage.summaries.processExecutionDisabled");
    }
    if (/^No qualified Native OS process tuple is available/i.test(trimmed)) {
      return t("views.attentionPage.summaries.nativeOsTupleUnavailable");
    }
  }

  if (
    row.source === "SandboxPolicyDecisionRequired" &&
    /^A sandbox policy decision is required/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.sandboxPolicyDecisionRequired");
  }

  if (options?.humanizeSandboxSummary === true) {
    if (
      row.source === "SandboxProviderUnavailable" &&
      /^Required sandbox capabilities are unavailable/i.test(trimmed)
    ) {
      return t("views.attentionPage.summaries.sandboxProviderUnavailable");
    }
    if (
      row.source === "SandboxRecoveryBindingFailure" &&
      /^Sandbox recovery binding evidence is missing or invalid/i.test(trimmed)
    ) {
      return t("views.attentionPage.summaries.sandboxRecoveryBindingFailure");
    }
  }

  if (
    row.source === "TerminalProviderFailure" &&
    /^The model provider could not complete this Work execution/i.test(trimmed)
  ) {
    return t("views.attentionPage.summaries.terminalProviderFailure");
  }

  if (
    row.source === "TerminalProviderFailureIntegrity" &&
    /^Arbor cannot safely verify a terminal provider-failure recovery record/i.test(
      trimmed,
    )
  ) {
    return t("views.attentionPage.summaries.terminalProviderFailureIntegrity");
  }

  if (row.source === "ConversationNeedsAttention") {
    const match = /^Conversation response requires attention \(([^)]+)\)/i.exec(
      trimmed,
    );
    if (match !== null || trimmed === "conversation-needs-attention") {
      const reasonLabel = resolveConversationAttentionReasonLabel(
        row.failureCode ?? match?.[1],
        t,
      );
      return reasonLabel !== null
        ? t("views.attentionPage.summaries.conversationNeedsAttentionReason", {
            reason: reasonLabel,
          })
        : t("views.attentionPage.summaries.conversationNeedsAttentionGeneric");
    }
  }

  return row.summaryRef;
}

export function ChildWorkspaceActivationBar({
  workspaceId,
  workspaceName,
  onRefresh,
}: {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly onRefresh: () => void;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useQueryClient();
  const [statusInfo, setStatusInfo] =
    useState<WorkspaceActivationStatusDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setActionFailed(false);
    void fetchWorkspaceActivationStatus(
      workspaceId,
      session?.token,
      controller.signal,
    )
      .then((info) => {
        if (!controller.signal.aborted && info !== null) {
          setStatusInfo(info);
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [workspaceId, session?.token]);

  const runActivation = async (createMissing: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setActionFailed(false);
    try {
      const updated = await activateWorkspaceResourcesApi(
        workspaceId,
        createMissing,
        session?.token,
      );
      if (updated !== null) {
        setStatusInfo(updated);
        if (createMissing && updated.status !== "Active") {
          setActionFailed(true);
        }
      } else if (createMissing) {
        setActionFailed(true);
      }
      onRefresh();
      void queryClient.invalidateQueries({ queryKey: ["view"] });
    } catch {
      setActionFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const bannerText =
    statusInfo?.displayPath != null && !statusInfo.existsOnDisk
      ? t("views.attentionPage.childActivationMissingDirBanner", {
          name: workspaceName,
          path: statusInfo.displayPath,
        })
      : t("views.attentionPage.childActivationPendingBanner", {
          name: workspaceName,
        });

  const canProvisionOrActivate =
    statusInfo === null ||
    statusInfo.existsOnDisk ||
    statusInfo.canCreateMissingDirectory;

  const primaryLabel = busy
    ? t("views.attentionPage.activatingWorkspace")
    : statusInfo?.existsOnDisk === true
      ? t("views.attentionPage.activateWorkspaceNow")
      : t("views.attentionPage.createDirAndActivate");

  return (
    <section
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-0 border-b border-solid border-border/65 bg-surface-subtle/75 px-ui-4 py-1 text-caption"
      aria-label={t("views.attentionPage.title")}
      data-testid="child-workspace-activation-bar"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="inline-flex shrink-0 text-attention">
          <Icon name="folder" size={13} />
        </span>
        <p className="m-0 text-caption text-foreground" role="status">
          {bannerText}
        </p>
        {actionFailed ? (
          <span className="text-caption text-danger">
            {t("views.attentionPage.activationActionFailed")}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {canProvisionOrActivate ? (
          <Button
            variant="primary"
            disabled={busy}
            className="min-h-6 h-6 px-2.5 py-0 text-caption"
            onClick={() => {
              void runActivation(statusInfo?.existsOnDisk !== true);
            }}
          >
            {primaryLabel}
          </Button>
        ) : null}
        <Button
          variant="quiet"
          disabled={busy}
          className="min-h-6 h-6 px-2 py-0 text-caption"
          onClick={() => {
            void runActivation(false);
          }}
        >
          {t("views.workbench.refreshStatus")}
        </Button>
      </div>
    </section>
  );
}

export function InlineWorkspaceActivateButton({
  workspaceId,
  onActivated,
}: {
  readonly workspaceId: string;
  readonly onActivated: () => void;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const [statusInfo, setStatusInfo] =
    useState<WorkspaceActivationStatusDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetchWorkspaceActivationStatus(
      workspaceId,
      session?.token,
      controller.signal,
    )
      .then((info) => {
        if (!controller.signal.aborted && info !== null) {
          setStatusInfo(info);
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [workspaceId, session?.token]);

  const canAct =
    statusInfo === null ||
    statusInfo.existsOnDisk ||
    statusInfo.canCreateMissingDirectory;
  if (!canAct) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="primary"
        disabled={busy}
        className="min-h-7 h-7 px-3 py-0 text-caption"
        onClick={() => {
          if (busy) return;
          setBusy(true);
          setFailed(false);
          void activateWorkspaceResourcesApi(
            workspaceId,
            statusInfo?.existsOnDisk !== true,
            session?.token,
          )
            .then((updated) => {
              if (updated !== null && updated.status === "Active") {
                onActivated();
              } else {
                if (updated !== null) setStatusInfo(updated);
                setFailed(true);
                onActivated();
              }
            })
            .catch(() => {
              setFailed(true);
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        {busy
          ? t("views.attentionPage.activatingWorkspace")
          : statusInfo?.existsOnDisk === true
            ? t("views.attentionPage.activateWorkspaceNow")
            : t("views.attentionPage.createDirAndActivate")}
      </Button>
      {failed ? (
        <span className="text-caption text-danger">
          {t("views.attentionPage.activationActionFailed")}
        </span>
      ) : null}
    </div>
  );
}
