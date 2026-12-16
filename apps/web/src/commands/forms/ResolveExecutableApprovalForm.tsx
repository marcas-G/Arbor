import { Card } from "../../components/Card.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { ApprovalDecisionActions } from "./ApprovalDecisionActions.js";
import { FormFeedback } from "./FormFeedback.js";

export function ResolveExecutableApprovalForm({
  actor,
  projectId,
  approvalId,
  approvalRevision,
  summary,
  token,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly approvalId: string;
  readonly approvalRevision: number;
  readonly summary: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const displaySummary =
    summary.trim() === "Executable approval requires review"
      ? locale === "en"
        ? "Review and approve or reject this tool action."
        : "请确认是否放行该工具操作，或纠正并拒绝本次执行。"
      : summary;
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });

  const submitDecision = (
    decision: "Approve" | "Reject",
    reason: string | null,
  ): void => {
    void submit("ResolveExecutableApproval", projectId, {
      approvalId,
      expectedRevision: approvalRevision,
      decision,
      reason,
    });
  };

  return (
    <Card title={t("governance.forms.execTitle")}>
      <div className={cn("arbor-command-form", "flex flex-col gap-ui-3")}>
        <p className="m-0">{displaySummary}</p>
        <ApprovalDecisionActions
          isLocked={isLocked}
          onApprove={() => submitDecision("Approve", null)}
          onRedoWithCorrection={(correction) =>
            submitDecision("Reject", correction)
          }
          onDirectReject={() => submitDecision("Reject", null)}
        />
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        {state.phase === "committed" && isExpiredReceipt(state.receipt) ? (
          <p role="status">{t("governance.forms.execExpired")}</p>
        ) : null}
      </div>
    </Card>
  );
}

const isExpiredReceipt = (receipt: CommandReceiptView | null): boolean => {
  if (receipt?.resolution !== "Committed") return false;
  if (typeof receipt.result !== "object" || receipt.result === null) {
    return false;
  }
  return (receipt.result as Record<string, unknown>).state === "Expired";
};
