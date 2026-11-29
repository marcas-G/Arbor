/**
 * W-08 — StopExecution form (RHF + Zod). Frozen payload {executionId};
 * two-stage explicit confirmation; external Human/Parent stop REQUEST —
 * the server Authority Resolver remains the sole enforcement (P13 `02` U-3).
 */
import { type FormEvent, useMemo, useState } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeStopExecutionSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

type StopValues = { executionId: string; confirmed: boolean };

export function StopExecutionForm({
  actor,
  projectId,
  executionId,
  workspaceName,
  token,
  onSubmitted,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly executionId: string;
  readonly workspaceName?: string | undefined;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeStopExecutionSchema(t), [t]);
  const [stage, setStage] = useState<"idle" | "confirming">("idle");
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted,
  });
  const { handleSubmit, setValue, watch } = useForm<StopValues>({
    resolver: zodResolver(schema) as Resolver<StopValues>,
    defaultValues: {
      executionId,
      confirmed: false,
    },
  });
  const confirmed = watch("confirmed");
  const submissionLocked =
    state.phase === "submitting" || state.phase === "transport-failed";
  if (stage === "idle") {
    return (
      <Button variant="danger" onClick={() => setStage("confirming")}>
        {t("governance.forms.stopTitle")}
      </Button>
    );
  }
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) =>
      submit("StopExecution", projectId, {
        executionId: values.executionId,
        reason: "human-emergency-stop",
      }),
    )();
  };
  return (
    <Card title={t("governance.forms.stopAction")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <p>
          {workspaceName === undefined
            ? t("governance.forms.stopDescDefault")
            : t("governance.forms.stopDescWorkspace", { workspaceName })}
        </p>
        <label
          className={cn(
            "arbor-command-check",
            "flex items-center gap-ui-2 text-muted-foreground text-small",
          )}
        >
          <input
            type="checkbox"
            disabled={submissionLocked}
            checked={confirmed === true}
            onChange={(event) => {
              setValue("confirmed", event.target.checked);
            }}
          />
          {t("governance.forms.stopConfirmLabel")}
        </label>
        <FormFeedback state={state} onRetry={() => doSubmit()} />
        <div className="arbor-command-actions">
          <Button
            variant="danger"
            type="submit"
            disabled={state.phase === "submitting" || confirmed !== true}
          >
            {t("governance.forms.stopConfirmButton")}
          </Button>
          <Button
            variant="quiet"
            disabled={submissionLocked}
            onClick={() => setStage("idle")}
          >
            {t("governance.common.cancel")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
