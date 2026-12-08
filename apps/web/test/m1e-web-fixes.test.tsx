import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  estimateContextPercent,
  resolveModelContextWindow,
} from "../src/api/modelCatalog.js";
import { useViewQuery } from "../src/api/useViewQuery.js";
import {
  composeHumanMessageBody,
  SubmitHumanMessageForm,
} from "../src/commands/forms/SubmitHumanMessageForm.js";
import { MarkdownContent } from "../src/components/MarkdownContent.js";
import { RichArtifactPreview } from "../src/components/RichArtifactPreview.js";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  publishNotificationPreferences,
} from "../src/conversation/notificationPreferences.js";
import { useConversation } from "../src/conversation/useConversation.js";
import { useConversationProgress } from "../src/conversation/useConversationProgress.js";
import {
  connectInvalidation,
  RECONNECT_DELAYS_MS,
} from "../src/data/invalidation.js";
import { ErrorBoundary } from "../src/ErrorBoundary.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { NotificationSettingsPanel } from "../src/pages/settings/NotificationSettingsPanel.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import { AppProviders } from "../src/providers/AppProviders.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { AppShell } from "../src/shell/AppShell.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly computeItemKey: (index: number, item: unknown) => string;
    readonly itemContent: (index: number, item: unknown) => ReactNode;
  }) => (
    <div data-testid="virtuoso-flat">
      {props.data.map((item, index) => (
        <div key={props.computeItemKey(index, item)}>
          {props.itemContent(index, item)}
        </div>
      ))}
    </div>
  ),
}));

const sessionValue: SessionContextValue = {
  token: "tok_m1e",
  actor: "user:test",
  projectId: "prj_m1e",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

function makeSseStream(
  chunks: ReadonlyArray<string>,
): ReadableStream<Uint8Array> {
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

beforeEach(() => {
  localStorage.clear();
  publishNotificationPreferences(DEFAULT_NOTIFICATION_PREFERENCES);
  window.history.replaceState(null, "", "/");
  document.title = "Arbor";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  document.title = "Arbor";
});

describe("R3.1 MarkdownContent HTML/SVG preview opt-in", () => {
  it("renders fenced html and svg blocks as source until user clicks Preview", () => {
    const md = [
      "```html",
      "<script>alert(1)</script><p>Hi</p>",
      "```",
      "",
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      "```",
    ].join("\n");
    const { container } = render(
      <I18nProvider>
        <ThemeProvider>
          <MarkdownContent content={md} />
        </ThemeProvider>
      </I18nProvider>,
    );

    expect(container.querySelectorAll("iframe")).toHaveLength(0);
    expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();

    const previewButtons = screen.getAllByRole("button", {
      name: /预览|Preview/,
    });
    expect(previewButtons).toHaveLength(2);
    fireEvent.click(previewButtons[0] as HTMLElement);
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe(
      "allow-scripts",
    );
  });

  it("resets RichArtifactPreview back to source view when code or language changes after preview opt-in", () => {
    const { container, rerender } = render(
      <I18nProvider>
        <ThemeProvider>
          <RichArtifactPreview language="html" code="<p>First</p>" />
        </ThemeProvider>
      </I18nProvider>,
    );

    expect(container.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /预览|Preview/ }));
    expect(container.querySelector("iframe")).not.toBeNull();

    // Updating html code must reset showSource back to true (no auto-rendered iframe)
    rerender(
      <I18nProvider>
        <ThemeProvider>
          <RichArtifactPreview
            language="html"
            code="<script>untrusted()</script>"
          />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByText("<script>untrusted()</script>")).toBeTruthy();

    // Switching from non-iframe mermaid to svg must also start in source view
    rerender(
      <I18nProvider>
        <ThemeProvider>
          <RichArtifactPreview
            language="mermaid"
            code={"flowchart LR\nA[One] --> B[Two]"}
          />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(screen.getByText("One")).toBeTruthy();

    rerender(
      <I18nProvider>
        <ThemeProvider>
          <RichArtifactPreview
            language="svg"
            code='<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>'
          />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(
      screen.getByText(
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>',
      ),
    ).toBeTruthy();
  });
});

describe("R3.2 StudioContext URL synchronization", () => {
  it("initializes from deep-link query params, pushes URL changes, and restores state on popstate & reload", () => {
    window.history.replaceState(
      null,
      "",
      "/p/prj_url?mode=graph&inspect=ws_child_1&inspector=1",
    );

    function Probe() {
      const studio = useStudio();
      return (
        <div>
          <span data-testid="mode">{studio.studioMode}</span>
          <span data-testid="stream">{studio.streamWorkspaceId ?? "null"}</span>
          <span data-testid="inspect">
            {studio.inspectedWorkspaceId ?? "null"}
          </span>
          <span data-testid="inspector">{String(studio.inspectorOpen)}</span>
          <button
            type="button"
            onClick={() => {
              studio.setStreamWorkspaceId("ws_child_2");
              studio.setStudioMode("split");
            }}
          >
            go-split
          </button>
          <button
            type="button"
            onClick={() => {
              studio.setStreamWorkspaceId(null);
              studio.setStudioMode("stream");
              studio.setInspectorOpen(false);
            }}
          >
            go-default
          </button>
        </div>
      );
    }

    const first = render(
      <StudioProvider projectScopeKey="prj_url">
        <Probe />
      </StudioProvider>,
    );

    expect(screen.getByTestId("mode").textContent).toBe("graph");
    expect(screen.getByTestId("inspect").textContent).toBe("ws_child_1");
    expect(screen.getByTestId("stream").textContent).toBe("null");
    expect(screen.getByTestId("inspector").textContent).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "go-split" }));
    expect(window.location.search).toContain("mode=split");
    expect(window.location.search).toContain("stream=ws_child_2");
    expect(window.location.search).toContain("inspect=ws_child_2");

    // Simulate browser Back via popstate
    act(() => {
      window.history.replaceState(
        null,
        "",
        "/p/prj_url?mode=inbox&stream=ws_child_1",
      );
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByTestId("mode").textContent).toBe("inbox");
    expect(screen.getByTestId("stream").textContent).toBe("ws_child_1");
    expect(screen.getByTestId("inspect").textContent).toBe("null");
    expect(screen.getByTestId("inspector").textContent).toBe("false");

    // Simulate reload: unmount & remount at current URL
    first.unmount();
    render(
      <StudioProvider projectScopeKey="prj_url">
        <Probe />
      </StudioProvider>,
    );
    expect(screen.getByTestId("mode").textContent).toBe("inbox");
    expect(screen.getByTestId("stream").textContent).toBe("ws_child_1");
  });
});

describe("R3.3 Real-time sync, SSE Last-Event-ID reconnect, and bounded infinite query", () => {
  it("caps retained pages in useConversation via maxPages", async () => {
    let pageNo = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        pageNo += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              value: {
                entries: [
                  {
                    kind: "HumanConversationTurn",
                    messageId: `msg_p${pageNo}`,
                    body: `page ${pageNo}`,
                    occurredAt: `2026-12-01T00:00:${String(pageNo).padStart(2, "0")}.000Z`,
                  },
                ],
                nextCursor: `cur_${pageNo}`,
              },
              watermark: pageNo,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const client = makeClient();
    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue}>
          {children}
        </SessionContext.Provider>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useConversation("ws_bounded"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    for (let i = 0; i < 12; i += 1) {
      act(() => {
        result.current.loadOlder?.();
      });
      await waitFor(() => expect(result.current.olderFetching).toBe(false));
    }

    // maxPages = 10 -> 1 message per page -> never exceeds 10 retained messages
    expect(result.current.messages).toHaveLength(10);
  });

  it("reconnects SSE with Last-Event-ID after unexpected EOF and avoids duplicating prior events", async () => {
    const requests: Array<{ readonly lastEventId: string | null }> = [];
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        call += 1;
        const headers = new Headers(init?.headers);
        requests.push({ lastEventId: headers.get("Last-Event-ID") });
        if (call === 1) {
          return new Response(
            makeSseStream([
              'id: 1\ndata: {"type":"started","attemptNo":1}\n\n',
              'id: 2\ndata: {"type":"delta","attemptNo":1,"text":"Hello "}\n\n',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          makeSseStream([
            'id: 2\ndata: {"type":"delta","attemptNo":1,"text":"Hello "}\n\n',
            'id: 3\ndata: {"type":"delta","attemptNo":1,"text":"World"}\n\n',
            'id: 4\ndata: {"type":"settled"}\n\n',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );

    const client = makeClient();
    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue}>
          {children}
        </SessionContext.Provider>
      </QueryClientProvider>
    );

    const { result } = renderHook(
      () => useConversationProgress("msg_sse_resume", true),
      { wrapper },
    );
    await waitFor(() => expect(result.current?.stage).toBe("done"));
    expect(result.current?.text).toBe("Hello World");
    expect(requests).toEqual([{ lastEventId: null }, { lastEventId: "2" }]);
  });

  it("handles synthetic id: 0 terminal settled/interrupted SSE fallback frames in 1 fetch with zero retries", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const isInterrupted = url.includes("msg_synthetic_interrupted");
      return new Response(
        makeSseStream([
          isInterrupted
            ? 'id: 0\ndata: {"type":"interrupted","executionId":"exe_1"}\n\n'
            : 'id: 0\ndata: {"type":"settled","executionId":"exe_1"}\n\n',
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient();
    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue}>
          {children}
        </SessionContext.Provider>
      </QueryClientProvider>
    );

    const settledHook = renderHook(
      () => useConversationProgress("msg_synthetic_settled", true),
      { wrapper },
    );
    await waitFor(() => expect(settledHook.result.current?.stage).toBe("done"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    settledHook.unmount();

    fetchMock.mockClear();
    const interruptedHook = renderHook(
      () => useConversationProgress("msg_synthetic_interrupted", true),
      { wrapper },
    );
    await waitFor(() =>
      expect(interruptedHook.result.current?.stage).toBe("error"),
    );
    // Wait briefly to verify no delayed retry loop fires
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("recovers WS connection on online/visibilitychange/focus and respects scoped invalidation frames", async () => {
    const sockets: Array<{
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    }> = [];
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = (data: string) => {
        const parsed = JSON.parse(data) as { kind?: string };
        if (parsed.kind === "view") {
          this.onmessage?.({
            data: JSON.stringify({
              ok: true,
              status: 200,
              body: { value: {}, watermark: 1 },
            }),
          });
        }
      };
      close = () => undefined;
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const onInvalidate = vi.fn();
    const onRecover = vi.fn();
    const conn = connectInvalidation(
      "ws://127.0.0.1/ws",
      { onInvalidate, onRecover },
      {
        firstView: {
          token: "tok",
          view: "attention",
          request: { projectId: "prj_1" },
        },
      },
    );

    sockets[0]?.onopen?.();
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        kind: "invalidate",
        view: "inbox-view",
        watermark: 10,
        projectId: "prj_1",
        workspaceId: "ws_1",
      }),
    });
    expect(onInvalidate).toHaveBeenCalledWith("inbox-view", 10, {
      projectId: "prj_1",
      workspaceId: "ws_1",
    });

    // While open, online event triggers onRecover
    window.dispatchEvent(new Event("online"));
    expect(onRecover).toHaveBeenCalledTimes(1);

    // Exhaust retries then recover via focus event
    vi.useFakeTimers();
    sockets[0]?.onclose?.();
    for (const delay of RECONNECT_DELAYS_MS) {
      vi.advanceTimersByTime(delay);
      sockets[sockets.length - 1]?.onclose?.();
    }
    const countAfterExhaust = sockets.length;
    expect(countAfterExhaust).toBe(5);
    window.dispatchEvent(new Event("focus"));
    expect(sockets.length).toBe(countAfterExhaust + 1);
    conn.close();
  });

  it("drops scoped invalidation frames for other projects in AppProviders and narrows workspace invalidation", async () => {
    const sockets: Array<{
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    }> = [];
    class FakeWS {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = () => {
        this.onmessage?.({
          data: JSON.stringify({
            ok: true,
            status: 200,
            body: { value: {}, watermark: 1 },
          }),
        });
      };
      close = () => undefined;
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeWS);

    let ws1InboxCalls = 0;
    let ws2InboxCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/projects") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                projects: [
                  {
                    projectId: "prj_scope",
                    name: "Scope",
                    lifecycle: "Open",
                    rootWorkspaceId: "ws_1",
                    revision: 0,
                    updatedAt: "2026-12-01T00:00:00.000Z",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url === "/views/inbox-view") {
          const req = JSON.parse(String(init?.body)) as { workspaceId: string };
          if (req.workspaceId === "ws_1") ws1InboxCalls += 1;
          if (req.workspaceId === "ws_2") ws2InboxCalls += 1;
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: { unconsumed: [] }, watermark: 1, lag: 0 },
          }),
          { status: 200 },
        );
      }),
    );

    function TwoWorkspaceProbe() {
      const session = useSessionBridge("tok", "prj_scope");
      void session;
      useViewQuery("inbox-view", { workspaceId: "ws_1" as never });
      useViewQuery("inbox-view", { workspaceId: "ws_2" as never });
      return <span data-testid="ready">ok</span>;
    }

    function useSessionBridge(tok: string, prj: string) {
      const ctx = (globalThis as unknown as { __sessionRef?: unknown })
        .__sessionRef;
      void ctx;
      return { tok, prj };
    }

    // Use real SessionContext inside AppProviders
    const { useSession } = await import("../src/session/SessionContext.js");
    function Primed() {
      const s = useSession();
      if (s.token === null) {
        queueMicrotask(() => {
          s.setSession("tok", "user:test");
          s.setProjectId("prj_scope");
        });
        return null;
      }
      return <TwoWorkspaceProbe />;
    }

    window.history.replaceState(null, "", "/p/prj_scope");
    render(
      <AppProviders>
        <Primed />
      </AppProviders>,
    );

    await waitFor(() => expect(sockets).toHaveLength(1));
    act(() => sockets[0]?.onopen?.());
    await waitFor(() => expect(ws1InboxCalls).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(ws2InboxCalls).toBeGreaterThanOrEqual(1));
    const ws1Before = ws1InboxCalls;
    const ws2Before = ws2InboxCalls;

    // Frame for foreign project -> ignored
    act(() => {
      sockets[0]?.onmessage?.({
        data: JSON.stringify({
          kind: "invalidate",
          view: "inbox-view",
          watermark: 10,
          projectId: "prj_other",
          workspaceId: "ws_1",
        }),
      });
    });
    expect(ws1InboxCalls).toBe(ws1Before);

    // Frame scoped to ws_1 -> refetches ws_1 only, not ws_2
    act(() => {
      sockets[0]?.onmessage?.({
        data: JSON.stringify({
          kind: "invalidate",
          view: "inbox-view",
          watermark: 11,
          projectId: "prj_scope",
          workspaceId: "ws_1",
        }),
      });
    });
    await waitFor(() => expect(ws1InboxCalls).toBe(ws1Before + 1));
    expect(ws2InboxCalls).toBe(ws2Before);
  });
});

describe("R3.4 Composer draft persistence, @mention+attachment, effort, contextPercent, notifications, clarifications, and ErrorBoundary", () => {
  it("preserves attachments alongside @mentions and never slices user question off the end", () => {
    const attachments = [
      {
        ref: "att_1",
        filename: "diagram.png",
        mediaType: "image/png",
        byteSize: 2048,
      },
    ];
    const largeContent = "X".repeat(9000);
    const composed = composeHumanMessageBody({
      rawText: "Why does auth fail here?",
      attachments,
      resolvedBlocks: [
        {
          mention: { kind: "file", path: "src/auth.ts", label: "@src/auth.ts" },
          content: largeContent,
          truncated: false,
        },
      ],
    });
    expect(composed.length).toBeLessThanOrEqual(8192);
    expect(composed).toContain("[Attachment diagram.png (image/png, att_1)]");
    expect(composed).toContain("[Context @src/auth.ts]");
    expect(composed.endsWith("Why does auth fail here?")).toBe(true);
  });

  it("persists drafts per workspace in localStorage, sends selected effort on SubmitHumanMessage & SteerWork, and computes contextPercent from model context window", async () => {
    const commandCalls: Array<{
      commandType: string;
      payload: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const env = JSON.parse(String(init?.body)) as {
            commandType: string;
            payload: Record<string, unknown>;
          };
          commandCalls.push(env);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: "cmd_1", resolution: "Committed" },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { blocks: [] },
          }),
          { status: 200 },
        );
      }),
    );

    const client = makeClient();
    client.setQueryData(["host-config", "models", "tok_m1e"], {
      ok: true,
      mode: "multi-model",
      activeDeploymentId: "dep_1",
      deployments: [
        {
          deploymentId: "dep_1",
          label: "Claude",
          protocol: "anthropic-messages",
          endpoint: "https://api.anthropic.com/v1",
          model: "claude-opus-4-6",
          isDefault: true,
          qualification: "Verified",
          hasConfiguredKey: true,
          lastCheckStatus: "ok",
        },
      ],
    });

    // 40,000 chars ~ 10,000 tokens -> 5% of 200,000 context window (would have been clamped 100% under old 8192)
    expect(resolveModelContextWindow("claude-opus-4-6")).toBe(200_000);
    expect(resolveModelContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(
      estimateContextPercent({
        conversationChars: 40_000,
        draftChars: 0,
        contextWindowTokens: 200_000,
      }),
    ).toBe(5);

    const firstMount = render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SubmitHumanMessageForm
            actor="user:test"
            token="tok_m1e"
            projectId="prj_1"
            targetWorkspaceId="ws_draft_a"
            conversationCharCount={40_000}
          />
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(screen.getByText(/5%/)).toBeTruthy();
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "unsent draft A" } });
    expect(localStorage.getItem("arbor.composer.draft.v1:ws_draft_a")).toBe(
      "unsent draft A",
    );

    // Reload simulation
    firstMount.unmount();
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SubmitHumanMessageForm
            actor="user:test"
            token="tok_m1e"
            projectId="prj_1"
            targetWorkspaceId="ws_draft_a"
          />
        </QueryClientProvider>
      </I18nProvider>,
    );
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(
      "unsent draft A",
    );

    // Select Reasoning effort = xhigh
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Reasoning effort" }),
    );
    const maxItem = await screen.findByText(/极致|Max/);
    fireEvent.click(maxItem);

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(commandCalls[0]?.payload.reasoningEffort).toBe("xhigh");
    expect(
      localStorage.getItem("arbor.composer.draft.v1:ws_draft_a"),
    ).toBeNull();
  });

  it("includes reasoningEffort in SteerWork payloads when active work is open", async () => {
    const commandCalls: Array<{
      commandType: string;
      payload: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "/commands") {
          commandCalls.push(
            JSON.parse(String(init?.body)) as {
              commandType: string;
              payload: Record<string, unknown>;
            },
          );
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: "cmd_steer_1", resolution: "Committed" },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: {} }),
          { status: 200 },
        );
      }),
    );

    const client = makeClient();
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SubmitHumanMessageForm
            actor="user:test"
            token="tok_m1e"
            projectId="prj_1"
            targetWorkspaceId="ws_steer_effort"
            activeWorkSteerTarget={{
              workId: "wrk_1",
              objective: "Active work",
              expectedWorkRevision: 2,
              activeExecutionPresent: true,
            }}
          />
        </QueryClientProvider>
      </I18nProvider>,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Reasoning effort" }),
    );
    fireEvent.click(await screen.findByText(/关闭|None/));

    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Keep scope tight" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.commandType).toBe("SteerWork");
    expect(commandCalls[0]?.payload.reasoningEffort).toBe("none");
  });

  it("unifies attention notifications in AppShell honoring NotificationSettingsPanel toggles without ConversationTab clobbering title", async () => {
    let savedPrefs = {
      browserNotificationsEnabled: false,
      tabBadgeEnabled: true,
      soundEnabled: false,
      webhookUrl: null as string | null,
      webhookEvents: ["ActionRequired", "VerificationReady"],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/host-config/notifications") {
          if (init?.method === "POST") {
            const body = JSON.parse(String(init.body)) as typeof savedPrefs;
            savedPrefs = { ...savedPrefs, ...body };
          }
          return new Response(
            JSON.stringify({ ok: true, status: 200, body: savedPrefs }),
            { status: 200 },
          );
        }
        if (url === "/projects") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                projects: [
                  {
                    projectId: "prj_notif",
                    name: "Notif",
                    lifecycle: "Open",
                    rootWorkspaceId: "ws_notif_root",
                    revision: 0,
                    updatedAt: "2026-12-01T00:00:00.000Z",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url === "/views/responsibility-tree") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  nodes: [
                    {
                      workspaceId: "ws_notif_root",
                      parentWorkspaceId: null,
                      name: "Root",
                      status: "idle",
                      subtreeAttention: { attention: 0, actionRequired: 2 },
                    },
                  ],
                },
                watermark: 1,
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/clarifications")) {
          return new Response(
            JSON.stringify({ ok: true, status: 200, body: { requests: [] } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              value: { entries: [], rows: [], unconsumed: [] },
              watermark: 1,
            },
          }),
          { status: 200 },
        );
      }),
    );

    const client = makeClient();
    window.history.replaceState(null, "", "/p/prj_notif");
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider
              value={{ ...sessionValue, projectId: "prj_notif" }}
            >
              <AppShell
                pageFor={() => (
                  <>
                    <ConversationTab
                      projectId="prj_notif"
                      workspaceId="ws_notif_root"
                    />
                    <NotificationSettingsPanel token="tok_m1e" />
                  </>
                )}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    // AppShell sets (2) badge and ConversationTab with 0 clarifications does NOT overwrite it
    await waitFor(() => expect(document.title).toBe("(2) Arbor"));

    // Unchecking "Tab title unread badge" clears the badge
    const tabBadgeCheckbox = screen.getByLabelText(
      /标签页标题未读角标|Tab title unread badge/,
    );
    fireEvent.click(tabBadgeCheckbox);
    await waitFor(() => expect(document.title).toBe("Arbor"));
  });

  it("refreshes clarification cards live when WS invalidation arrives", async () => {
    const sockets: Array<{
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose: (() => void) | null;
      send: () => void;
      close: () => void;
    }> = [];
    class FakeWS {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = () => {
        this.onmessage?.({
          data: JSON.stringify({
            ok: true,
            status: 200,
            body: { value: {}, watermark: 1 },
          }),
        });
      };
      close = () => undefined;
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeWS);

    let clarificationPhase = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/projects") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                projects: [
                  {
                    projectId: "prj_clr",
                    name: "Clr",
                    lifecycle: "Open",
                    rootWorkspaceId: "ws_clr",
                    revision: 0,
                    updatedAt: "2026-12-01T00:00:00.000Z",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/clarifications")) {
          const requests =
            clarificationPhase === 0
              ? []
              : [
                  {
                    requestId: "clr_live_1",
                    workspaceId: "ws_clr",
                    status: "Pending",
                    createdAt: "2026-12-06T00:00:00.000Z",
                    questions: [
                      {
                        id: "q1",
                        question: "Live clarification question?",
                        multiSelect: false,
                        options: [{ label: "Yes" }, { label: "No" }],
                      },
                    ],
                  },
                ];
          return new Response(
            JSON.stringify({ ok: true, status: 200, body: { requests } }),
            { status: 200 },
          );
        }
        if (url === "/views/responsibility-tree") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  nodes: [
                    {
                      workspaceId: "ws_clr",
                      parentWorkspaceId: null,
                      name: "Root",
                      status: "idle",
                      subtreeAttention: { attention: 0, actionRequired: 0 },
                    },
                  ],
                },
                watermark: 1,
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              value: { entries: [], rows: [], unconsumed: [] },
              watermark: 1,
            },
          }),
          { status: 200 },
        );
      }),
    );

    const { useSession } = await import("../src/session/SessionContext.js");
    function ClrHost() {
      const s = useSession();
      if (s.token === null) {
        queueMicrotask(() => {
          s.setSession("tok", "user:test");
          s.setProjectId("prj_clr");
        });
        return null;
      }
      return <ConversationTab projectId="prj_clr" workspaceId="ws_clr" />;
    }

    window.history.replaceState(null, "", "/p/prj_clr");
    render(
      <ThemeProvider>
        <I18nProvider>
          <AppProviders>
            <ClrHost />
          </AppProviders>
        </I18nProvider>
      </ThemeProvider>,
    );

    await waitFor(() => expect(sockets).toHaveLength(1));
    act(() => sockets[0]?.onopen?.());
    await waitFor(() => expect(screen.getByLabelText("消息")).toBeTruthy());
    expect(screen.queryByText(/Live clarification question\?/)).toBeNull();

    clarificationPhase = 1;
    act(() => {
      sockets[0]?.onmessage?.({
        data: JSON.stringify({
          kind: "invalidate",
          view: "inbox-view",
          watermark: 2,
          projectId: "prj_clr",
          workspaceId: "ws_clr",
        }),
      });
    });
    expect(
      await screen.findByText(/Live clarification question\?/),
    ).toBeTruthy();
  });

  it("isolates component render crashes under inline ErrorBoundary without full-page reload", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let shouldCrash = true;
    function FlakyMessage() {
      if (shouldCrash) throw new Error("malformed artifact payload");
      return <div>Recovered message</div>;
    }

    render(
      <I18nProvider>
        <div>
          <div data-testid="healthy-sibling">Healthy sibling</div>
          <ErrorBoundary variant="inline" resetKey="msg_1">
            <FlakyMessage />
          </ErrorBoundary>
        </div>
      </I18nProvider>,
    );

    expect(screen.getByTestId("healthy-sibling")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重新加载页面" })).toBeNull();

    shouldCrash = false;
    fireEvent.click(screen.getByRole("button", { name: /重试|Retry/ }));
    expect(screen.getByText("Recovered message")).toBeTruthy();
    consoleError.mockRestore();
  });
});
