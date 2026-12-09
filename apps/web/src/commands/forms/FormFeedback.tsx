import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
/**
 * P13-005 shared command-form feedback: transport-level Problem → ProblemCard
 * (retryable → retry-locked with exact retry and explicit abandon & unlock;
 * non-retryable → failed-editable so the user can edit and resubmit under a
 * fresh commandId); TerminalRejected receipt → CommandInlineError, form stays
 * editable and resubmittable under a new commandId (`03` §5). A Committed
 * receipt is presented inline so a successful submit is never silent.
 */
import { CommandInlineError } from "../../problems/CommandInlineError.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import type { CommandSubmissionState } from "../useCommandSubmission.js";

export function FormFeedback({
  state,
  onRetry,
  onAbandon,
}: {
  readonly state: CommandSubmissionState;
  readonly onRetry: () => void;
  readonly onAbandon?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  if (state.problem !== null) {
    const safetyMode =
      state.phase === "retry-locked"
        ? "retry-locked"
        : state.phase === "failed-editable"
          ? "failed-editable"
          : undefined;
    return (
      <ProblemCard
        problem={state.problem}
        onRetry={onRetry}
        onAbandon={onAbandon === undefined ? undefined : () => onAbandon()}
        safetyMode={safetyMode}
      />
    );
  }
  if (state.rejection !== null) {
    return (
      <CommandInlineError
        rejection={state.rejection}
        rejectionReason={state.rejectionReason}
      />
    );
  }
  if (state.abandonedNotice !== null) {
    return (
      <p
        role="status"
        className={cn(
          "arbor-command-abandoned",
          "m-0 rounded-sm border border-solid border-attention bg-accent p-[var(--arbor-space-2)_var(--arbor-space-3)] text-small text-foreground",
        )}
      >
        {state.abandonedNotice}
      </p>
    );
  }
  if (state.phase === "committed" && state.receipt !== null) {
    return (
      <p
        className={cn(
          "arbor-command-receipt arbor-command-receipt-committed",
          "m-0 p-[var(--arbor-space-2)_var(--arbor-space-3)] border-l-[3px] border-solid border-primary bg-accent text-foreground text-small [&_.arbor-mono]:text-muted-foreground [&_.arbor-mono]:ml-ui-1",
        )}
      >
        {t("governance.common.submitted")}
      </p>
    );
  }
  return null;
}
