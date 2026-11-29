/**
 * W-08 — RecordDecision form (RHF + Zod). Frozen payload:
 * {proposalId, expectedProposalRevision, outcome:{_tag}}; targets come from
 * structured contexts only (W-00 proof: gov: entryKey binding) — no manual
 * proposalId entry path in the product surface.
 */
import { type FormEvent, useMemo } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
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
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly target: DecisionTarget;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeRecordDecisionSchema(t), [t]);
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted,
  });
  const { handleSubmit, setValue, watch } = useForm<DecisionValues>({
    resolver: zodResolver(schema) as Resolver<DecisionValues>,
    defaultValues: {
      proposalId: target.proposalId,
      expectedProposalRevision: target.proposalRevision,
      outcome: "Approve",
    },
  });
  const outcome = watch("outcome");
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) =>
      submit("RecordDecision", projectId, {
        proposalId: values.proposalId,
        expectedProposalRevision: values.expectedProposalRevision,
        outcome: { _tag: values.outcome },
      }),
    )();
  };
  return (
    <Card title={t("governance.forms.decisionTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <p>{target.summary}</p>
        <Field
          control="select"
          label={t("governance.forms.decisionField")}
          disabled={
            state.phase === "submitting" || state.phase === "transport-failed"
          }
          value={outcome}
          onChange={(next) => {
            setValue("outcome", next as DecisionValues["outcome"]);
          }}
          options={[
            { value: "Approve", label: t("governance.forms.decisionApprove") },
            { value: "Reject", label: t("governance.forms.decisionReject") },
          ]}
        />
        <FormFeedback state={state} onRetry={() => doSubmit()} />
        <Button
          variant="primary"
          type="submit"
          disabled={state.phase === "submitting"}
        >
          {t("governance.forms.decisionSubmit")}
        </Button>
      </form>
    </Card>
  );
}
