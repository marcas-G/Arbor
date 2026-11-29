import type {
  CurrentWorkSummary,
  VerificationRes,
  WorkDetailRes,
} from "@arbor/api-contracts";
import { Card } from "../components/Card.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import type { Tone } from "../tokens.js";
import { EnumBadge, TimeText } from "./shared.js";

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
): ProgressState {
  const rawStage: unknown = Reflect.get(work, "stage");
  const rawCurrentStage: unknown = Reflect.get(work, "currentStage");
  const serverStage =
    typeof rawStage === "string"
      ? rawStage
      : typeof rawCurrentStage === "string"
        ? rawCurrentStage
        : undefined;
  if (serverStage !== undefined) {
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

export function WorkProgressView({
  work,
  current,
  verification,
}: {
  readonly work: WorkDetailRes;
  readonly current: CurrentWorkSummary | undefined;
  readonly verification: VerificationRes | undefined;
}) {
  const { t } = useI18n();
  const state = progressState(work, current, verification, t);
  const execution = current?.activeExecution;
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
