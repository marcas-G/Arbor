import type { ProjectId, WorkspaceId } from "@arbor/domain";
import type { SessionEntryKind, SessionId } from "@arbor/ports";
import { Effect } from "effect";
import type { ProjectionReadError } from "./errors.js";
import { projectionReadError } from "./errors.js";

// --- P10 `01` §1 Transcript (SD §12.4 note, §10.2; P10 `05` §1 cores) ----
//
// On-demand DEBUG view, human-readable projection, NOT TRUTH — never
// feeds cognition (SD §12.4 note). Production read path over
// session_entries (SessionRepository.listEntries — the minimal read-only
// port face declared by this task). Cursor paging is deterministic and
// replay-stable: the cursor encodes the exact (sessionId, sequence)
// position in the total order (sessionId asc, sequence asc); both keys
// are immutable and append-only, so replay of the same page request
// yields the same page.

/** P14 `03` §1 — the frozen conversation-turn arms (DID v1.16 G-C). The
 * third arm keeps the pre-P14 session-entry stream verbatim, so unknown
 * kinds always pass through (presentation rule: verbatim + muted). */
export interface ConversationFailureDiagnosticView {
  readonly providerErrorKind?: string;
  readonly safeDiagnostic?: string;
  readonly httpStatus?: number;
  readonly timeoutPhase?: string;
  readonly modelRef?: string;
  readonly providerAttempts?: number;
}

export type ConversationResponseStatusView =
  | { readonly state: "Queued"; readonly revision: number }
  | {
      readonly state: "Running";
      readonly revision: number;
      readonly executionId: string;
      readonly attemptNo: number;
      readonly verifying?: boolean;
      readonly verificationId?: string;
      readonly verificationReworkCount?: number;
    }
  | {
      readonly state: "RetryScheduled";
      readonly revision: number;
      readonly nextEligibleAt: string;
      readonly safeReason: string;
      readonly diagnostic?: ConversationFailureDiagnosticView;
    }
  | {
      readonly state: "NeedsAttention";
      readonly revision: number;
      readonly reason: string;
      readonly canResume: true;
      readonly diagnostic?: ConversationFailureDiagnosticView;
    }
  | {
      readonly state: "Answered";
      readonly revision: number;
      readonly executionId: string;
      readonly verificationId?: string;
      readonly verificationVerdict?: "Pass" | "Fail" | "Unknown";
      readonly verificationReworkCount?: number;
    }
  | {
      readonly state: "Cancelled";
      readonly revision: number;
      readonly reason: string;
    };

export interface ToolProposalDetailsView {
  readonly proposalId?: string;
  readonly proposalState?: string;
  readonly childWorkspaceId?: string;
  readonly createdWorkspaceId?: string;
  readonly workspaceName?: string;
  readonly purpose?: string;
  readonly ownedResponsibilities?: ReadonlyArray<string>;
  readonly includes?: ReadonlyArray<string>;
  readonly excludes?: ReadonlyArray<string>;
  readonly rationale?: string;
  readonly initialPrompt?: string;
  readonly formationDepthHint?: "Single" | "Recursive";
  readonly plannedSubdivisions?: ReadonlyArray<string>;
}

export type ConversationTurnTraceStepView =
  | { readonly kind: "thinking"; readonly text: string }
  | { readonly kind: "tool"; readonly toolIndex: number };

export interface ConversationToolCallTraceView {
  readonly callId: string;
  readonly toolName: string;
  readonly status: "running" | "done" | "error";
  readonly summary?: string;
  readonly argumentsPreview?: string;
  readonly durationMs?: number;
  readonly resultPreview?: string;
  readonly filePath?: string;
  readonly exitCode?: number | null;
  readonly proposalDetails?: ToolProposalDetailsView;
}

export interface ConversationTurnTraceView {
  readonly hasReasoning: boolean;
  readonly reasoningText?: string;
  readonly reasoningDurationMs?: number;
  readonly reasoningTokens?: number;
  readonly toolCalls: ReadonlyArray<ConversationToolCallTraceView>;
  readonly steps?: ReadonlyArray<ConversationTurnTraceStepView>;
}

export type HumanConversationSenderKindView =
  | "Human"
  | "ParentWorkspace"
  | "human"
  | "parent_workspace"
  | "child_report"
  | "system";

export type ConversationTurnView =
  | {
      readonly kind: "HumanConversationTurn";
      readonly messageId: string;
      readonly body: string;
      readonly occurredAt: string;
      readonly responseStatus?: ConversationResponseStatusView;
      readonly senderKind?: HumanConversationSenderKindView;
      readonly senderLabel?: string;
      readonly humanPrincipal?: string;
    }
  | {
      readonly kind: "AssistantConversationTurn";
      readonly executionId: string;
      readonly body: string;
      readonly occurredAt: string;
      readonly messageId?: string;
      readonly trace?: ConversationTurnTraceView;
      readonly verificationId?: string;
      readonly verificationVerdict?: "Pass" | "Fail" | "Unknown";
      readonly verificationReworkCount?: number;
    };

/** Mirrors the frozen TranscriptEntry core (P10 `05` §1) extended by P14 `03`:
 * conversation turns + the legacy session-entry arm. */
export type TranscriptEntryView =
  | ConversationTurnView
  | {
      readonly kind: string;
      readonly summaryRef: string;
      readonly at: string;
    };

/** Mirrors the frozen TranscriptRes core. */
export interface TranscriptPageView {
  readonly entries: ReadonlyArray<TranscriptEntryView>;
  readonly nextCursor?: string | undefined;
}

export interface TranscriptEntryRecord {
  readonly sessionId: SessionId;
  readonly sequence: number;
  readonly entryKind: SessionEntryKind;
  readonly payload: unknown;
  readonly createdAt: string;
}

export interface TranscriptRequest {
  readonly workspaceId: WorkspaceId;
  readonly sessionId?: SessionId | undefined;
  readonly cursor?: string | undefined;
  readonly limit: number;
  readonly conversationOnly?: boolean | undefined;
}

export interface ConversationHistoryCursor {
  readonly occurredAt: string;
  readonly messageId: string;
  readonly turnOrder: 0 | 1;
}

export interface ConversationHistoryPage {
  readonly turns: ReadonlyArray<ConversationTurnView>;
  readonly hasMore: boolean;
  readonly oldestCursor?: ConversationHistoryCursor | undefined;
}

export interface TranscriptDeps {
  readonly listSessionsByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<SessionId>, ProjectionReadError>;
  readonly listEntries: (
    sessionId: SessionId,
    afterSequence: number,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<TranscriptEntryRecord>, ProjectionReadError>;
  readonly journalLastSequence: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectionReadError>;
  /** P14 `03`: the workspace's conversation turns (Human/Assistant), newest
   * last. Read from the human-message store; absent = no turn merging. */
  readonly conversationTurns?:
    | ((
        workspaceId: WorkspaceId,
      ) => Effect.Effect<
        ReadonlyArray<ConversationTurnView>,
        ProjectionReadError
      >)
    | undefined;
  /** Newest-first page retrieval for the chat surface. Returned turns are
   * ordered oldest-to-newest and cursor against one stable event timeline. */
  readonly conversationHistoryPage?:
    | ((
        workspaceId: WorkspaceId,
        before: ConversationHistoryCursor | null,
        limit: number,
      ) => Effect.Effect<ConversationHistoryPage, ProjectionReadError>)
    | undefined;
}

export const MAX_TRANSCRIPT_LIMIT = 500;

type CursorPosition =
  | {
      readonly kind: "session";
      readonly sessionId: SessionId;
      readonly sequence: number;
    }
  | {
      readonly kind: "turns";
      readonly offset: number;
    };

const encodeCursor = (position: CursorPosition): string =>
  encodeURIComponent(
    position.kind === "turns"
      ? JSON.stringify({ t: position.offset })
      : JSON.stringify({ s: position.sessionId, q: position.sequence }),
  );

const decodeCursor = (cursor: string): CursorPosition | null => {
  try {
    const parsed = JSON.parse(decodeURIComponent(cursor)) as {
      t?: unknown;
      s?: unknown;
      q?: unknown;
    };
    if (
      typeof parsed.t === "number" &&
      Number.isSafeInteger(parsed.t) &&
      parsed.t >= 0
    ) {
      return { kind: "turns", offset: parsed.t };
    }
    if (
      typeof parsed.s !== "string" ||
      typeof parsed.q !== "number" ||
      !Number.isSafeInteger(parsed.q) ||
      parsed.q < -1
    ) {
      return null;
    }
    return {
      kind: "session",
      sessionId: parsed.s as SessionId,
      sequence: parsed.q,
    };
  } catch {
    return null;
  }
};

const encodeConversationCursor = (cursor: ConversationHistoryCursor): string =>
  encodeURIComponent(
    JSON.stringify({
      v: 1,
      kind: "conversation",
      at: cursor.occurredAt,
      messageId: cursor.messageId,
      turnOrder: cursor.turnOrder,
    }),
  );

const decodeConversationCursor = (
  cursor: string,
): ConversationHistoryCursor | null => {
  try {
    const parsed = JSON.parse(decodeURIComponent(cursor)) as {
      v?: unknown;
      kind?: unknown;
      at?: unknown;
      messageId?: unknown;
      turnOrder?: unknown;
    };
    if (
      parsed.v !== 1 ||
      parsed.kind !== "conversation" ||
      typeof parsed.at !== "string" ||
      typeof parsed.messageId !== "string" ||
      (parsed.turnOrder !== 0 && parsed.turnOrder !== 1)
    ) {
      return null;
    }
    return {
      occurredAt: parsed.at,
      messageId: parsed.messageId,
      turnOrder: parsed.turnOrder,
    };
  } catch {
    return null;
  }
};

const payloadRef = (payload: unknown): string | null => {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const ref = (payload as Record<string, unknown>).ref;
  return typeof ref === "string" ? ref : null;
};

const runtimeStep = (
  payload: unknown,
): { readonly kind: string; readonly summary: string } | null => {
  if (typeof payload !== "object" || payload === null) return null;
  const value = payload as Record<string, unknown>;
  switch (value._tag) {
    case "ToolCall":
      return {
        kind: "ToolCall",
        summary: `工具调用：${String(value.toolRef ?? "unknown")}`,
      };
    case "ToolResult":
      return {
        kind: "ToolResult",
        summary: `工具结果：${String(value.toolName ?? "unknown")} · ${String(value.status ?? "Unknown")}`,
      };
    case "ControlResult":
      return {
        kind: "ControlResult",
        summary: `控制动作：${String(value.actionKind ?? "unknown")} · ${String(value.status ?? "Unknown")}`,
      };
    case "Observation": {
      const observation = value.observation;
      const text =
        typeof observation === "object" && observation !== null
          ? (observation as Record<string, unknown>).text
          : undefined;
      return {
        kind: "Observation",
        summary:
          typeof text === "string" && text.length > 0
            ? `运行观察：${text.slice(0, 240)}`
            : "运行观察：已记录",
      };
    }
    default:
      return null;
  }
};

/** One deterministic page. The summaryRef is a stable self-reference
 * (`session-entry:{sessionId}:{sequence}`), falling back to the payload
 * `ref` when the entry carries one — rendering detail stays P12. */
export const deriveTranscriptPage = (
  request: TranscriptRequest,
  deps: TranscriptDeps,
): Effect.Effect<TranscriptPageView, ProjectionReadError> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(request.limit) ||
      request.limit <= 0 ||
      request.limit > MAX_TRANSCRIPT_LIMIT
    ) {
      return yield* Effect.fail(
        projectionReadError(
          `transcript limit must be a positive integer <= ${MAX_TRANSCRIPT_LIMIT}`,
        ),
      );
    }
    if (request.conversationOnly === true) {
      if (deps.conversationHistoryPage === undefined) {
        return yield* Effect.fail(
          projectionReadError("conversation history paging is unavailable"),
        );
      }
      const before =
        request.cursor === undefined
          ? null
          : decodeConversationCursor(request.cursor);
      if (request.cursor !== undefined && before === null) {
        return yield* Effect.fail(
          projectionReadError("malformed conversation history cursor"),
        );
      }
      const page = yield* deps.conversationHistoryPage(
        request.workspaceId,
        before,
        request.limit,
      );
      return {
        entries: page.turns,
        ...(page.hasMore && page.oldestCursor !== undefined
          ? { nextCursor: encodeConversationCursor(page.oldestCursor) }
          : {}),
      };
    }
    const cursor =
      request.cursor === undefined ? null : decodeCursor(request.cursor);
    if (request.cursor !== undefined && cursor === null) {
      return yield* Effect.fail(
        projectionReadError(`malformed transcript cursor ${request.cursor}`),
      );
    }

    const entries: Array<TranscriptEntryView> = [];
    let lastPosition: CursorPosition | undefined;
    let hasMore = false;

    // P14 `03`: the first page carries the conversation turns (time-ordered)
    // ahead of the legacy session-entry stream; if a page fills while iterating
    // conversation turns, `turns` offset cursor carries pagination seamlessly into
    // remaining turns and then session entries.
    let consumedTurnsOffset = cursor?.kind === "turns" ? cursor.offset : 0;
    if (
      (cursor === null || cursor.kind === "turns") &&
      deps.conversationTurns !== undefined
    ) {
      const turns = yield* deps.conversationTurns(request.workspaceId);
      const startIndex = cursor?.kind === "turns" ? cursor.offset : 0;
      for (let i = startIndex; i < turns.length; i += 1) {
        if (entries.length >= request.limit) {
          hasMore = true;
          lastPosition = { kind: "turns", offset: i };
          break;
        }
        const turn = turns[i];
        if (turn !== undefined) {
          entries.push(turn);
          consumedTurnsOffset = i + 1;
        }
      }
    }

    const sessions = hasMore
      ? []
      : request.sessionId !== undefined
        ? [request.sessionId]
        : [
            ...(yield* deps.listSessionsByWorkspace(request.workspaceId)),
          ].sort();
    if (
      request.sessionId === undefined &&
      sessions.length === 0 &&
      entries.length === 0
    ) {
      return { entries: [] };
    }

    outer: for (const sessionId of sessions) {
      if (hasMore) break;
      // Sessions ordered before the cursor session are entirely before
      // the cursor position in the total order — skip them.
      if (
        cursor !== null &&
        cursor.kind === "session" &&
        sessionId < cursor.sessionId
      ) {
        continue;
      }
      // Session entry sequences are 0-based; the page position is
      // exclusive (entries strictly after (sessionId, sequence)). With
      // no cursor the page starts at the very first entry (-1).
      const afterSequence =
        cursor !== null &&
        cursor.kind === "session" &&
        sessionId === cursor.sessionId
          ? cursor.sequence
          : -1;
      // One extra row beyond the page budget detects whether a next
      // cursor exists without a separate count query.
      const budget = request.limit - entries.length + 1;
      const page = yield* deps.listEntries(sessionId, afterSequence, budget);
      for (const record of page) {
        if (entries.length === request.limit) {
          hasMore = true;
          if (lastPosition === undefined) {
            lastPosition = { kind: "turns", offset: consumedTurnsOffset };
          }
          break outer;
        }
        const step = runtimeStep(record.payload);
        entries.push({
          kind: step?.kind ?? record.entryKind,
          summaryRef:
            step?.summary ??
            payloadRef(record.payload) ??
            `session-entry:${record.sessionId}:${record.sequence}`,
          at: record.createdAt,
        });
        lastPosition = {
          kind: "session",
          sessionId: record.sessionId,
          sequence: record.sequence,
        };
      }
    }

    return {
      entries,
      ...(hasMore && lastPosition !== undefined
        ? { nextCursor: encodeCursor(lastPosition) }
        : {}),
    };
  });
