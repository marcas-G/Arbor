import { type FormEvent, useRef, useState } from "react";
import { Button } from "../../components/Button.js";
import { Field } from "../../components/Field.js";
import { useI18n } from "../../i18n/I18nProvider.js";

export function ApprovalDecisionActions({
  isLocked,
  onApprove,
  onRedoWithCorrection,
  onDirectReject,
}: {
  readonly isLocked: boolean;
  readonly onApprove: () => void;
  readonly onRedoWithCorrection: (correction: string) => void;
  readonly onDirectReject: () => void;
}) {
  const { t } = useI18n();
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [correction, setCorrection] = useState("");
  const [correctionError, setCorrectionError] = useState<string | undefined>(
    undefined,
  );
  const correctionContainerRef = useRef<HTMLFormElement | null>(null);

  const toggleCorrection = (): void => {
    setCorrectionError(undefined);
    setCorrectionOpen((prev) => {
      const next = !prev;
      if (next) {
        queueMicrotask(() => {
          correctionContainerRef.current?.querySelector("textarea")?.focus();
        });
      }
      return next;
    });
  };

  const submitCorrection = (event?: FormEvent): void => {
    event?.preventDefault();
    if (isLocked) return;
    const trimmed = correction.trim();
    if (trimmed.length === 0) {
      setCorrectionError(t("governance.forms.approvalCorrectionRequired"));
      return;
    }
    setCorrectionError(undefined);
    onRedoWithCorrection(trimmed);
  };

  return (
    <div className="flex flex-col gap-ui-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          type="button"
          disabled={isLocked}
          onClick={onApprove}
        >
          {t("governance.forms.approvalApproveExec")}
        </Button>
        <Button
          variant="secondary"
          type="button"
          disabled={isLocked}
          aria-expanded={correctionOpen}
          onClick={toggleCorrection}
        >
          {t("governance.forms.approvalRedoWithFeedback")}
        </Button>
        <Button
          variant="quiet"
          type="button"
          disabled={isLocked}
          className="border border-solid border-destructive/35 text-danger hover:bg-destructive/10"
          onClick={onDirectReject}
        >
          {t("governance.forms.approvalDirectReject")}
        </Button>
      </div>

      {correctionOpen ? (
        <form
          ref={correctionContainerRef}
          data-testid="approval-correction-form"
          className="flex flex-col gap-2 rounded-md border border-solid border-border/75 bg-surface-subtle/50 p-3"
          onSubmit={submitCorrection}
        >
          <Field
            control="textarea"
            rows={2}
            label={t("governance.forms.approvalCorrectionLabel")}
            placeholder={t("governance.forms.approvalCorrectionPlaceholder")}
            disabled={isLocked}
            value={correction}
            error={correctionError}
            onChange={(next) => {
              setCorrection(next);
              if (correctionError !== undefined) {
                setCorrectionError(undefined);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !isLocked) {
                event.preventDefault();
                setCorrectionOpen(false);
                return;
              }
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === "Enter" &&
                !event.nativeEvent.isComposing &&
                !isLocked
              ) {
                event.preventDefault();
                submitCorrection();
              }
            }}
          />
          <p className="m-0 text-caption text-muted-foreground">
            {t("governance.forms.approvalCorrectionHint")}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="quiet"
              disabled={isLocked}
              onClick={() => setCorrectionOpen(false)}
            >
              {t("governance.common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={isLocked}>
              {t("governance.forms.approvalRedoSubmit")}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
