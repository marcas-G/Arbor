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
};

function progressState(
  work: WorkDetailRes,
  current: CurrentWorkSummary | undefined,
  verification: VerificationRes | undefined,
  t: TranslateFn,
): ProgressState {
  if (work.lifecycle === "Completed")
    return {
      label: t("views.workProgress.completed.label"),
      explanation: t("views.workProgress.completed.explanation"),
      next: t("views.workProgress.completed.next"),
      tone: "leaf",
    };
  if (work.lifecycle === "Cancelled")
    return {
      label: t("views.workProgress.cancelled.label"),
      explanation: t("views.workProgress.cancelled.explanation"),
      next: t("views.workProgress.cancelled.next"),
      tone: "danger",
    };
  if (work.acceptedResult !== undefined)
    return {
      label: t("views.workProgress.acceptedPending.label"),
      explanation: t("views.workProgress.acceptedPending.explanation"),
      next: t("views.workProgress.acceptedPending.next"),
      tone: "attention",
    };
  if (verification?.verdict === "Pass")
    return {
      label: t("views.workProgress.waitAcceptance.label"),
      explanation: t("views.workProgress.waitAcceptance.explanation"),
      next: t("views.workProgress.waitAcceptance.next"),
      tone: "leaf",
    };
  if (verification?.verdict === "Fail")
    return {
      label: t("views.workProgress.verifyFailed.label"),
      explanation: t("views.workProgress.verifyFailed.explanation"),
      next: t("views.workProgress.verifyFailed.next"),
      tone: "danger",
    };
  if (current?.activeExecution !== undefined)
    return {
      label: t("views.workProgress.executing.label"),
      explanation: t("views.workProgress.executing.explanation"),
      next: t("views.workProgress.executing.next"),
      tone: "attention",
    };
  if (current?.workId === work.workId)
    return {
      label: t("views.workProgress.waitingRunnable.label"),
      explanation: t("views.workProgress.waitingRunnable.explanation"),
      next: t("views.workProgress.waitingRunnable.next"),
      tone: "attention",
    };
  return {
    label: t("views.workProgress.pendingSchedule.label"),
    explanation: t("views.workProgress.pendingSchedule.explanation"),
    next: t("views.workProgress.pendingSchedule.next"),
    tone: "muted",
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
          <EnumBadge label={state.label} tone={state.tone} />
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
