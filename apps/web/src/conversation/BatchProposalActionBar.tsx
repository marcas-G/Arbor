import type { Problem } from "@arbor/api-contracts";
import { useState } from "react";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { Button } from "../components/Button.js";
import { useI18n } from "../i18n/I18nProvider.js";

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
  actor,
  token,
  onUnauthenticated,
  onCompleted,
}: {
  readonly proposals: ReadonlyArray<BatchProposalTarget>;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onCompleted: () => void;
}) {
  const { t } = useI18n();
  const [progress, setProgress] = useState<{
    readonly current: number;
    readonly total: number;
  } | null>(null);
  const [failures, setFailures] = useState<ReadonlyArray<BatchFailureItem>>([]);
  const [lastTotal, setLastTotal] = useState(0);

  const busy = progress !== null;
  if (proposals.length < 2 && !busy && failures.length === 0) {
    return null;
  }

  const runBatch = async (outcome: "Approve" | "Reject"): Promise<void> => {
    if (busy || proposals.length < 2) return;
    const snapshot = [...proposals];
    setFailures([]);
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

  return (
    <div
      data-testid="batch-proposal-action-bar"
      className="flex flex-col gap-2 rounded-lg border border-solid border-attention/35 bg-[color-mix(in_srgb,var(--arbor-attention)_7%,var(--arbor-paper))] px-3.5 py-2.5"
    >
      {proposals.length >= 2 || busy ? (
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
