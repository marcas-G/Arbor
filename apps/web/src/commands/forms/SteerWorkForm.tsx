/**
 * W-08 — SteerWork form (RHF + Zod). Frozen payload:
 * {workId, workspaceId, steer:{severity,guidance}, expectedWorkRevision,
 * provenance:{source:"HumanInput"}}; Critical requires the explicit second
 * confirmation (P6 `04`).
 */
import { type FormEvent, useEffect, useMemo } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { Checkbox } from "../../components/ui/checkbox.js";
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
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly workId: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly expectedWorkRevision: number;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeSteerWorkSchema(t), [t]);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });
  const { handleSubmit, setValue, watch, formState, clearErrors } =
    useForm<SteerValues>({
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
  useEffect(() => {
    if (isLocked) return;
    setValue("workId", workId);
    setValue("workspaceId", workspaceId);
    setValue("expectedWorkRevision", expectedWorkRevision);
  }, [expectedWorkRevision, isLocked, setValue, workId, workspaceId]);
  const severity = watch("severity");
  const guidance = watch("guidance");
  const criticalConfirmed = watch("criticalConfirmed");
  const blocked = isLocked || (severity === "Critical" && !criticalConfirmed);
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) =>
      submit("SteerWork", projectId, {
        workId: values.workId,
        workspaceId: values.workspaceId,
        steer: {
          severity: values.severity,
          urgency: values.severity,
          operation: {
            kind: "DirectionGuidance",
            guidance: values.guidance,
          },
        },
        expectedWorkRevision: values.expectedWorkRevision,
        provenance: { source: "HumanInput" },
      }),
    )();
  };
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
          disabled={isLocked}
          rows={3}
          placeholder={t("governance.forms.steerPlaceholder")}
          error={formState.errors.guidance?.message}
          value={guidance}
          onChange={(next) => {
            setValue("guidance", next);
            clearErrors("guidance");
          }}
          onKeyDown={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              !blocked
            ) {
              event.preventDefault();
              doSubmit();
            }
          }}
        />
        <Field
          control="select"
          label={t("governance.forms.steerUrgency")}
          disabled={isLocked}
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
          <Checkbox
            label={t("governance.forms.steerCriticalConfirm")}
            disabled={isLocked}
            checked={criticalConfirmed}
            onCheckedChange={(checked) => {
              setValue("criticalConfirmed", checked);
            }}
          />
        ) : null}
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        <Button variant="primary" type="submit" disabled={blocked}>
          {t("governance.forms.steerSubmit")}
        </Button>
      </form>
    </Card>
  );
}
