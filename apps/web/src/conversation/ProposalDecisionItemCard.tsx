import type {
  Problem,
  ToolProposalDetails,
  TranscriptRes,
} from "@arbor/api-contracts";
import { useRef, useState } from "react";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { CommandInlineError } from "../problems/CommandInlineError.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import type { GovernanceTarget } from "../queue/governance-target.js";
import { ProposalFollowUpThread } from "./ProposalFollowUpThread.js";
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

export function ProposalDecisionItemCard({
  item,
  projectId,
  workspaceId,
  proposalDetails,
  transcript,
  actor,
  token,
  onUnauthenticated,
  onSettled,
}: {
  readonly item: PendingProposalDecisionItem;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly proposalDetails?: ToolProposalDetails | undefined;
  readonly transcript?: TranscriptRes | undefined;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onSettled: () => void;
}) {
  const { t } = useI18n();
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string | null>(null);
  const pendingStepRef = useRef<{
    readonly outcome: "Approve" | "Reject";
    readonly commandId: string;
  } | null>(null);

  const runDecision = async (outcome: "Approve" | "Reject"): Promise<void> => {
    if (submitting) return;
    const existing =
      pendingStepRef.current?.outcome === outcome
        ? pendingStepRef.current
        : null;
    const step = existing ?? {
      outcome,
      commandId: newCommandId(),
    };
    pendingStepRef.current = step;
    setSubmitting(true);
    setProblem(null);
    setRejectionCode(null);
    setRejectionReason(null);

    const res = await submitCommand(
      buildEnvelope({
        commandType: "RecordDecision",
        commandId: step.commandId,
        projectId,
        actor,
        payload: {
          proposalId: item.target.proposalId,
          expectedProposalRevision: item.target.proposalRevision,
          outcome: { _tag: outcome },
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
    setFollowUpOpen(false);
    onSettled();
  };

  const resolvedProposalName =
    proposalDetails?.workspaceName?.trim() ||
    extractProposalNameFromSummary(item.summary) ||
    item.target.proposalId;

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
            aria-expanded={followUpOpen}
            className="min-h-7 h-7 px-2.5 py-0 text-caption"
            onClick={() => setFollowUpOpen((prev) => !prev)}
          >
            {t("studio.proposalFollowUpToggle")}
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

      {followUpOpen ? (
        <ProposalFollowUpThread
          projectId={projectId}
          workspaceId={workspaceId}
          proposalId={item.target.proposalId}
          proposalRevision={item.target.proposalRevision}
          proposalName={resolvedProposalName}
          actor={actor}
          token={token}
          transcript={transcript}
          onUnauthenticated={onUnauthenticated}
          defaultOpen
        />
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
              void runDecision(pending.outcome);
            }
          }}
        />
      )}
    </section>
  );
}
