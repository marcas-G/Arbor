import { EventEmitter } from "node:events";
import type { ConversationStreamFrame } from "@arbor/api-contracts";
import { ExecutionId, ProviderTurnId, parse } from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { extractReadableReasoningChunk } from "../src/runtime/projection-query/conversation-turn-trace.js";
import { LOCAL_PRINCIPAL } from "../src/transport/auth.js";
import { createConversationProgressHub } from "../src/transport/conversation-progress.js";
import {
  publishConversationProgress,
  publishConversationSettled,
  publishConversationToolFinished,
  publishExecutionSettled,
  registerExecutionMessageLink,
} from "../src/transport/conversation-progress-bridge.js";
import { streamExecutionProgress } from "../src/transport/server/local-routes.js";

const makeMockRequest = () => {
  const req = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
    destroyed: boolean;
    setTimeout: () => unknown;
  };
  req.headers = {};
  req.destroyed = false;
  req.setTimeout = () => req;
  return req;
};

const makeMockResponse = () => {
  const chunks: string[] = [];
  let statusCode = 0;
  let ended = false;
  const res = new EventEmitter() as EventEmitter & {
    writableEnded: boolean;
    destroyed: boolean;
    setTimeout: () => unknown;
    writeHead: (code: number) => unknown;
    flushHeaders: () => void;
    write: (chunk: string) => boolean;
    end: () => unknown;
  };
  res.writableEnded = false;
  res.destroyed = false;
  res.setTimeout = () => res;
  res.writeHead = (code: number) => {
    statusCode = code;
    return res;
  };
  res.flushHeaders = () => undefined;
  res.write = (chunk: string) => {
    chunks.push(chunk);
    return true;
  };
  res.end = () => {
    ended = true;
    res.writableEnded = true;
    res.emit("finish");
    return res;
  };
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => chunks.join(""),
    isEnded: () => ended,
  };
};

describe("Wave 2A: reasoning extraction & execution progress streaming", () => {
  it("extracts unsigned_thinking and OpenAI reasoning.content items cleanly", () => {
    const unsigned = extractReadableReasoningChunk(
      `${JSON.stringify({ type: "unsigned_thinking", thinking: "Inspect local state" })}\n`,
    );
    expect(unsigned.hasReasoning).toBe(true);
    expect(unsigned.text).toBe("Inspect local state");

    const contentOnly = extractReadableReasoningChunk(
      `${JSON.stringify({
        type: "reasoning",
        id: "rs_1",
        content: [
          { type: "reasoning_text", text: "First step" },
          { type: "reasoning_text", text: "Second step" },
        ],
      })}\n`,
    );
    expect(contentOnly.hasReasoning).toBe(true);
    expect(contentOnly.text).toContain("First step");
    expect(contentOnly.text).toContain("Second step");
  });

  it("streams ReasoningPreview + tool-finished to both messageId and executionId without duplicating canonical ReasoningDelta", () => {
    const hub = createConversationProgressHub();
    const executionId = "exe_01950000-0000-7000-8000-000000000501";
    const messageId = "msg_01950000-0000-7000-8000-000000000502";
    const turnId = parse(ProviderTurnId)(
      "ptn_01950000-0000-7000-8000-000000000503",
    );
    registerExecutionMessageLink(executionId, messageId);

    const execFrames: ConversationStreamFrame[] = [];
    const msgFrames: ConversationStreamFrame[] = [];
    hub.subscribe(executionId, 0, (frame) => execFrames.push(frame));
    hub.subscribe(messageId, 0, (frame) => msgFrames.push(frame));

    publishConversationProgress(
      executionId,
      { _tag: "AttemptStarted", providerTurnId: turnId, attemptNo: 0 },
      hub,
    );
    publishConversationProgress(
      executionId,
      {
        _tag: "ReasoningPreview",
        providerTurnId: turnId,
        attemptNo: 0,
        text: "Thinking live...",
      },
      hub,
    );
    // Subsequent canonical ReasoningDelta on the same attempt should emit only `thinking`, not duplicate summary text.
    publishConversationProgress(
      executionId,
      {
        _tag: "ProviderEvent",
        providerTurnId: turnId,
        attemptNo: 0,
        event: {
          _tag: "ReasoningDelta",
          text: `${JSON.stringify({ type: "thinking", thinking: "Thinking live...", signature: "s1" })}\n`,
        },
      },
      hub,
    );
    publishConversationProgress(
      executionId,
      {
        _tag: "ProviderEvent",
        providerTurnId: turnId,
        attemptNo: 0,
        event: {
          _tag: "ToolCallProposed",
          callRef: "call_1",
          toolName: "read",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "README.md" },
          }),
        },
      },
      hub,
    );
    publishConversationToolFinished(
      {
        executionId: parse(ExecutionId)(executionId),
        providerTurnId: turnId,
        toolName: "read",
        ok: true,
        durationMs: 42,
      },
      hub,
    );
    publishConversationSettled(executionId, { _tag: "Completed" }, hub);

    const execSummaries = execFrames
      .map((f) => f.event)
      .filter((e) => e.type === "reasoning-summary");
    expect(execSummaries).toHaveLength(1);
    expect(
      execFrames.some(
        (f) =>
          f.event.type === "tool-finished" &&
          f.event.toolName === "read" &&
          f.event.ok === true &&
          f.event.durationMs === 42,
      ),
    ).toBe(true);
    expect(execFrames.at(-1)?.event.type).toBe("settled");
    expect(msgFrames.at(-1)?.event.type).toBe("settled");
  });

  it("streams /execution-progress/:executionId for unlinked WorkEpisode executions and settles cleanly", async () => {
    const hub = createConversationProgressHub();
    const executionId = "exe_01950000-0000-7000-8000-000000000511";
    const turnId = parse(ProviderTurnId)(
      "ptn_01950000-0000-7000-8000-000000000512",
    );

    const { res, getStatus, getBody, isEnded } = makeMockResponse();
    const req = makeMockRequest();
    req.headers.authorization = "Bearer test-token";
    await streamExecutionProgress(req as never, res as never, executionId, {
      host: "127.0.0.1",
      authenticatorConfigured: true,
      conversationProgress: hub,
      authenticator: {
        authenticate: () => Effect.succeed(LOCAL_PRINCIPAL as never),
      },
      sql: {
        unsafe: () =>
          Effect.succeed([
            { execution_id: executionId, settlement_kind: null },
          ]),
      } as never,
    } as never);

    expect(getStatus()).toBe(200);
    publishConversationProgress(
      executionId,
      {
        _tag: "ReasoningPreview",
        providerTurnId: turnId,
        attemptNo: 0,
        text: "Planning edit...",
      },
      hub,
    );
    publishExecutionSettled(executionId, { _tag: "Completed" }, hub);
    expect(isEnded()).toBe(true);
    expect(getBody()).toContain("Planning edit...");
    expect(getBody()).toContain('"type":"settled"');
  });
});
