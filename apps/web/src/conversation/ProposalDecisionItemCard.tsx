import type {
  ChildWorkspaceProposalPayload,
  Problem,
  ToolProposalDetails,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useRef, useState } from "react";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { CommandInlineError } from "../problems/CommandInlineError.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import type { GovernanceTarget } from "../queue/governance-target.js";
import { deriveModifiedBoundaryAddresses } from "../queue/proposalBoundary.js";
import { ProposalDetailsBody } from "./ToolCallDetailView.js";

export interface PendingProposalDecisionItem {
  readonly kind: "decision";
  readonly entryKey: string;
  readonly summary: string;
  readonly target: GovernanceTarget;
}

export function extractProposalNameFromSummary(summary: string): string | null {
  const match =
    /^formation proposal "(.+)" revision \d+ awaiting human decision$/.exec(
      summary,
    );
  return match?.[1] ?? null;
}

function formatProposalSummary(
  summary: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const name = extractProposalNameFromSummary(summary);
  return name === null
    ? summary
    : t("views.queuePage.decisionSummaryFormat", { name });
}

function buildModifiedProposalPayload(input: {
  readonly summary: string;
  readonly details: ToolProposalDetails | undefined;
  readonly feedback: string;
  readonly parentDetail: WorkspaceDetailRes | undefined;
}): ChildWorkspaceProposalPayload {
  const trimmedFeedback = input.feedback.trim();
  const fallbackName =
    input.details?.workspaceName ??
    extractProposalNameFromSummary(input.summary) ??
    "child-workspace";
  const basePurpose =
    input.details?.purpose ??
    extractProposalNameFromSummary(input.summary) ??
    fallbackName;
  const baseRationale = input.details?.rationale?.trim() ?? "";
  const rationale =
    baseRationale.length > 0
      ? `${baseRationale}\n\n[Human revision]: ${trimmedFeedback}`
      : trimmedFeedback;
  const basePrompt = input.details?.initialPrompt?.trim() ?? "";
  const initialPrompt =
    basePrompt.length > 0
      ? `${basePrompt}\n\n[Human revision]: ${trimmedFeedback}`
      : trimmedFeedback;

  const addresses = deriveModifiedBoundaryAddresses({
    includes: input.details?.includes,
    parentDetail: input.parentDetail,
  });

  return {
    name: fallbackName,
    responsibilityDraft: {
      purpose: basePurpose,
      ownedResponsibilities: input.details?.ownedResponsibilities ?? [
        basePurpose,
      ],
      obligations: [],
      includes: input.details?.includes ?? [],
      excludes: input.details?.excludes ?? [],
      interfaces: [],
    },
    resourceBoundaryDraft: {
      basisResponsibilityRevision:
        input.parentDetail?.boundary?.basisResponsibilityRevision ?? 0,
      addresses,
    },
    rationale,
    ...(initialPrompt.length > 0 ? { initialPrompt } : {}),
    ...(input.details?.formationDepthHint !== undefined
      ? { formationDepthHint: input.details.formationDepthHint }
      : {}),
    ...(input.details?.plannedSubdivisions !== undefined &&
    input.details.plannedSubdivisions.length > 0
      ? { plannedSubdivisions: input.details.plannedSubdivisions }
      : {}),
  };
}

export function ProposalDecisionItemCard({
  item,
  projectId,
  workspaceId,
  proposalDetails,
  actor,
  token,
  onUnauthenticated,
  onSettled,
}: {
  readonly item: PendingProposalDecisionItem;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly proposalDetails?: ToolProposalDetails | undefined;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onSettled: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const [modifyOpen, setModifyOpen] = useState(false);
  const [modifyFeedback, setModifyFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string | null>(null);
  const pendingStepRef = useRef<{
    readonly outcome: "Approve" | "Reject" | "Modify";
    readonly commandId: string;
    readonly feedback: string;
  } | null>(null);

  const runDecision = async (
    outcome: "Approve" | "Reject" | "Modify",
    feedbackOverride?: string,
  ): Promise<void> => {
    if (submitting) return;
    const effectiveFeedback = (feedbackOverride ?? modifyFeedback).trim();
    if (outcome === "Modify" && effectiveFeedback.length === 0) return;

    const existing =
      pendingStepRef.current?.outcome === outcome &&
      pendingStepRef.current.feedback === effectiveFeedback
        ? pendingStepRef.current
        : null;
    const step = existing ?? {
      outcome,
      commandId: newCommandId(),
      feedback: effectiveFeedback,
    };
    pendingStepRef.current = step;
    setSubmitting(true);
    setProblem(null);
    setRejectionCode(null);
    setRejectionReason(null);

    const parentDetail = queryClient?.getQueryData<WorkspaceDetailRes>([
      "view",
      "workspace-detail",
      { workspaceId },
    ]);

    const decisionOutcome =
      outcome === "Modify"
        ? {
            _tag: "Modify" as const,
            proposal: buildModifiedProposalPayload({
              summary: item.summary,
              details: proposalDetails,
              feedback: step.feedback,
              parentDetail,
            }),
          }
        : { _tag: outcome };

    const res = await submitCommand(
      buildEnvelope({
        commandType: "RecordDecision",
        commandId: step.commandId,
        projectId,
        actor,
        payload: {
          proposalId: item.target.proposalId,
          expectedProposalRevision: item.target.proposalRevision,
          outcome: decisionOutcome,
        },
      }),
      token,
    );
    setSubmitting(false);
    if (!res.ok) {
      if (res.problem.category === "unauthenticated") {
        pendingStepRef.current = null;
        onUnauthenticated?.(res.problem);
        return;
      }
      if (res.problem.retryDisposition !== "retryable") {
        pendingStepRef.current = null;
      }
      setProblem(res.problem);
      return;
    }
    if (res.body.resolution !== "Committed") {
      pendingStepRef.current = null;
      setRejectionCode(res.body.rejection ?? "TerminalRejected");
      setRejectionReason(res.body.rejectionReason ?? null);
      return;
    }
    pendingStepRef.current = null;
    setModifyOpen(false);
    setModifyFeedback("");
    onSettled();
  };

  return (
    <section
      className="my-2 flex flex-col gap-2.5 rounded-lg border border-solid border-attention/40 bg-card px-3.5 py-3 shadow-card"
      data-testid="inline-proposal-decision-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge tone="attention">{t("studio.inlineProposalBadge")}</Badge>
          <span className="font-sans text-small font-medium text-foreground">
            {formatProposalSummary(item.summary, t)}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="primary"
            disabled={submitting}
            className="min-h-7 h-7 px-3 py-0 text-caption"
            onClick={() => {
              void runDecision("Approve");
            }}
          >
            {t("studio.inlineProposalApprove")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={submitting}
            aria-expanded={modifyOpen}
            className="min-h-7 h-7 px-2.5 py-0 text-caption"
            onClick={() => setModifyOpen((prev) => !prev)}
          >
            {t("studio.inlineProposalModify")}
          </Button>
          <Button
            type="button"
            variant="quiet"
            disabled={submitting}
            className="min-h-7 h-7 px-2.5 py-0 text-caption text-danger"
            onClick={() => {
              void runDecision("Reject");
            }}
          >
            {t("studio.inlineProposalReject")}
          </Button>
        </div>
      </div>

      {proposalDetails !== undefined ? (
        <ProposalDetailsBody details={proposalDetails} />
      ) : null}

      {modifyOpen ? (
        <form
          className="flex flex-col gap-2 rounded-md border border-solid border-border/70 bg-surface-subtle/60 p-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void runDecision("Modify");
          }}
        >
          <Field
            control="textarea"
            label={t("studio.inlineProposalModifyLabel")}
            placeholder={t("studio.inlineProposalModifyPlaceholder")}
            disabled={submitting}
            value={modifyFeedback}
            onChange={setModifyFeedback}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-caption text-muted-foreground">
              {t("studio.inlineProposalModifyHint")}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="quiet"
                disabled={submitting}
                className="min-h-7 h-7 px-2.5 py-0 text-caption"
                onClick={() => setModifyOpen(false)}
              >
                {t("studio.composerCancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={submitting || modifyFeedback.trim().length === 0}
                className="min-h-7 h-7 px-3 py-0 text-caption"
              >
                {t("studio.inlineProposalModifySubmit")}
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      {rejectionCode === null ? null : (
        <CommandInlineError
          rejection={rejectionCode}
          rejectionReason={rejectionReason}
        />
      )}
      {problem === null ? null : (
        <ProblemCard
          problem={problem}
          onRetry={() => {
            const pending = pendingStepRef.current;
            if (pending !== null) {
              void runDecision(pending.outcome, pending.feedback);
            }
          }}
        />
      )}
    </section>
  );
}
