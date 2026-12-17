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
  embedded = false,
  defaultSummary,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly workId: string;
  readonly verificationId: string;
  readonly expectedWorkRevision: number;
  readonly token?: string | undefined;
  readonly embedded?: boolean | undefined;
  readonly defaultSummary?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeRetryVerificationSchema(t), [t]);
  const [summaryContent, setSummaryContent] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const successorVerificationId = useRef<string | null>(null);
  const verifierExecutionId = useRef<string | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: (receipt) => {
        successorVerificationId.current = null;
        verifierExecutionId.current = null;
        onSubmitted(receipt);
      },
      onAbandonRefetch,
      onReleasePending: () => {
        successorVerificationId.current = null;
        verifierExecutionId.current = null;
      },
    });

  const effectiveSummary =
    summaryContent.trim().length > 0
      ? summaryContent
      : (defaultSummary?.trim() ?? "");

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    const nextVerificationId =
      successorVerificationId.current ?? `ver_${uuidv7()}`;
    const nextExecutionId = verifierExecutionId.current ?? `exe_${uuidv7()}`;
    const payload = {
      workId,
      verificationId,
      expectedWorkRevision,
      summaryContent: effectiveSummary,
      successorVerificationId: nextVerificationId,
      verifierExecutionId: nextExecutionId,
    };
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      setValidationError(
        parsed.error.issues[0]?.message ?? t("governance.common.checkInput"),
      );
      return;
    }
    successorVerificationId.current = nextVerificationId;
    verifierExecutionId.current = nextExecutionId;
    setValidationError(null);
    void submit("RetryVerification", projectId, parsed.data);
  };

  const formNode = (
    <form
      className={cn(
        "arbor-command-form",
        embedded ? "flex flex-col gap-2.5" : "flex flex-col gap-ui-3",
      )}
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
        control={embedded ? "input" : "textarea"}
        label={
          defaultSummary !== undefined
            ? t("governance.common.optionalReason")
            : t("governance.forms.retryVerReason")
        }
        disabled={isLocked}
        rows={embedded ? undefined : 3}
        placeholder={t("governance.forms.retryVerPlaceholder")}
        error={validationError ?? undefined}
        value={summaryContent}
        onChange={(value) => {
          setSummaryContent(value);
          setValidationError(null);
        }}
        onKeyDown={(event) => {
          if (
            (event.ctrlKey || event.metaKey) &&
            event.key === "Enter" &&
            !event.nativeEvent.isComposing &&
            !isLocked
          ) {
            event.preventDefault();
            doSubmit();
          }
        }}
      />
      <FormFeedback
        state={state}
        onRetry={() => void retryPending()}
        onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
      />
      <div>
        <Button
          variant="primary"
          type="submit"
          disabled={isLocked || effectiveSummary === ""}
        >
          {t("governance.forms.retryVerSubmit")}
        </Button>
      </div>
    </form>
  );

  if (embedded) {
    return formNode;
  }

  return <Card title={t("governance.forms.retryVerTitle")}>{formNode}</Card>;
}
