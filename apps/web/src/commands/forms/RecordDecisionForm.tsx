/**
 * W-08 — RecordDecision form (RHF + Zod). Frozen payload:
 * {proposalId, expectedProposalRevision, outcome:{_tag}}; targets come from
 * structured contexts only (W-00 proof: gov: entryKey binding) — no manual
 * proposalId entry path in the product surface.
 */
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeRecordDecisionSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

export interface DecisionTarget {
  readonly proposalId: string;
  readonly proposalRevision: number;
  readonly summary: string;
}

type DecisionValues = {
  proposalId: string;
  expectedProposalRevision: number;
  outcome: "Approve" | "Reject";
};

export function RecordDecisionForm({
  actor,
  projectId,
  target,
  token,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly target: DecisionTarget;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeRecordDecisionSchema(t), [t]);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });
  const { handleSubmit, setValue, watch, formState, clearErrors } =
    useForm<DecisionValues>({
      resolver: zodResolver(schema) as Resolver<DecisionValues>,
      defaultValues: {
        proposalId: target.proposalId,
        expectedProposalRevision: target.proposalRevision,
        outcome: "Approve",
      },
    });
  useEffect(() => {
    if (isLocked) return;
    setValue("proposalId", target.proposalId);
    setValue("expectedProposalRevision", target.proposalRevision);
  }, [isLocked, setValue, target.proposalId, target.proposalRevision]);

  const outcome = watch("outcome");
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (outcome !== "Approve" && outcome !== "Reject") {
      setDecisionError(t("governance.validation.decisionRequired"));
      return;
    }
    setDecisionError(null);
    void handleSubmit((values) =>
      submit("RecordDecision", projectId, {
        proposalId: values.proposalId,
        expectedProposalRevision: values.expectedProposalRevision,
        outcome: { _tag: values.outcome },
      }),
    )();
  };
  const fieldError =
    decisionError ??
    (formState.errors.outcome !== undefined
      ? t("governance.validation.decisionRequired")
      : undefined);

  return (
    <Card title={t("governance.forms.decisionTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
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
      >
        <p>{target.summary}</p>
        <Field
          control="select"
          label={t("governance.forms.decisionField")}
          disabled={isLocked}
          value={outcome}
          error={fieldError}
          onChange={(next) => {
            setValue("outcome", next as DecisionValues["outcome"]);
            setDecisionError(null);
            clearErrors("outcome");
          }}
          options={[
            { value: "Approve", label: t("governance.forms.decisionApprove") },
            { value: "Reject", label: t("governance.forms.decisionReject") },
          ]}
        />
        <p className="m-0 text-caption text-muted-foreground">
          {t("governance.forms.approvalShortcutHint")}
        </p>
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        <Button
          variant={outcome === "Approve" ? "primary" : "danger"}
          type="submit"
          disabled={isLocked}
        >
          <Icon name={outcome === "Approve" ? "check" : "close"} size={15} />
          {t("governance.forms.decisionSubmit")}
        </Button>
      </form>
    </Card>
  );
}
