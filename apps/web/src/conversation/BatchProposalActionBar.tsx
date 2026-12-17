import type { Problem } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { type FormEvent, useContext, useRef, useState } from "react";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { uuidv7 } from "../commands/uuid7.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { CommandInlineError } from "../problems/CommandInlineError.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { formatBatchProposalFollowUpMessage } from "./ProposalFollowUpThread.js";

export interface BatchProposalTarget {
  readonly id: string;
  readonly proposalId: string;
  readonly proposalRevision: number;
  readonly label?: string | undefined;
}

interface BatchFailureItem {
  readonly id: string;
  readonly label: string;
  readonly reason: string;
}

export function BatchProposalActionBar({
  proposals,
  projectId,
  workspaceId,
  actor,
  token,
  onUnauthenticated,
  onCompleted,
}: {
  readonly proposals: ReadonlyArray<BatchProposalTarget>;
  readonly projectId: string;
  readonly workspaceId?: string | undefined;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onCompleted: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const [progress, setProgress] = useState<{
    readonly current: number;
    readonly total: number;
  } | null>(null);
  const [failures, setFailures] = useState<ReadonlyArray<BatchFailureItem>>([]);
  const [lastTotal, setLastTotal] = useState(0);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseText, setReviseText] = useState("");
  const [sendingRevise, setSendingRevise] = useState(false);
  const [reviseSent, setReviseSent] = useState(false);
  const [reviseProblem, setReviseProblem] = useState<Problem | null>(null);
  const [reviseRejection, setReviseRejection] = useState<string | null>(null);
  const [reviseRejectionReason, setReviseRejectionReason] = useState<
    string | null
  >(null);

  const pendingReviseRef = useRef<{
    readonly commandId: string;
    readonly messageId: string;
    readonly rawText: string;
    readonly bodyRef: string;
  } | null>(null);

  const busy = progress !== null || sendingRevise;
  if (proposals.length < 2 && !busy && failures.length === 0 && !reviseSent) {
    return null;
  }

  const runBatch = async (outcome: "Approve" | "Reject"): Promise<void> => {
    if (busy || proposals.length < 2) return;
    const snapshot = [...proposals];
    setFailures([]);
    setReviseSent(false);
    setLastTotal(snapshot.length);
    const collectedFailures: BatchFailureItem[] = [];

    for (let idx = 0; idx < snapshot.length; idx += 1) {
      const item = snapshot[idx];
      if (item === undefined) continue;
      setProgress({ current: idx + 1, total: snapshot.length });
      const label = item.label?.trim() || item.proposalId;
      try {
        const res = await submitCommand(
          buildEnvelope({
            commandType: "RecordDecision",
            commandId: newCommandId(),
            projectId,
            actor,
            payload: {
              proposalId: item.proposalId,
              expectedProposalRevision: item.proposalRevision,
              outcome: { _tag: outcome },
            },
          }),
          token,
        );
        if (!res.ok) {
          if (res.problem.category === "unauthenticated") {
            onUnauthenticated?.(res.problem);
            collectedFailures.push({
              id: item.id,
              label,
              reason: res.problem.message,
            });
            break;
          }
          collectedFailures.push({
            id: item.id,
            label,
            reason: res.problem.message,
          });
        } else if (res.body.resolution !== "Committed") {
          collectedFailures.push({
            id: item.id,
            label,
            reason:
              res.body.rejectionReason ??
              res.body.rejection ??
              "TerminalRejected",
          });
        }
      } catch (error) {
        collectedFailures.push({
          id: item.id,
          label,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    setProgress(null);
    setFailures(collectedFailures);
    onCompleted();
  };

  const sendBatchRevise = async (textOverride?: string): Promise<void> => {
    if (busy || workspaceId === undefined || proposals.length === 0) return;
    const rawText = (textOverride ?? reviseText).trim();
    if (rawText.length === 0) return;

    const existing =
      pendingReviseRef.current?.rawText === rawText
        ? pendingReviseRef.current
        : null;
    const step = existing ?? {
      commandId: newCommandId(),
      messageId: `msg_${uuidv7()}`,
      rawText,
      bodyRef: formatBatchProposalFollowUpMessage({
        proposals: proposals.map((p) => ({
          proposalId: p.proposalId,
          label: p.label?.trim() || p.proposalId,
        })),
        message: rawText,
      }),
    };
    pendingReviseRef.current = step;
    setSendingRevise(true);
    setReviseProblem(null);
    setReviseRejection(null);
    setReviseRejectionReason(null);
    setReviseSent(false);

    const res = await submitCommand(
      buildEnvelope({
        commandType: "SubmitHumanMessage",
        commandId: step.commandId,
        projectId,
        actor,
        payload: {
          messageId: step.messageId,
          targetWorkspaceId: workspaceId,
          bodyRef: step.bodyRef,
        },
      }),
      token,
      onUnauthenticated,
    );
    setSendingRevise(false);

    if (!res.ok) {
      if (res.problem.category === "unauthenticated") {
        pendingReviseRef.current = null;
        return;
      }
      if (res.problem.retryDisposition !== "retryable") {
        pendingReviseRef.current = null;
      }
      setReviseProblem(res.problem);
      return;
    }

    if (res.body.resolution !== "Committed") {
      pendingReviseRef.current = null;
      setReviseRejection(res.body.rejection ?? "TerminalRejected");
      setReviseRejectionReason(res.body.rejectionReason ?? null);
      return;
    }

    pendingReviseRef.current = null;
    setReviseText("");
    setReviseOpen(false);
    setReviseSent(true);
    if (queryClient !== undefined) {
      void queryClient.invalidateQueries({ queryKey: ["view", "transcript"] });
      void queryClient.invalidateQueries({ queryKey: ["view", "inbox-view"] });
    }
    onCompleted();
  };

  const handleReviseSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void sendBatchRevise();
  };

  return (
    <div
      data-testid="batch-proposal-action-bar"
      className="flex flex-col gap-2 rounded-lg border border-solid border-attention/35 bg-[color-mix(in_srgb,var(--arbor-attention)_7%,var(--arbor-paper))] px-3.5 py-2.5"
    >
      {proposals.length >= 2 || progress !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className="font-sans text-caption font-medium text-foreground tabular-nums"
            role="status"
          >
            {progress !== null
              ? t("studio.batchProposalProgress", {
                  current: progress.current,
                  total: progress.total,
                })
              : t("studio.batchProposalPendingCount", {
                  count: proposals.length,
                })}
          </span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              className="min-h-7 h-7 px-3 py-0 text-caption"
              onClick={() => {
                void runBatch("Approve");
              }}
            >
              {t("studio.batchProposalApproveAll")}
            </Button>
            {workspaceId !== undefined ? (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                aria-expanded={reviseOpen}
                className="min-h-7 h-7 px-2.5 py-0 text-caption"
                onClick={() => {
                  setReviseOpen((prev) => !prev);
                  setReviseSent(false);
                }}
              >
                {t("studio.batchProposalReviseAll")}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="quiet"
              disabled={busy}
              className="min-h-7 h-7 border border-solid border-destructive/35 px-2.5 py-0 text-caption text-danger hover:bg-destructive/10"
              onClick={() => {
                void runBatch("Reject");
              }}
            >
              {t("studio.batchProposalRejectAll")}
            </Button>
          </div>
        </div>
      ) : null}

      {reviseOpen && workspaceId !== undefined ? (
        <form
          data-testid="batch-proposal-revise-form"
          className="flex flex-col gap-2 rounded-md border border-solid border-border/75 bg-card p-2.5"
          onSubmit={handleReviseSubmit}
        >
          <Field
            control="textarea"
            rows={2}
            hideLabel
            label={t("studio.batchProposalReviseLabel")}
            placeholder={t("studio.batchProposalRevisePlaceholder")}
            disabled={busy}
            value={reviseText}
            onChange={setReviseText}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !busy) {
                event.preventDefault();
                setReviseOpen(false);
                return;
              }
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === "Enter" &&
                !event.nativeEvent.isComposing &&
                !busy &&
                reviseText.trim().length > 0
              ) {
                event.preventDefault();
                void sendBatchRevise();
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="quiet"
              disabled={busy}
              className="min-h-7 h-7 px-2.5 py-0 text-caption"
              onClick={() => setReviseOpen(false)}
            >
              {t("governance.common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={busy || reviseText.trim().length === 0}
              className="min-h-7 h-7 px-3 py-0 text-caption"
            >
              {sendingRevise
                ? t("studio.proposalFollowUpSending")
                : t("studio.batchProposalReviseSend")}
            </Button>
          </div>
          {reviseRejection === null ? null : (
            <CommandInlineError
              rejection={reviseRejection}
              rejectionReason={reviseRejectionReason}
            />
          )}
          {reviseProblem === null ? null : (
            <ProblemCard
              problem={reviseProblem}
              onRetry={() => {
                const pending = pendingReviseRef.current;
                if (pending !== null) {
                  void sendBatchRevise(pending.rawText);
                }
              }}
            />
          )}
        </form>
      ) : null}

      {reviseSent ? (
        <p
          role="status"
          data-testid="batch-proposal-revise-sent"
          className="m-0 text-caption text-muted-foreground"
        >
          {t("studio.batchProposalReviseSent")}
        </p>
      ) : null}

      {failures.length > 0 ? (
        <div
          role="alert"
          data-testid="batch-proposal-failures"
          className="flex flex-col gap-1 rounded-md border border-solid border-destructive/30 bg-card/90 px-2.5 py-2 text-caption text-destructive"
        >
          <span className="font-medium">
            {t("studio.batchProposalPartialFailure", {
              failed: failures.length,
              total: lastTotal,
            })}
          </span>
          <ul className="m-0 list-disc space-y-0.5 pl-4 text-muted-foreground">
            {failures.map((failure) => (
              <li key={failure.id}>
                <span className="font-medium text-foreground">
                  {failure.label}
                </span>
                {": "}
                <span>{failure.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
