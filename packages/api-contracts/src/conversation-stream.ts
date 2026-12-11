import type { ToolProposalDetails } from "./views.js";

/**
 * Ephemeral progress for a root Human Conversation. These frames are a
 * presentation preview only; the transcript read model remains the canonical
 * source for completed answers.
 */
export type ConversationStreamEvent =
  | {
      readonly type: "started";
      readonly executionId: string;
      readonly providerTurnId: string;
      readonly attemptNo: number;
    }
  | {
      readonly type: "delta";
      readonly executionId: string;
      readonly providerTurnId: string;
      readonly attemptNo: number;
      readonly text: string;
    }
  | {
      /** A safe progress marker. Reasoning text is intentionally never sent
       * to the browser; this is only a UI stage indicator. */
      readonly type: "thinking";
      readonly executionId: string;
      readonly providerTurnId: string;
      readonly attemptNo: number;
    }
  | {
      readonly type: "tool-started";
      readonly executionId: string;
      readonly providerTurnId: string;
      readonly attemptNo: number;
      readonly callRef?: string;
      readonly toolName: string;
      readonly summary?: string;
      readonly argumentsPreview?: string;
      readonly filePath?: string;
      readonly proposalDetails?: ToolProposalDetails;
    }
  | {
      readonly type: "tool-finished";
      readonly executionId: string;
      readonly providerTurnId: string;
      readonly attemptNo: number;
      readonly callRef?: string;
      readonly toolName: string;
      readonly ok: boolean;
      readonly durationMs?: number;
      readonly summary?: string;
      readonly resultPreview?: string;
      readonly exitCode?: number | null;
    }
  | {
      readonly type: "reasoning-summary";
      readonly executionId: string;
      readonly providerTurnId: string;
      readonly attemptNo: number;
      readonly summary: string;
    }
  | {
      readonly type: "reset";
      readonly executionId?: string;
      readonly providerTurnId?: string;
      readonly reason:
        | "provider-retry"
        | "model-repair"
        | "action-turn"
        | "history-gap";
    }
  | {
      readonly type: "retrying";
      readonly executionId: string;
      readonly attemptNo: number;
    }
  | { readonly type: "ready"; readonly executionId: string }
  | { readonly type: "settled"; readonly executionId?: string }
  | { readonly type: "interrupted"; readonly executionId?: string };

export interface ConversationStreamFrame {
  /** Monotonic within one message stream; also used as the SSE event id. */
  readonly sequence: number;
  readonly event: ConversationStreamEvent;
}
