/**
 * W-08 — RecordDecision form (RHF + Zod). Frozen payload:
 * {proposalId, expectedProposalRevision, outcome:{_tag}}; targets come from
 * structured contexts only (W-00 proof: gov: entryKey binding) — no manual
 * proposalId entry path in the product surface.
 */
import type { ToolProposalDetails } from "@arbor/api-contracts";
import { type FormEvent, useEffect, useMemo, useState } from "react";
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
  readonly proposalDetails?: ToolProposalDetails | undefined;
}

type DecisionValues = {
  proposalId: string;
  expectedProposalRevision: number;
  outcome: "Approve" | "Reject" | "Modify";
};

const parseListInput = (raw: string): ReadonlyArray<string> =>
  raw
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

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
  const details = target.proposalDetails;
  const [modName, setModName] = useState(details?.workspaceName ?? "");
  const [modPurpose, setModPurpose] = useState(details?.purpose ?? "");
  const [modIncludes, setModIncludes] = useState(
    (details?.includes ?? []).join("\n"),
  );
  const [modExcludes, setModExcludes] = useState(
    (details?.excludes ?? []).join("\n"),
  );
  const [modInitialPrompt, setModInitialPrompt] = useState(
    details?.initialPrompt ?? "",
  );
  const [modRationale, setModRationale] = useState(details?.rationale ?? "");

  useEffect(() => {
    setModName(details?.workspaceName ?? "");
    setModPurpose(details?.purpose ?? "");
    setModIncludes((details?.includes ?? []).join("\n"));
    setModExcludes((details?.excludes ?? []).join("\n"));
    setModInitialPrompt(details?.initialPrompt ?? "");
    setModRationale(details?.rationale ?? "");
  }, [
    details?.workspaceName,
    details?.purpose,
    details?.includes,
    details?.excludes,
    details?.initialPrompt,
    details?.rationale,
  ]);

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
    if (outcome !== "Approve" && outcome !== "Reject" && outcome !== "Modify") {
      setDecisionError(t("governance.validation.decisionRequired"));
      return;
    }
    setDecisionError(null);
    void handleSubmit((values) => {
      if (values.outcome === "Modify") {
        const cleanName =
          modName.trim() || details?.workspaceName?.trim() || "child";
        const cleanPurpose =
          modPurpose.trim() || details?.purpose?.trim() || target.summary;
        const includes = parseListInput(modIncludes);
        const excludes = parseListInput(modExcludes);
        const cleanRationale =
          modRationale.trim() || details?.rationale?.trim() || target.summary;
        const cleanInitialPrompt = modInitialPrompt.trim();
        return submit("RecordDecision", projectId, {
          proposalId: values.proposalId,
          expectedProposalRevision: values.expectedProposalRevision,
          outcome: {
            _tag: "Modify",
            proposal: {
              name: cleanName,
              responsibilityDraft: {
                purpose: cleanPurpose,
                ownedResponsibilities:
                  details?.ownedResponsibilities !== undefined &&
                  details.ownedResponsibilities.length > 0
                    ? details.ownedResponsibilities
                    : [cleanPurpose],
                obligations: [],
                includes,
                excludes,
                interfaces: [],
              },
              resourceBoundaryDraft: {
                basisResponsibilityRevision: 0,
                addresses: [
                  {
                    _tag: "FileTree",
                    path: includes[0] ?? ".",
                  },
                ],
              },
              rationale: cleanRationale,
              ...(cleanInitialPrompt.length > 0
                ? { initialPrompt: cleanInitialPrompt }
                : {}),
            },
          },
        });
      }
      return submit("RecordDecision", projectId, {
        proposalId: values.proposalId,
        expectedProposalRevision: values.expectedProposalRevision,
        outcome: { _tag: values.outcome },
      });
    })();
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
            { value: "Modify", label: t("views.queuePage.decisionModify") },
            { value: "Reject", label: t("governance.forms.decisionReject") },
          ]}
        />
        {outcome === "Modify" ? (
          <div className="flex flex-col gap-ui-2 rounded-md border border-solid border-border/65 bg-surface-subtle/40 p-3">
            <Field
              control="input"
              label={t("views.queuePage.proposalNameLabel")}
              disabled={isLocked}
              value={modName}
              onChange={setModName}
            />
            <Field
              control="textarea"
              label={t("views.queuePage.proposalPurposeLabel")}
              disabled={isLocked}
              value={modPurpose}
              onChange={setModPurpose}
            />
            <Field
              control="textarea"
              label={t("views.queuePage.proposalIncludesLabel")}
              placeholder={t("views.queuePage.proposalListPlaceholder")}
              disabled={isLocked}
              value={modIncludes}
              onChange={setModIncludes}
            />
            <Field
              control="textarea"
              label={t("views.queuePage.proposalExcludesLabel")}
              placeholder={t("views.queuePage.proposalListPlaceholder")}
              disabled={isLocked}
              value={modExcludes}
              onChange={setModExcludes}
            />
            <Field
              control="textarea"
              label={t("views.queuePage.proposalInitialPromptLabel")}
              disabled={isLocked}
              value={modInitialPrompt}
              onChange={setModInitialPrompt}
            />
            <Field
              control="textarea"
              label={t("views.queuePage.proposalRationaleLabel")}
              disabled={isLocked}
              value={modRationale}
              onChange={setModRationale}
            />
          </div>
        ) : null}
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        <Button variant="primary" type="submit" disabled={isLocked}>
          {t("governance.forms.decisionSubmit")}
        </Button>
      </form>
    </Card>
  );
}
