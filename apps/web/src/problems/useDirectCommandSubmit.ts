import { useRef, useState } from "react";
import type { ExternalCommandEnvelope } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import type { CommandSubmissionState } from "../commands/useCommandSubmission.js";

const IDLE_DIRECT_STATE: CommandSubmissionState = {
  phase: "idle",
  problem: null,
  rejection: null,
  rejectionReason: null,
  receipt: null,
  abandonedNotice: null,
};

export function useDirectCommandSubmit(options: {
  readonly token: string | null | undefined;
  readonly reportUnauthenticated:
    | ((
        problem: Parameters<typeof submitCommand>[2] extends
          | ((p: infer P) => void)
          | undefined
          ? P
          : never,
      ) => void)
    | undefined;
  readonly onCommitted: () => void;
}) {
  const pendingRef = useRef<ExternalCommandEnvelope | null>(null);
  const inFlightRef = useRef(false);
  const [state, setState] = useState<CommandSubmissionState>(IDLE_DIRECT_STATE);

  const run = async (envelope: ExternalCommandEnvelope): Promise<void> => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    pendingRef.current = envelope;
    setState({ ...IDLE_DIRECT_STATE, phase: "submitting" });
    const res = await submitCommand(
      envelope,
      options.token ?? undefined,
      options.reportUnauthenticated,
    );
    inFlightRef.current = false;
    if (!res.ok) {
      if (res.problem.retryDisposition === "non-retryable") {
        pendingRef.current = null;
        setState({
          ...IDLE_DIRECT_STATE,
          phase: "failed-editable",
          problem: res.problem,
        });
        return;
      }
      setState({
        ...IDLE_DIRECT_STATE,
        phase: "retry-locked",
        problem: res.problem,
      });
      return;
    }
    pendingRef.current = null;
    if (res.body.resolution === "Committed") {
      setState({
        ...IDLE_DIRECT_STATE,
        phase: "committed",
        receipt: res.body,
      });
      options.onCommitted();
      return;
    }
    setState({
      ...IDLE_DIRECT_STATE,
      phase: "terminal-rejected",
      rejection: res.body.rejection ?? "TerminalRejected",
      rejectionReason: res.body.rejectionReason ?? null,
    });
  };

  return {
    state,
    submitEnvelope: run,
    retryPending: () => {
      if (pendingRef.current !== null) void run(pendingRef.current);
    },
    abandon: () => {
      pendingRef.current = null;
      setState(IDLE_DIRECT_STATE);
    },
  };
}
