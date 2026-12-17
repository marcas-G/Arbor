import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConversation } from "../src/conversation/useConversation.js";
import {
  useConversationProgress,
  useExecutionProgress,
} from "../src/conversation/useConversationProgress.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";

const sessionValue: SessionContextValue = {
  token: "tok_test",
  actor: "user:test",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function wrapper({ children }: { readonly children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={sessionValue}>
        {children}
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}

function makeStream(chunks: ReadonlyArray<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useConversationProgress", () => {
  it("transitions to error stage on HTTP error response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server error", { status: 500 })),
    );
    const { result } = renderHook(
      () => useConversationProgress("msg_http_err", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("error"));
  });

  it("transitions to error stage when fetch rejects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("network offline"))),
    );
    const { result } = renderHook(
      () => useConversationProgress("msg_net_err", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("error"));
  });

  it("preserves current state on unknown SSE event type and supports CRLF frames", async () => {
    const stream = makeStream([
      'id: 1\r\ndata: {"type":"delta","attemptNo":0,"text":"partial "}\r\n\r\n',
      'id: 2\r\ndata: {"type":"future-unknown-event","attemptNo":0}\r\n\r\n',
      'id: 3\r\ndata: {"type":"settled"}\r\n\r\n',
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      ),
    );
    const { result } = renderHook(
      () => useConversationProgress("msg_unknown_ev", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("done"));
    expect(result.current?.text).toBe("partial ");
  });

  it("transitions to error while preserving partial text on unexpected EOF before terminal event", async () => {
    const stream = makeStream([
      'id: 1\ndata: {"type":"started","attemptNo":1}\n\n',
      'id: 2\ndata: {"type":"tool-started","attemptNo":1,"toolName":"read_file"}\n\n',
      'id: 3\ndata: {"type":"delta","attemptNo":1,"text":"halfway answer"}\n\n',
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      ),
    );
    const { result } = renderHook(
      () => useConversationProgress("msg_eof", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("error"));
    expect(result.current?.text).toBe("halfway answer");
    expect(result.current?.toolNames).toEqual(["read_file"]);
    expect(result.current?.attemptNo).toBe(1);
  });

  it("subscribes to /conversation-progress/executions/:executionId and handles tool-finished frames", async () => {
    const stream = makeStream([
      'id: 1\ndata: {"type":"reasoning-summary","executionId":"exe_work_1","providerTurnId":"ptn_1","attemptNo":0,"summary":"Check tests"}\n\n',
      'id: 2\ndata: {"type":"tool-started","executionId":"exe_work_1","providerTurnId":"ptn_1","attemptNo":0,"toolName":"read","summary":"README.md"}\n\n',
      'id: 3\ndata: {"type":"tool-finished","executionId":"exe_work_1","providerTurnId":"ptn_1","attemptNo":0,"toolName":"read","ok":true,"durationMs":35}\n\n',
      'id: 4\ndata: {"type":"settled","executionId":"exe_work_1"}\n\n',
    ]);
    const fetchSpy = vi.fn(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const { result } = renderHook(
      () => useExecutionProgress("exe_work_1", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("done"));
    expect(fetchSpy).toHaveBeenCalledWith(
      "/conversation-progress/executions/exe_work_1",
      expect.anything(),
    );
    expect(result.current?.reasoningSummaries).toEqual(["Check tests"]);
    expect(result.current?.toolEvents[0]).toMatchObject({
      toolName: "read",
      status: "done",
      durationMs: 35,
    });
  });

  it("inserts paragraph breaks between consecutive turns while keeping same-turn deltas contiguous", async () => {
    const stream = makeStream([
      'id: 1\ndata: {"type":"delta","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"text":"First turn "}\n\n',
      'id: 2\ndata: {"type":"delta","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"text":"done."}\n\n',
      'id: 3\ndata: {"type":"delta","executionId":"exe_p","providerTurnId":"ptn_2","attemptNo":0,"text":"Second turn starts."}\n\n',
      'id: 4\ndata: {"type":"delta","executionId":"exe_p","providerTurnId":"ptn_2","attemptNo":0,"text":"\\n"}\n\n',
      'id: 5\ndata: {"type":"delta","executionId":"exe_p","providerTurnId":"ptn_3","attemptNo":0,"text":"Third turn after single newline."}\n\n',
      'id: 6\ndata: {"type":"settled","executionId":"exe_p"}\n\n',
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      ),
    );
    const { result } = renderHook(
      () => useConversationProgress("msg_multi_turn", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("done"));
    expect(result.current?.text).toBe(
      "First turn done.\n\nSecond turn starts.\n\nThird turn after single newline.",
    );
  });

  it("matches out-of-order concurrent tool-finished frames by callRef and falls back FIFO without callRef", async () => {
    const stream = makeStream([
      'id: 1\ndata: {"type":"tool-started","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"callRef":"call_1","toolName":"read","summary":"a.ts"}\n\n',
      'id: 2\ndata: {"type":"tool-started","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"callRef":"call_2","toolName":"read","summary":"b.ts"}\n\n',
      'id: 3\ndata: {"type":"tool-finished","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"callRef":"call_2","toolName":"read","ok":true,"durationMs":11}\n\n',
      'id: 4\ndata: {"type":"tool-finished","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"callRef":"call_1","toolName":"read","ok":false,"durationMs":29}\n\n',
      'id: 5\ndata: {"type":"tool-started","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"toolName":"grep","summary":"first"}\n\n',
      'id: 6\ndata: {"type":"tool-started","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"toolName":"grep","summary":"second"}\n\n',
      'id: 7\ndata: {"type":"tool-finished","executionId":"exe_p","providerTurnId":"ptn_1","attemptNo":0,"toolName":"grep","ok":true,"durationMs":7}\n\n',
      'id: 8\ndata: {"type":"settled","executionId":"exe_p"}\n\n',
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      ),
    );
    const { result } = renderHook(() => useExecutionProgress("exe_p", true), {
      wrapper,
    });
    await waitFor(() => expect(result.current?.stage).toBe("done"));
    expect(result.current?.toolEvents).toEqual([
      {
        callId: "call_1",
        toolName: "read",
        status: "error",
        summary: "a.ts",
        durationMs: 29,
      },
      {
        callId: "call_2",
        toolName: "read",
        status: "done",
        summary: "b.ts",
        durationMs: 11,
      },
      {
        toolName: "grep",
        status: "done",
        summary: "first",
        durationMs: 7,
      },
      {
        toolName: "grep",
        status: "done",
        summary: "second",
      },
    ]);
  });
});

describe("useConversation key stability", () => {
  it("keeps assistant and legacy keys invariant when older pages are prepended and disambiguates duplicate turns", async () => {
    const page1 = {
      entries: [
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_1",
          messageId: "msg_1",
          body: "first reply",
          occurredAt: "2026-10-01T00:00:01.000Z",
        },
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_1",
          messageId: "msg_1",
          body: "duplicate timestamp reply",
          occurredAt: "2026-10-01T00:00:01.000Z",
        },
        {
          kind: "Message",
          summaryRef: "legacy-newer",
          at: "2026-10-01T00:00:02.000Z",
        },
      ],
      nextCursor: "cur_older",
    };
    const page2 = {
      entries: [
        {
          kind: "Message",
          summaryRef: "legacy-older",
          at: "2026-09-30T23:59:00.000Z",
        },
      ],
    };
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        const dto = calls === 1 ? page1 : page2;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: dto, watermark: calls },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const { result } = renderHook(() => useConversation("ws_1"), { wrapper });
    await waitFor(() => expect(result.current.messages).toHaveLength(3));
    const keysBefore = result.current.messages.map((m) => m.key);
    expect(keysBefore).toEqual([
      "a:exe_1:msg_1:2026-10-01T00:00:01.000Z",
      "a:exe_1:msg_1:2026-10-01T00:00:01.000Z#1",
      "x:Message:legacy-newer:2026-10-01T00:00:02.000Z",
    ]);

    act(() => {
      result.current.loadOlder?.();
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(4));
    expect(result.current.messages.map((m) => m.key)).toEqual([
      "x:Message:legacy-older:2026-09-30T23:59:00.000Z",
      ...keysBefore,
    ]);
  });
});
