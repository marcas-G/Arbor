/**
 * P13 `02` §3 shared submission state for human-actionable forms.
 *
 * commandId lifecycle (frozen): the form holds the pending commandId until a
 * server receipt or non-retryable failure arrives — retryable transport failure
 * (network error / 5xx / retryable Problem) transitions to `"retry-locked"` and
 * keeps the SAME commandId and request payload for exact retry; non-retryable
 * Problems transition to `"failed-editable"` and release pendingCommandIdRef so
 * the user can edit and resubmit under a new commandId; Committed and
 * TerminalRejected receipts release it; explicit `abandonAndUnlock` releases it,
 * triggers an optional refetch, and warns the user that the server outcome is
 * unconfirmed.
 */

import type { Problem } from "@arbor/api-contracts";
import { useCallback, useContext, useRef, useState } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
import { SessionContext } from "../session/SessionContext.js";
import type { HumanActionableCommand } from "./catalog.js";
import { isHumanActionableCommand } from "./catalog.js";
import { buildEnvelope, newCommandId } from "./envelope.js";
import type { CommandReceiptView } from "./submitCommand.js";
import { submitCommand } from "./submitCommand.js";

export type CommandSubmissionPhase =
  | "idle"
  | "submitting"
  | "committed"
  | "terminal-rejected"
  | "failed-editable"
  | "retry-locked";

export interface CommandSubmissionState {
  readonly phase: CommandSubmissionPhase;
  readonly problem: Problem | null;
  readonly rejection: string | null;
  /** The last server receipt (set once Committed) — presented inline so a
   * successful submit is never silent (`03` §5 receipt presentation). */
  readonly receipt: CommandReceiptView | null;
  readonly abandonedNotice: string | null;
}

export interface UseCommandSubmissionArgs {
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
  readonly onReleasePending?: (() => void) | undefined;
}

interface PendingRequest {
  readonly commandType: HumanActionableCommand;
  readonly projectId: string;
  readonly payload: unknown;
}

const forbiddenCommandProblem = (
  commandType: string,
  message: string,
): Problem => ({
  code: "ui/forbidden-command",
  category: "invalid-request",
  message,
  correlationId: null,
  retryDisposition: "non-retryable",
  safeDetails: { commandType },
});

const IDLE: CommandSubmissionState = {
  phase: "idle",
  problem: null,
  rejection: null,
  receipt: null,
  abandonedNotice: null,
};

export function useCommandSubmission({
  actor,
  token,
  onSubmitted,
  onAbandonRefetch,
  onReleasePending,
}: UseCommandSubmissionArgs): {
  readonly state: CommandSubmissionState;
  readonly isLocked: boolean;
  readonly submit: (
    commandType: HumanActionableCommand,
    projectId: string,
    payload: unknown,
  ) => Promise<void>;
  readonly retryPending: () => Promise<void>;
  readonly abandonAndUnlock: (onAbandonOverride?: () => void) => void;
  readonly clearCommitted: () => void;
  readonly reset: () => void;
} {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const pendingCommandIdRef = useRef<string | null>(null);
  const pendingRequestRef = useRef<PendingRequest | null>(null);
  const inFlightRef = useRef(false);
  const onSubmittedRef = useRef(onSubmitted);
  onSubmittedRef.current = onSubmitted;
  const onAbandonRefetchRef = useRef(onAbandonRefetch);
  onAbandonRefetchRef.current = onAbandonRefetch;
  const onReleasePendingRef = useRef(onReleasePending);
  onReleasePendingRef.current = onReleasePending;
  const reportUnauthenticatedRef = useRef(session?.reportUnauthenticated);
  reportUnauthenticatedRef.current = session?.reportUnauthenticated;

  const [state, setState] = useState<CommandSubmissionState>(IDLE);

  const executeRequest = useCallback(
    async (
      pendingRequest: PendingRequest,
      commandId: string,
    ): Promise<void> => {
      inFlightRef.current = true;
      setState({
        phase: "submitting",
        problem: null,
        rejection: null,
        receipt: null,
        abandonedNotice: null,
      });
      const response = await submitCommand(
        buildEnvelope({
          commandType: pendingRequest.commandType,
          commandId,
          projectId: pendingRequest.projectId,
          actor,
          payload: pendingRequest.payload,
        }),
        token,
        reportUnauthenticatedRef.current,
      );
      inFlightRef.current = false;
      if (!response.ok) {
        if (response.problem.retryDisposition === "non-retryable") {
          pendingCommandIdRef.current = null;
          pendingRequestRef.current = null;
          onReleasePendingRef.current?.();
          setState({
            phase: "failed-editable",
            problem: response.problem,
            rejection: null,
            receipt: null,
            abandonedNotice: null,
          });
          return;
        }
        setState({
          phase: "retry-locked",
          problem: response.problem,
          rejection: null,
          receipt: null,
          abandonedNotice: null,
        });
        return;
      }
      pendingCommandIdRef.current = null;
      pendingRequestRef.current = null;
      if (response.body.resolution === "Committed") {
        setState({
          phase: "committed",
          problem: null,
          rejection: null,
          receipt: response.body,
          abandonedNotice: null,
        });
        onSubmittedRef.current(response.body);
        onReleasePendingRef.current?.();
        return;
      }
      onReleasePendingRef.current?.();
      setState({
        phase: "terminal-rejected",
        problem: null,
        rejection: response.body.rejection ?? "TerminalRejected",
        receipt: null,
        abandonedNotice: null,
      });
    },
    [actor, token],
  );

  const submit = useCallback(
    async (
      commandType: HumanActionableCommand,
      projectId: string,
      payload: unknown,
    ): Promise<void> => {
      if (inFlightRef.current) {
        return;
      }
      if (
        pendingRequestRef.current !== null &&
        pendingCommandIdRef.current !== null
      ) {
        await executeRequest(
          pendingRequestRef.current,
          pendingCommandIdRef.current,
        );
        return;
      }
      if (!isHumanActionableCommand(commandType)) {
        setState({
          phase: "idle",
          problem: forbiddenCommandProblem(
            commandType,
            t("problems.forbiddenCommand", { commandType }),
          ),
          rejection: null,
          receipt: null,
          abandonedNotice: null,
        });
        return;
      }
      const pendingRequest = pendingRequestRef.current ?? {
        commandType,
        projectId,
        payload,
      };
      pendingRequestRef.current = pendingRequest;
      const commandId = pendingCommandIdRef.current ?? newCommandId();
      pendingCommandIdRef.current = commandId;
      await executeRequest(pendingRequest, commandId);
    },
    [executeRequest, t],
  );

  const retryPending = useCallback(async (): Promise<void> => {
    if (inFlightRef.current) {
      return;
    }
    if (
      pendingRequestRef.current === null ||
      pendingCommandIdRef.current === null
    ) {
      return;
    }
    await executeRequest(
      pendingRequestRef.current,
      pendingCommandIdRef.current,
    );
  }, [executeRequest]);

  const abandonAndUnlock = useCallback(
    (onAbandonOverride?: () => void): void => {
      if (inFlightRef.current) {
        return;
      }
      pendingCommandIdRef.current = null;
      pendingRequestRef.current = null;
      onReleasePendingRef.current?.();
      setState({
        phase: "idle",
        problem: null,
        rejection: null,
        receipt: null,
        abandonedNotice: t("problems.commandSafety.abandonedNotice"),
      });
      const refetch =
        typeof onAbandonOverride === "function"
          ? onAbandonOverride
          : onAbandonRefetchRef.current;
      refetch?.();
    },
    [t],
  );

  const clearCommitted = useCallback((): void => {
    setState((current) => {
      if (current.phase === "retry-locked" || current.phase === "submitting") {
        return current;
      }
      if (current.phase === "committed" || current.abandonedNotice !== null) {
        return IDLE;
      }
      return current;
    });
  }, []);

  const reset = useCallback((): void => {
    setState((current) => {
      if (current.phase === "retry-locked" || current.phase === "submitting") {
        return current;
      }
      return IDLE;
    });
  }, []);

  const isLocked =
    state.phase === "submitting" || state.phase === "retry-locked";

  return {
    state,
    isLocked,
    submit,
    retryPending,
    abandonAndUnlock,
    clearCommitted,
    reset,
  };
}
