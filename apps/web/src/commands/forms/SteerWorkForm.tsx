/**
 * W-08 — SteerWork form (RHF + Zod). Frozen payload:
 * {workId, workspaceId, steer:{severity,guidance}, expectedWorkRevision,
 * provenance:{source:"HumanInput"}}; Critical requires the explicit second
 * confirmation (P6 `04`).
 */
import { type FormEvent, useMemo } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeSteerWorkSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

type SteerValues = {
  workId: string;
  workspaceId: string;
  guidance: string;
  severity: "Normal" | "Critical";
  criticalConfirmed: boolean;
  expectedWorkRevision: number;
};

export function SteerWorkForm({
  actor,
  projectId,
  workId,
  workspaceId,
  objective,
  expectedWorkRevision,
  token,
  onSubmitted,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly workId: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly expectedWorkRevision: number;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeSteerWorkSchema(t), [t]);
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted,
  });
  const { handleSubmit, setValue, watch, formState } = useForm<SteerValues>({
    resolver: zodResolver(schema) as Resolver<SteerValues>,
    defaultValues: {
      workId,
      workspaceId,
      guidance: "",
      severity: "Normal",
      criticalConfirmed: false,
      expectedWorkRevision,
    },
  });
  const severity = watch("severity");
  const guidance = watch("guidance");
  const criticalConfirmed = watch("criticalConfirmed");
  const submissionLocked =
    state.phase === "submitting" || state.phase === "transport-failed";
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) =>
      submit("SteerWork", projectId, {
        workId: values.workId,
        workspaceId: values.workspaceId,
        steer: {
          severity: values.severity,
          guidance: values.guidance,
        },
        expectedWorkRevision: values.expectedWorkRevision,
        provenance: { source: "HumanInput" },
      }),
    )();
  };
  const blocked =
    state.phase === "submitting" ||
    (severity === "Critical" && !criticalConfirmed);
  return (
    <Card title={t("governance.forms.steerTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <p className={cn("arbor-command-static", "text-subtle")}>{objective}</p>
        <Field
          control="textarea"
          label={t("governance.forms.steerField")}
          disabled={submissionLocked}
          rows={3}
          placeholder={t("governance.forms.steerPlaceholder")}
          value={guidance}
          onChange={(next) => {
            setValue("guidance", next);
          }}
        />
        {formState.errors.guidance ? (
          <p
            className={cn(
              "arbor-command-error",
              "m-0 text-small text-destructive",
            )}
          >
            {formState.errors.guidance.message}
          </p>
        ) : null}
        <Field
          control="select"
          label={t("governance.forms.steerUrgency")}
          disabled={submissionLocked}
          value={severity}
          onChange={(next) => {
            setValue("severity", next as SteerValues["severity"]);
            setValue("criticalConfirmed", false);
          }}
          options={[
            { value: "Normal", label: t("governance.forms.steerNormal") },
            { value: "Critical", label: t("governance.forms.steerUrgent") },
          ]}
        />
        {severity === "Critical" ? (
          <label
            className={cn(
              "arbor-command-check",
              "flex items-center gap-ui-2 text-muted-foreground text-small",
            )}
          >
            <input
              type="checkbox"
              disabled={submissionLocked}
              checked={criticalConfirmed}
              onChange={(event) => {
                setValue("criticalConfirmed", event.target.checked);
              }}
            />
            {t("governance.forms.steerCriticalConfirm")}
          </label>
        ) : null}
        <FormFeedback state={state} onRetry={() => doSubmit()} />
        <Button variant="primary" type="submit" disabled={blocked}>
          {t("governance.forms.steerSubmit")}
        </Button>
      </form>
    </Card>
  );
}
