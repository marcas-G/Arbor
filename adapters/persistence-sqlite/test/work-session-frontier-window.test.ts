import { SessionRepository, TransactionPort } from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { runMigrations, V21_MIGRATIONS } from "../src/index.js";
import {
  conversationExecutionId,
  makeApp,
  projectId,
  seed,
  sessionId,
  workspaceId,
} from "./work-session-frontier-isolation-support.js";

describe("Work Session frontier window (BE-P1-11 / CONV-05)", () => {
  it("preserves full uncompacted history beyond 64 rows while excluding legacy and Conversation rows", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* runMigrations(V21_MIGRATIONS);
      yield* seed;
      const sql = yield* SqlClient;
      yield* sql.unsafe("ALTER TABLE executions ADD COLUMN episode_kind TEXT");
      yield* sql.unsafe(
        "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, focus_kind, focus_work_id, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at, episode_kind) VALUES (?, ?, 'workspace', ?, 'coordination', NULL, NULL, NULL, ?, 't', NULL, NULL, NULL, NULL, 'ConversationResponseEpisode')",
        [conversationExecutionId, projectId, workspaceId, sessionId],
      );

      const insertTyped = (
        sequence: number,
        entryKind: string,
        itemType: string,
        sourceKind: string,
        sourceRef: string,
        payload: unknown,
      ) =>
        sql.unsafe(
          "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash) VALUES (?, ?, ?, ?, 2, 0, ?, 't', ?, ?, ?)",
          [
            sessionId,
            sequence,
            entryKind,
            itemType,
            JSON.stringify(payload),
            sourceKind,
            sourceRef,
            `hash-${sequence}`,
          ],
        );

      // These eligible rows are older than the raw 64-row window and must not
      // be pulled back to replace rows filtered from within that window.
      for (let sequence = 0; sequence <= 2; sequence += 1) {
        yield* insertTyped(
          sequence,
          "Input",
          "UserMessage",
          "test",
          `old-${sequence}`,
          { _tag: "UserMessage", text: `old-${sequence}` },
        );
      }

      // A legacy row still occupies one of the 64 raw Session positions.
      yield* sql.unsafe(
        "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash) VALUES (?, 3, 'Input', 'LegacyInput', 1, NULL, ?, 't', 'test', 'legacy-window-row', 'hash-3')",
        [
          sessionId,
          JSON.stringify({ _tag: "UserMessage", text: "legacy-window-row" }),
        ],
      );

      for (let sequence = 4; sequence <= 65; sequence += 1) {
        yield* insertTyped(
          sequence,
          "Input",
          "UserMessage",
          "test",
          `work-${sequence}`,
          { _tag: "UserMessage", text: `work-${sequence}` },
        );
      }
      // Conversation-owned rows also occupy the raw window before exclusion.
      yield* insertTyped(
        66,
        "ModelOutput",
        "AssistantMessage",
        "ProviderTurn",
        `ptn_${conversationExecutionId}_0:assistant`,
        {
          _tag: "AssistantMessage",
          providerTurnId: `ptn_${conversationExecutionId}_0`,
          contentRef: `provider:ptn_${conversationExecutionId}_0:assistant`,
          text: "conversation-only",
          finishReason: "Stop",
        },
      );

      const tx = yield* TransactionPort;
      const sessions = yield* SessionRepository;
      return yield* tx.transact(
        sessions.listWorkActiveFrontier(sessionId as never),
      );
    });

    const entries = await Effect.runPromise(Effect.provide(program, app));
    // Sequences 0, 1, 2 and 4..65 are all eligible schema_version=2 Work rows
    // (65 rows total > legacy 64 cap). Legacy row 3 and Conversation row 66 are excluded.
    expect(entries.map((entry) => entry.sequence)).toEqual([
      0,
      1,
      2,
      ...Array.from({ length: 62 }, (_, index) => index + 4),
    ]);
    expect(entries[0]?.payload).toMatchObject({ text: "old-0" });
    expect(entries.some((entry) => entry.sequence === 3)).toBe(false);
    expect(entries.some((entry) => entry.sequence === 66)).toBe(false);
  });

  it("preserves paired ToolCall and ToolResult across more than 64 uncompacted entries", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* runMigrations(V21_MIGRATIONS);
      yield* seed;
      const sql = yield* SqlClient;
      const insertTyped = (
        sequence: number,
        itemType: string,
        sourceKind: string,
        sourceRef: string,
        payload: unknown,
      ) =>
        sql.unsafe(
          "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash) VALUES (?, ?, 'ModelOutput', ?, 2, 0, ?, 't', ?, ?, ?)",
          [
            sessionId,
            sequence,
            itemType,
            JSON.stringify(payload),
            sourceKind,
            sourceRef,
            `hash-${sequence}`,
          ],
        );

      // Sequence 0 is outside the raw latest-64 window, while sequence 2 is
      // inside it. The result must not become a synthetic contradictory
      // timeline entry after its call has been trimmed away.
      yield* insertTyped(
        0,
        "ToolCall",
        "ProviderTurnCall",
        "ptn_prior:call-trimmed",
        {
          _tag: "ToolCall",
          providerTurnId: "ptn_prior",
          callRef: "call-trimmed",
          toolRef: "read",
          argumentsJson: "{}",
        },
      );
      yield* insertTyped(1, "UserMessage", "InboxEntry", "input-1", {
        _tag: "UserMessage",
        text: "context",
      });
      yield* insertTyped(
        2,
        "ToolResult",
        "AgentLoopAction",
        "observation-trimmed",
        {
          _tag: "ToolResult",
          callRef: "call-trimmed",
          toolName: "read",
          status: "Succeeded",
          outputText: "must not enter the frontier",
        },
      );
      for (let sequence = 3; sequence <= 65; sequence += 1) {
        yield* insertTyped(
          sequence,
          "UserMessage",
          "InboxEntry",
          `input-${sequence}`,
          { _tag: "UserMessage", text: `context-${sequence}` },
        );
      }

      const tx = yield* TransactionPort;
      const sessions = yield* SessionRepository;
      return yield* tx.transact(
        sessions.listWorkActiveFrontier(sessionId as never),
      );
    });

    const entries = await Effect.runPromise(Effect.provide(program, app));
    expect(entries.map((entry) => entry.sequence)).toEqual(
      Array.from({ length: 66 }, (_, index) => index),
    );
    expect(entries.some((entry) => entry.sequence === 0)).toBe(true);
    expect(entries.some((entry) => entry.sequence === 2)).toBe(true);
  });
});
