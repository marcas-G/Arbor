/**
 * W-08 — RecordDecision form + conversational follow-up thread.
 * Frozen payload: {proposalId, expectedProposalRevision, outcome:{_tag}};
 * targets come from structured contexts only (gov: entryKey binding) — no
 * manual proposalId entry path in the product surface.
 */
import type {
  ToolProposalDetails,
  TranscriptRes,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { type FormEvent, useContext, useEffect, useState } from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { extractProposalNameFromSummary } from "../../conversation/ProposalDecisionItemCard.js";
import { ProposalFollowUpThread } from "../../conversation/ProposalFollowUpThread.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { deriveModifiedBoundaryAddresses } from "../../queue/proposalBoundary.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

export interface DecisionTarget {
  readonly proposalId: string;
  readonly proposalRevision: number;
  readonly summary: string;
  readonly proposalName?: string | undefined;
  readonly proposalDetails?: ToolProposalDetails | undefined;
}

const parseListInput = (raw: string): ReadonlyArray<string> =>
  raw
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

export function RecordDecisionForm({
  actor,
  projectId,
  workspaceId,
  target,
  token,
  transcript,
  onOpenConversation,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly workspaceId?: string | undefined;
  readonly target: DecisionTarget;
  readonly token?: string | undefined;
  readonly transcript?: TranscriptRes | undefined;
  readonly onOpenConversation?: (() => void) | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const details = target.proposalDetails;
  const [manualEditOpen, setManualEditOpen] = useState(false);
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

  const submitDirectDecision = (outcome: "Approve" | "Reject"): void => {
    if (isLocked) return;
    void submit("RecordDecision", projectId, {
      proposalId: target.proposalId,
      expectedProposalRevision: target.proposalRevision,
      outcome: { _tag: outcome },
    });
  };

  const handleManualModifySubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (isLocked) return;
    const cleanName =
      modName.trim() || details?.workspaceName?.trim() || "child";
    const cleanPurpose =
      modPurpose.trim() || details?.purpose?.trim() || target.summary;
    const includes = parseListInput(modIncludes);
    const excludes = parseListInput(modExcludes);
    const cleanRationale =
      modRationale.trim() || details?.rationale?.trim() || target.summary;
    const cleanInitialPrompt = modInitialPrompt.trim();
    const parentDetail =
      workspaceId !== undefined
        ? queryClient?.getQueryData<WorkspaceDetailRes>([
            "view",
            "workspace-detail",
            { workspaceId },
          ])
        : undefined;
    const addresses = deriveModifiedBoundaryAddresses({
      includes,
      parentDetail,
    });
    void submit("RecordDecision", projectId, {
      proposalId: target.proposalId,
      expectedProposalRevision: target.proposalRevision,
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
            basisResponsibilityRevision:
              parentDetail?.boundary?.basisResponsibilityRevision ?? 0,
            addresses,
          },
          rationale: cleanRationale,
          ...(cleanInitialPrompt.length > 0
            ? { initialPrompt: cleanInitialPrompt }
            : {}),
          ...(details?.formationDepthHint !== undefined
            ? { formationDepthHint: details.formationDepthHint }
            : {}),
          ...(details?.plannedSubdivisions !== undefined &&
          details.plannedSubdivisions.length > 0
            ? { plannedSubdivisions: details.plannedSubdivisions }
            : {}),
        },
      },
    });
  };

  const resolvedProposalName =
    target.proposalName?.trim() ||
    details?.workspaceName?.trim() ||
    extractProposalNameFromSummary(target.summary) ||
    target.summary;

  return (
    <Card title={t("governance.forms.decisionTitle")}>
      <div className={cn("arbor-command-form", "flex flex-col gap-ui-3")}>
        <p className="m-0">{target.summary}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            type="button"
            disabled={isLocked}
            onClick={() => submitDirectDecision("Approve")}
          >
            {t("governance.forms.decisionApproveCreate")}
          </Button>
          <Button
            variant="quiet"
            type="button"
            disabled={isLocked}
            className="border border-solid border-destructive/35 text-danger hover:bg-destructive/10"
            onClick={() => submitDirectDecision("Reject")}
          >
            {t("governance.forms.decisionRejectAction")}
          </Button>
        </div>

        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />

        {workspaceId !== undefined ? (
          <ProposalFollowUpThread
            projectId={projectId}
            workspaceId={workspaceId}
            proposalId={target.proposalId}
            proposalRevision={target.proposalRevision}
            proposalName={resolvedProposalName}
            actor={actor}
            token={token}
            transcript={transcript}
            onOpenConversation={onOpenConversation}
            defaultOpen
          />
        ) : null}

        <details
          open={manualEditOpen}
          data-testid="record-decision-manual-edit"
          onToggle={(event) => {
            setManualEditOpen(event.currentTarget.open);
          }}
          className="rounded-md border border-solid border-border/65 bg-surface-subtle/35 px-3 py-2"
        >
          <summary className="cursor-pointer select-none font-sans text-caption font-medium text-muted-foreground hover:text-foreground">
            {t("governance.forms.decisionManualEditTitle")}
          </summary>
          {manualEditOpen ? (
            <form
              className="mt-3 flex flex-col gap-ui-2"
              onSubmit={handleManualModifySubmit}
              onKeyDown={(event) => {
                if (
                  (event.ctrlKey || event.metaKey) &&
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  !isLocked
                ) {
                  event.preventDefault();
                  handleManualModifySubmit();
                }
              }}
            >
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
              <div className="pt-1">
                <Button variant="secondary" type="submit" disabled={isLocked}>
                  {t("governance.forms.decisionManualEditSubmit")}
                </Button>
              </div>
            </form>
          ) : null}
        </details>
      </div>
    </Card>
  );
}
