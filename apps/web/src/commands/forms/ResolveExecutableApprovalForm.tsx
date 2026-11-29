import { useState } from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

export function ResolveExecutableApprovalForm({
  actor,
  projectId,
  approvalId,
  approvalRevision,
  summary,
  token,
  onSubmitted,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly approvalId: string;
  readonly approvalRevision: number;
  readonly summary: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const [decision, setDecision] = useState<"Approve" | "Reject">("Approve");
  const [reason, setReason] = useState("");
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted,
  });
  const doSubmit = (): void => {
    void submit("ResolveExecutableApproval", projectId, {
      approvalId,
      expectedRevision: approvalRevision,
      decision,
      reason: reason.trim().length === 0 ? null : reason.trim(),
    });
  };

  return (
    <Card title={t("governance.forms.execTitle")}>
      <div className={cn("arbor-command-form", "flex flex-col gap-ui-3")}>
        <p>{summary}</p>
        <Field
          control="select"
          label={t("governance.forms.approvalDecision")}
          value={decision}
          onChange={(next) => setDecision(next as "Approve" | "Reject")}
          options={[
            { value: "Approve", label: t("governance.forms.execApprove") },
            { value: "Reject", label: t("governance.forms.approvalReject") },
          ]}
        />
        <Field
          control="textarea"
          label={t("governance.common.optionalReason")}
          value={reason}
          onChange={setReason}
        />
        <FormFeedback state={state} onRetry={doSubmit} />
        {state.phase === "committed" && isExpiredReceipt(state.receipt) ? (
          <p role="status">{t("governance.forms.execExpired")}</p>
        ) : null}
        <Button
          variant={decision === "Approve" ? "primary" : "danger"}
          type="button"
          disabled={state.phase === "submitting"}
          onClick={doSubmit}
        >
          {decision === "Approve"
            ? t("governance.forms.approvalSubmit")
            : t("governance.forms.approvalRejectAction")}
        </Button>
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
