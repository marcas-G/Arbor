import type {
  AttentionRow,
  CurrentWorkSummary,
  VerificationRes,
  WorkDetailRes,
} from "@arbor/api-contracts";
import { useRef } from "react";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { uuidv7 } from "../commands/uuid7.js";
import { AbandonVerificationButton } from "../components/AttentionQuickButtons.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import type { Tone } from "../tokens.js";
import { EnumBadge, TimeText } from "./shared.js";

export interface WorkRetryVerificationContext {
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}

type ProgressState = {
  readonly label: string;
  readonly explanation: string;
  readonly next: string;
  readonly tone: Tone;
  readonly known: boolean;
  readonly raw?: string | undefined;
};

function mapServerProjectedStage(stage: string, t: TranslateFn): ProgressState {
  switch (stage) {
    case "Completed":
      return {
        label: t("views.workProgress.completed.label"),
        explanation: t("views.workProgress.completed.explanation"),
        next: t("views.workProgress.completed.next"),
        tone: "leaf",
        known: true,
        raw: stage,
      };
    case "Cancelled":
      return {
        label: t("views.workProgress.cancelled.label"),
        explanation: t("views.workProgress.cancelled.explanation"),
        next: t("views.workProgress.cancelled.next"),
        tone: "danger",
        known: true,
        raw: stage,
      };
    case "AcceptedPendingCompletion":
      return {
        label: t("views.workProgress.acceptedPending.label"),
        explanation: t("views.workProgress.acceptedPending.explanation"),
        next: t("views.workProgress.acceptedPending.next"),
        tone: "attention",
        known: true,
        raw: stage,
      };
    case "AwaitingAcceptance":
      return {
        label: t("views.workProgress.waitAcceptance.label"),
        explanation: t("views.workProgress.waitAcceptance.explanation"),
        next: t("views.workProgress.waitAcceptance.next"),
        tone: "leaf",
        known: true,
        raw: stage,
      };
    case "VerificationFailed":
      return {
        label: t("views.workProgress.verifyFailed.label"),
        explanation: t("views.workProgress.verifyFailed.explanation"),
        next: t("views.workProgress.verifyFailed.next"),
        tone: "danger",
        known: true,
        raw: stage,
      };
    case "BlockedByProvider":
    case "ProviderBlocked":
    case "TerminalProviderFailure":
      return {
        label: t(
          "governance.permissionsSelfHeal.workProgress.providerBlocked.label",
        ),
        explanation: t(
          "governance.permissionsSelfHeal.workProgress.providerBlocked.explanation",
        ),
        next: t(
          "governance.permissionsSelfHeal.workProgress.providerBlocked.next",
        ),
        tone: "danger",
        known: true,
        raw: stage,
      };
    case "BlockedByEpisode":
    case "EpisodeBlocked":
    case "Blocked":
      return {
        label: t(
          "governance.permissionsSelfHeal.workProgress.episodeBlocked.label",
        ),
        explanation: t(
          "governance.permissionsSelfHeal.workProgress.episodeBlocked.explanation",
        ),
        next: t(
          "governance.permissionsSelfHeal.workProgress.episodeBlocked.next",
        ),
        tone: "danger",
        known: true,
        raw: stage,
      };
    case "BlockedOutcomeUnknown":
    case "OutcomeUnknown":
      return {
        label: t(
          "governance.permissionsSelfHeal.workProgress.outcomeUnknown.label",
        ),
        explanation: t(
          "governance.permissionsSelfHeal.workProgress.outcomeUnknown.explanation",
        ),
        next: t(
          "governance.permissionsSelfHeal.workProgress.outcomeUnknown.next",
        ),
        tone: "danger",
        known: true,
        raw: stage,
      };
    case "SealedReadOnly":
    case "ReadOnlySealed":
      return {
        label: t(
          "governance.permissionsSelfHeal.workProgress.sealedReadOnly.label",
        ),
        explanation: t(
          "governance.permissionsSelfHeal.workProgress.sealedReadOnly.explanation",
        ),
        next: t(
          "governance.permissionsSelfHeal.workProgress.sealedReadOnly.next",
        ),
        tone: "muted",
        known: true,
        raw: stage,
      };
    case "Executing":
      return {
        label: t("views.workProgress.executing.label"),
        explanation: t("views.workProgress.executing.explanation"),
        next: t("views.workProgress.executing.next"),
        tone: "attention",
        known: true,
        raw: stage,
      };
    case "WaitingRunnable":
      return {
        label: t("views.workProgress.waitingRunnable.label"),
        explanation: t("views.workProgress.waitingRunnable.explanation"),
        next: t("views.workProgress.waitingRunnable.next"),
        tone: "attention",
        known: true,
        raw: stage,
      };
    case "PendingSchedule":
      return {
        label: t("views.workProgress.pendingSchedule.label"),
        explanation: t("views.workProgress.pendingSchedule.explanation"),
        next: t("views.workProgress.pendingSchedule.next"),
        tone: "muted",
        known: true,
        raw: stage,
      };
    default:
      return {
        label: t("views.unknownStatus"),
        explanation: t("views.currentWork.autoUpdateHint"),
        next: t("views.workProgress.waitingRunnable.next"),
        tone: "muted",
        known: false,
        raw: stage,
      };
  }
}

function isWorkSealedReadOnly(work: WorkDetailRes): boolean {
  const sealed: unknown = Reflect.get(work, "sealed");
  const disposition: unknown = Reflect.get(work, "disposition");
  return (
    work.sealedReadOnly === true ||
    sealed === true ||
    disposition === "ReadOnlySealed" ||
    disposition === "UnboundLegacy" ||
    work.terminalProviderFailure?.kind === "TerminalProviderFailureIntegrity"
  );
}

function progressState(
  work: WorkDetailRes,
  current: CurrentWorkSummary | undefined,
  verification: VerificationRes | undefined,
  t: TranslateFn,
  verifierOrphan?: AttentionRow | undefined,
): ProgressState {
  const isOrphanedVerification =
    verifierOrphan !== undefined &&
    work.lifecycle === "Open" &&
    work.acceptedResult === undefined &&
    verification?.verdict !== "Pass";

  const rawStage: unknown = Reflect.get(work, "stage");
  const rawCurrentStage: unknown = Reflect.get(work, "currentStage");
  const serverStage =
    typeof rawStage === "string"
      ? rawStage
      : typeof rawCurrentStage === "string"
        ? rawCurrentStage
        : undefined;
  if (serverStage !== undefined) {
    if (
      isOrphanedVerification &&
      (serverStage === "WaitingRunnable" || serverStage === "PendingSchedule")
    ) {
      return {
        label: t("views.workProgress.verifyOrphaned.label"),
        explanation: t("views.workProgress.verifyOrphaned.explanation"),
        next: t("views.workProgress.verifyOrphaned.next"),
        tone: "danger",
        known: true,
        raw: "VerifierOrphan",
      };
    }
    return mapServerProjectedStage(serverStage, t);
  }

  if (work.lifecycle === "Completed")
    return {
      label: t("views.workProgress.completed.label"),
      explanation: t("views.workProgress.completed.explanation"),
      next: t("views.workProgress.completed.next"),
      tone: "leaf",
      known: true,
    };
  if (work.lifecycle === "Cancelled")
    return {
      label: t("views.workProgress.cancelled.label"),
      explanation: t("views.workProgress.cancelled.explanation"),
      next: t("views.workProgress.cancelled.next"),
      tone: "danger",
      known: true,
    };
  if (isWorkSealedReadOnly(work))
    return {
      label: t(
        "governance.permissionsSelfHeal.workProgress.sealedReadOnly.label",
      ),
      explanation: t(
        "governance.permissionsSelfHeal.workProgress.sealedReadOnly.explanation",
      ),
      next: t(
        "governance.permissionsSelfHeal.workProgress.sealedReadOnly.next",
      ),
      tone: "muted",
      known: true,
    };
  if (work.acceptedResult !== undefined)
    return {
      label: t("views.workProgress.acceptedPending.label"),
      explanation: t("views.workProgress.acceptedPending.explanation"),
      next: t("views.workProgress.acceptedPending.next"),
      tone: "attention",
      known: true,
    };
  if (verification?.verdict === "Pass")
    return {
      label: t("views.workProgress.waitAcceptance.label"),
      explanation: t("views.workProgress.waitAcceptance.explanation"),
      next: t("views.workProgress.waitAcceptance.next"),
      tone: "leaf",
      known: true,
    };
  if (work.terminalProviderFailure !== undefined)
    return {
      label: t(
        "governance.permissionsSelfHeal.workProgress.providerBlocked.label",
      ),
      explanation: t(
        "governance.permissionsSelfHeal.workProgress.providerBlocked.explanation",
      ),
      next: t(
        "governance.permissionsSelfHeal.workProgress.providerBlocked.next",
      ),
      tone: "danger",
      known: true,
    };
  if (work.blockedEpisode !== undefined)
    return {
      label: t(
        "governance.permissionsSelfHeal.workProgress.episodeBlocked.label",
      ),
      explanation: t(
        "governance.permissionsSelfHeal.workProgress.episodeBlocked.explanation",
      ),
      next: t(
        "governance.permissionsSelfHeal.workProgress.episodeBlocked.next",
      ),
      tone: "danger",
      known: true,
    };
  if (verification?.verdict === "Fail")
    return {
      label: t("views.workProgress.verifyFailed.label"),
      explanation: t("views.workProgress.verifyFailed.explanation"),
      next: t("views.workProgress.verifyFailed.next"),
      tone: "danger",
      known: true,
    };
  if (isOrphanedVerification)
    return {
      label: t("views.workProgress.verifyOrphaned.label"),
      explanation: t("views.workProgress.verifyOrphaned.explanation"),
      next: t("views.workProgress.verifyOrphaned.next"),
      tone: "danger",
      known: true,
      raw: "VerifierOrphan",
    };
  if (current?.activeExecution !== undefined)
    return {
      label: t("views.workProgress.executing.label"),
      explanation: t("views.workProgress.executing.explanation"),
      next: t("views.workProgress.executing.next"),
      tone: "attention",
      known: true,
    };
  if (current?.workId === work.workId)
    return {
      label: t("views.workProgress.waitingRunnable.label"),
      explanation: t("views.workProgress.waitingRunnable.explanation"),
      next: t("views.workProgress.waitingRunnable.next"),
      tone: "attention",
      known: true,
    };
  return {
    label: t("views.workProgress.pendingSchedule.label"),
    explanation: t("views.workProgress.pendingSchedule.explanation"),
    next: t("views.workProgress.pendingSchedule.next"),
    tone: "muted",
    known: true,
  };
}

function OneClickRetryVerification({
  workId,
  verificationId,
  expectedWorkRevision,
  context,
}: {
  readonly workId: string;
  readonly verificationId: string;
  readonly expectedWorkRevision: number;
  readonly context: WorkRetryVerificationContext;
}) {
  const { t } = useI18n();
  const successorVerificationId = useRef<string | null>(null);
  const verifierExecutionId = useRef<string | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor: context.actor,
      token: context.token,
      onSubmitted: (receipt) => {
        successorVerificationId.current = null;
        verifierExecutionId.current = null;
        context.onSubmitted(receipt);
      },
      onAbandonRefetch: context.onAbandonRefetch,
      onReleasePending: () => {
        successorVerificationId.current = null;
        verifierExecutionId.current = null;
      },
    });

  const handleRetry = (): void => {
    const nextVerificationId =
      successorVerificationId.current ?? `ver_${uuidv7()}`;
    const nextExecutionId = verifierExecutionId.current ?? `exe_${uuidv7()}`;
    successorVerificationId.current = nextVerificationId;
    verifierExecutionId.current = nextExecutionId;
    void submit("RetryVerification", context.projectId, {
      workId,
      verificationId,
      expectedWorkRevision,
      summaryContent: t("views.work.retryVerificationDefaultSummary"),
      successorVerificationId: nextVerificationId,
      verifierExecutionId: nextExecutionId,
    });
  };

  return (
    <div className="flex flex-col gap-ui-2 pt-ui-1">
      <div className="flex flex-wrap items-center gap-ui-2">
        <Button
          type="button"
          variant="primary"
          disabled={isLocked}
          onClick={handleRetry}
        >
          {t("views.work.retryVerification")}
        </Button>
      </div>
      <FormFeedback
        state={state}
        onRetry={() => void retryPending()}
        onAbandon={() => abandonAndUnlock(context.onAbandonRefetch)}
      />
    </div>
  );
}

export function WorkProgressView({
  work,
  current,
  verification,
  verifierOrphan,
  retryVerification,
}: {
  readonly work: WorkDetailRes;
  readonly current: CurrentWorkSummary | undefined;
  readonly verification: VerificationRes | undefined;
  readonly verifierOrphan?: AttentionRow | undefined;
  readonly retryVerification?: WorkRetryVerificationContext | undefined;
}) {
  const { t } = useI18n();
  const state = progressState(work, current, verification, t, verifierOrphan);
  const execution = current?.activeExecution;
  const canRetryVerification =
    work.lifecycle === "Open" &&
    verifierOrphan !== undefined &&
    verifierOrphan.availableActions?.includes("RetryVerification") === true &&
    verifierOrphan.workId !== undefined &&
    verifierOrphan.verificationId !== undefined &&
    verifierOrphan.targetWorkRevision !== undefined &&
    retryVerification !== undefined;
  const isSupersededOrphan =
    verifierOrphan !== undefined &&
    verifierOrphan.targetWorkRevision !== undefined &&
    work.revision !== undefined &&
    verifierOrphan.targetWorkRevision !== work.revision;

  return (
    <Card title={t("views.workProgress.cardTitle")}>
      <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
        <div className={cn("arbor-badge-row", "flex flex-wrap gap-ui-2")}>
          <EnumBadge
            label={state.label}
            raw={state.raw}
            known={state.known}
            tone={state.tone}
          />
          {execution === undefined ? null : (
            <span>{t("views.workProgress.runningBadge")}</span>
          )}
        </div>
        <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
          <span
            className={cn(
              "arbor-kv-label",
              "text-muted-foreground font-sans text-caption",
            )}
          >
            {t("views.workProgress.explanationLabel")}
          </span>
          <span>{state.explanation}</span>
        </div>
        <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
          <span
            className={cn(
              "arbor-kv-label",
              "text-muted-foreground font-sans text-caption",
            )}
          >
            {t("views.workProgress.nextLabel")}
          </span>
          <span>{state.next}</span>
        </div>
        {verifierOrphan === undefined ? null : (
          <div className="flex flex-col gap-ui-2 rounded-sm border border-solid border-border border-l-2 border-l-destructive bg-surface-subtle p-ui-3">
            <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
              <span
                className={cn(
                  "arbor-kv-label",
                  "text-muted-foreground font-sans text-caption",
                )}
              >
                {t("views.workProgress.verifyOrphaned.summaryLabel")}
              </span>
              <span>{verifierOrphan.summaryRef}</span>
            </div>
            {isSupersededOrphan &&
            verifierOrphan.targetWorkRevision !== undefined &&
            work.revision !== undefined ? (
              <p className="m-0 text-caption text-muted-foreground">
                {t("views.workProgress.verifyOrphaned.supersededNote", {
                  verificationRevision: verifierOrphan.targetWorkRevision,
                  workRevision: work.revision,
                })}
              </p>
            ) : null}
            {canRetryVerification &&
            verifierOrphan.workId !== undefined &&
            verifierOrphan.verificationId !== undefined &&
            verifierOrphan.targetWorkRevision !== undefined ? (
              <OneClickRetryVerification
                workId={verifierOrphan.workId}
                verificationId={verifierOrphan.verificationId}
                expectedWorkRevision={verifierOrphan.targetWorkRevision}
                context={retryVerification}
              />
            ) : null}
            {retryVerification !== undefined &&
            verifierOrphan.verificationId !== undefined ? (
              <AbandonVerificationButton
                projectId={retryVerification.projectId}
                verificationId={verifierOrphan.verificationId}
                token={retryVerification.token}
                onAbandoned={retryVerification.onAbandonRefetch}
              />
            ) : null}
          </div>
        )}
        {execution === undefined ? null : (
          <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
            <span
              className={cn(
                "arbor-kv-label",
                "text-muted-foreground font-sans text-caption",
              )}
            >
              {t("views.workProgress.currentRunLabel")}
            </span>
            <span className="flex flex-wrap items-center gap-2">
              <span>
                {t("views.workProgress.startedAtPrefix")}{" "}
                <TimeText at={execution.admittedAt} />
              </span>
              <TechnicalIdChip
                id={execution.executionId}
                label={t("views.technicalId.execution")}
              />
            </span>
          </div>
        )}
      </div>
    </Card>
  );
}
