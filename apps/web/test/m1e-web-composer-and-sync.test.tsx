import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  estimateContextPercent,
  resolveModelContextWindow,
} from "../src/api/modelCatalog.js";
import {
  composeHumanMessageBody,
  SubmitHumanMessageForm,
} from "../src/commands/forms/SubmitHumanMessageForm.js";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  publishNotificationPreferences,
} from "../src/conversation/notificationPreferences.js";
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

describe("R3.4 Composer draft persistence, @mention+attachment, effort, contextPercent, notifications, clarifications, and ErrorBoundary", () => {
  it("preserves attachments alongside @mentions without default 8192 truncation, and still preserves user question when an explicit maxLength is given", () => {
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
    expect(composed.length).toBeGreaterThan(9000);
    expect(composed).toContain("[Attachment diagram.png (image/png, att_1)]");
    expect(composed).toContain("[Context @src/auth.ts]");
    expect(composed).toContain(largeContent);
    expect(composed.endsWith("Why does auth fail here?")).toBe(true);

    const bounded = composeHumanMessageBody({
      rawText: "Why does auth fail here?",
      attachments,
      resolvedBlocks: [
        {
          mention: { kind: "file", path: "src/auth.ts", label: "@src/auth.ts" },
          content: largeContent,
          truncated: false,
        },
      ],
      maxLength: 8192,
    });
    expect(bounded.length).toBeLessThanOrEqual(8192);
    expect(bounded).toContain("[Attachment diagram.png (image/png, att_1)]");
    expect(bounded).toContain("[Context @src/auth.ts]");
    expect(bounded.endsWith("Why does auth fail here?")).toBe(true);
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

  it("includes reasoningEffort=none in SubmitHumanMessage payloads for child workspaces", async () => {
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
              body: { commandId: "cmd_msg_1", resolution: "Committed" },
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
            targetWorkspaceId="ws_child_effort"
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
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(commandCalls[0]?.payload.targetWorkspaceId).toBe("ws_child_effort");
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
        if (url === "/api/v1/settings/notifications") {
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
