/** P13 human RetryVerification form. Caller-bound identities are allocated
 * once and retained across uncertain transport retries, just like commandId. */
import { type FormEvent, useMemo, useRef, useState } from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeRetryVerificationSchema } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import { FormFeedback } from "./FormFeedback.js";

export function RetryVerificationForm({
  actor,
  projectId,
  workId,
  verificationId,
  expectedWorkRevision,
  token,
  onSubmitted,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly workId: string;
  readonly verificationId: string;
  readonly expectedWorkRevision: number;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeRetryVerificationSchema(t), [t]);
  const [summaryContent, setSummaryContent] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const successorVerificationId = useRef<string | null>(null);
  const verifierExecutionId = useRef<string | null>(null);
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted,
  });

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    successorVerificationId.current ??= `ver_${uuidv7()}`;
    verifierExecutionId.current ??= `exe_${uuidv7()}`;
    const payload = {
      workId,
      verificationId,
      expectedWorkRevision,
      summaryContent,
      successorVerificationId: successorVerificationId.current,
      verifierExecutionId: verifierExecutionId.current,
    };
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      setValidationError(
        parsed.error.issues[0]?.message ?? t("governance.common.checkInput"),
      );
      return;
    }
    setValidationError(null);
    void submit("RetryVerification", projectId, parsed.data);
  };

  return (
    <Card title={t("governance.forms.retryVerTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
        aria-label={t("governance.forms.retryVerTitle")}
      >
        <div className="flex flex-wrap items-center gap-2">
          <TechnicalIdChip
            id={workId}
            label={t("views.technicalId.work")}
            details={[
              {
                label: t("views.technicalId.verification"),
                value: verificationId,
              },
              {
                label: t("views.attentionPage.fields.workRevision"),
                value: expectedWorkRevision,
              },
            ]}
          />
          <span className={cn("arbor-command-static", "text-subtle")}>
            {t("views.revisionLabel", { revision: expectedWorkRevision })}
          </span>
        </div>
        <Field
          control="textarea"
          label={t("governance.forms.retryVerReason")}
          rows={3}
          placeholder={t("governance.forms.retryVerPlaceholder")}
          value={summaryContent}
          onChange={(value) => {
            setSummaryContent(value);
            setValidationError(null);
          }}
        />
        {validationError !== null ? (
          <p
            className={cn(
              "arbor-command-error",
              "m-0 text-small text-destructive",
            )}
          >
            {validationError}
          </p>
        ) : null}
        <FormFeedback state={state} onRetry={() => doSubmit()} />
        <Button
          variant="primary"
          type="submit"
          disabled={
            state.phase === "submitting" || summaryContent.trim() === ""
          }
        >
          {t("governance.forms.retryVerSubmit")}
        </Button>
      </form>
    </Card>
  );
}
