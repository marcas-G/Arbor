import type { AttentionRow } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useState } from "react";
import {
  abandonOrphanedVerification,
  acknowledgeProjectAttention,
} from "../api/attentionActions.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { SelfHealingWorkBinding } from "../problems/selfHealingScenarios.js";
import { SessionContext } from "../session/SessionContext.js";
import { Button } from "./Button.js";

export function AttentionAcknowledgeButton({
  projectId,
  row,
  token,
  onAcknowledged,
}: {
  readonly projectId: string;
  readonly row: Pick<
    AttentionRow,
    "dedupKey" | "occurredAt" | "targetWorkspaceId"
  >;
  readonly token?: string | null | undefined;
  readonly onAcknowledged?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveToken = token ?? session?.token ?? undefined;

  const handleClick = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void acknowledgeProjectAttention(
      projectId,
      {
        dedupKey: row.dedupKey,
        occurredAt: row.occurredAt,
        workspaceId: row.targetWorkspaceId,
      },
      effectiveToken,
    )
      .then((res) => {
        if (res.ok) {
          void queryClient?.invalidateQueries({ queryKey: ["view"] });
          onAcknowledged?.();
        } else {
          setError(res.message ?? t("views.attentionPage.acknowledgeFailed"));
        }
      })
      .catch(() => {
        setError(t("views.attentionPage.acknowledgeFailed"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="quiet"
        disabled={busy}
        onClick={handleClick}
      >
        {busy
          ? t("views.attentionPage.acknowledging")
          : t("views.attentionPage.acknowledgeButton")}
      </Button>
      {error !== null ? (
        <span role="alert" className="text-caption text-danger">
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function AbandonVerificationButton({
  projectId,
  verificationId,
  token,
  onAbandoned,
}: {
  readonly projectId: string;
  readonly verificationId: string;
  readonly token?: string | null | undefined;
  readonly onAbandoned?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveToken = token ?? session?.token ?? undefined;

  const handleClick = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void abandonOrphanedVerification(
      projectId,
      verificationId,
      "user-abandoned-orphaned-verification",
      effectiveToken,
    )
      .then((res) => {
        if (res.ok) {
          void queryClient?.invalidateQueries({ queryKey: ["view"] });
          onAbandoned?.();
        } else {
          setError(
            res.message ?? t("views.attentionPage.abandonVerificationFailed"),
          );
        }
      })
      .catch(() => {
        setError(t("views.attentionPage.abandonVerificationFailed"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="quiet"
        disabled={busy}
        onClick={handleClick}
      >
        {busy
          ? t("views.attentionPage.abandoningVerification")
          : t("views.attentionPage.abandonVerificationButton")}
      </Button>
      {error !== null ? (
        <span role="alert" className="text-caption text-danger">
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function QuickWorkActionButtons({
  projectId,
  workspaceId,
  workBinding,
  executionId,
  showRetry = false,
  showCancel = false,
  showStop = false,
  retryLabel,
  cancelLabel,
  stopLabel,
  actor,
  token,
  onSubmitted,
  onResolved,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly executionId?: string | undefined;
  readonly showRetry?: boolean | undefined;
  readonly showCancel?: boolean | undefined;
  readonly showStop?: boolean | undefined;
  readonly retryLabel?: string | undefined;
  readonly cancelLabel?: string | undefined;
  readonly stopLabel?: string | undefined;
  readonly actor?: string | undefined;
  readonly token?: string | null | undefined;
  readonly onSubmitted?: ((receipt: CommandReceiptView) => void) | undefined;
  readonly onResolved?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const submission = useCommandSubmission({
    actor: actor ?? session?.actor ?? "user:local",
    token: token ?? session?.token ?? undefined,
    onSubmitted: (receipt) => {
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
      onSubmitted?.(receipt);
      if (receipt.resolution === "Committed") {
        onResolved?.();
      }
    },
  });

  const canRetry = showRetry && workBinding !== undefined;
  const canCancel = showCancel && workBinding !== undefined;
  const canStop = showStop && executionId !== undefined;
  if (!canRetry && !canCancel && !canStop) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {canRetry ? (
          <Button
            type="button"
            variant="secondary"
            disabled={submission.isLocked}
            onClick={() => {
              if (submission.isLocked) return;
              void submission.submit("RetryWorkExecution", projectId, {
                workId: workBinding.workId,
                workspaceId,
                expectedWorkRevision: workBinding.expectedWorkRevision,
                reason: "user-retried-work-execution",
              });
            }}
          >
            {retryLabel ?? t("views.attentionPage.retryWorkButton")}
          </Button>
        ) : null}
        {canStop ? (
          <Button
            type="button"
            variant="quiet"
            disabled={submission.isLocked}
            onClick={() => {
              if (submission.isLocked) return;
              void submission.submit("StopExecution", projectId, {
                executionId,
              });
            }}
          >
            {stopLabel ?? t("views.attentionPage.stopExecutionButton")}
          </Button>
        ) : null}
        {canCancel ? (
          <Button
            type="button"
            variant="quiet"
            disabled={submission.isLocked}
            onClick={() => {
              if (submission.isLocked) return;
              void submission.submit("CancelWork", projectId, {
                workId: workBinding.workId,
                workspaceId,
                expectedWorkRevision: workBinding.expectedWorkRevision,
                reason: "user-cancelled-from-attention",
                provenance: { source: "HumanInput" },
              });
            }}
          >
            {cancelLabel ?? t("views.attentionPage.cancelWorkButton")}
          </Button>
        ) : null}
      </div>
      {submission.state.problem !== null ||
      submission.state.rejection !== null ||
      submission.state.abandonedNotice !== null ? (
        <FormFeedback
          state={submission.state}
          onRetry={() => {
            void submission.retryPending();
          }}
          onAbandon={() => {
            submission.abandonAndUnlock(() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
            });
          }}
        />
      ) : null}
    </div>
  );
}

export function ClearExpiredExecutableApprovalButton({
  actor,
  projectId,
  approvalId,
  expectedRevision,
  token,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="quiet"
          disabled={isLocked}
          onClick={() => {
            if (isLocked) return;
            void submit("ResolveExecutableApproval", projectId, {
              approvalId,
              expectedRevision,
              decision: "Reject",
              reason: "expired-approval-cleared",
            });
          }}
        >
          {state.phase === "submitting"
            ? t("views.queuePage.clearingExpired")
            : t("views.queuePage.clearExpiredButton")}
        </Button>
      </div>
      {state.problem !== null ||
      state.rejection !== null ||
      state.abandonedNotice !== null ? (
        <FormFeedback
          state={state}
          onRetry={() => {
            void retryPending();
          }}
          onAbandon={() => {
            abandonAndUnlock(onAbandonRefetch);
          }}
        />
      ) : null}
    </div>
  );
}
