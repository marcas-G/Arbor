import type { TranscriptRes } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspacePage } from "../src/pages/workspace/WorkspacePage.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import {
  currentWorkTypical,
  detailTypical,
  transcriptTypical,
} from "./fixtures/views.js";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly computeItemKey: (index: number, item: unknown) => string;
    readonly itemContent: (index: number, item: unknown) => React.ReactNode;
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

const id = (value: string): never => value as never;

const rootTree = {
  nodes: [
    {
      workspaceId: id("ws_1"),
      parentWorkspaceId: null,
      name: "根工作区",
      status: id("idle"),
      subtreeAttention: { attention: 0, actionRequired: 0 },
    },
  ],
} as never;

type Responder = () => Response | Promise<Response>;

const okValue = (dto: unknown): Response =>
  new Response(
    JSON.stringify({
      ok: true,
      status: 200,
      body: { value: dto, watermark: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const committed = (): Response =>
  new Response(
    JSON.stringify({
      ok: true,
      status: 200,
      body: { commandId: "cmd_server_1", resolution: "Committed" },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

type Envelope = Record<string, unknown>;

const installFetch = (config: {
  readonly tree: unknown;
  readonly transcriptResponses: ReadonlyArray<Responder>;
  readonly commandResponses?: ReadonlyArray<Responder>;
}): { readonly commandCalls: ReadonlyArray<Envelope> } => {
  const commandCalls: Envelope[] = [];
  let transcriptCalls = 0;
  let commandCallsMade = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { readonly body?: unknown }) => {
      const url = String(input);
      if (url === "/commands") {
        const envelope = JSON.parse(String(init?.body)) as Envelope;
        commandCalls.push(envelope);
        const responder =
          config.commandResponses?.[commandCallsMade] ?? committed;
        commandCallsMade += 1;
        return responder();
      }
      const view = url.split("/views/")[1] ?? "";
      if (view.startsWith("responsibility-tree")) return okValue(config.tree);
      if (view.startsWith("workspace-detail")) return okValue(detailTypical);
      if (view.startsWith("current-work")) return okValue(currentWorkTypical);
      if (view.startsWith("transcript")) {
        const responder =
          config.transcriptResponses[
            Math.min(transcriptCalls, config.transcriptResponses.length - 1)
          ];
        transcriptCalls += 1;
        return responder === undefined
          ? okValue(transcriptTypical)
          : responder();
      }
      return okValue(null);
    }),
  );
  return { commandCalls };
};

const sessionValue: SessionContextValue = {
  token: "tok",
  actor: "user:test",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const renderConversation = () => {
  window.history.replaceState(null, "", "/p/prj_1/workspace/ws_1/conversation");
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={sessionValue}>
        <WorkspacePage
          route={{
            name: "workspace",
            projectId: "prj_1",
            workspaceId: "ws_1",
            tab: "conversation",
          }}
        />
      </SessionContext.Provider>
    </QueryClientProvider>,
  );
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("conversation tab — inline diagnostics, traces, stop retry, and turn actions", () => {
  it("renders NeedsAttention and RetryScheduled as concise 1-line inline status with real diagnostics, inline Retry, and zero internal enum leakage", async () => {
    const harness = installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_attention_diag",
                body: "请继续",
                occurredAt: "2026-09-23T10:00:00.000Z",
                responseStatus: {
                  state: "NeedsAttention",
                  revision: 4,
                  reason: "RetryBudgetExhausted",
                  canResume: true,
                  diagnostic: {
                    providerErrorKind: "ProviderUnavailable",
                    safeDiagnostic: "overloaded",
                    httpStatus: 503,
                    modelRef: "gpt-5",
                    providerAttempts: 6,
                  },
                },
              },
              {
                kind: "HumanConversationTurn",
                messageId: "msg_attention_bare",
                body: "无额外诊断的失败",
                occurredAt: "2026-09-23T10:00:15.000Z",
                responseStatus: {
                  state: "NeedsAttention",
                  revision: 2,
                  reason: "RetryBudgetExhausted",
                  canResume: true,
                },
              },
              {
                kind: "HumanConversationTurn",
                messageId: "msg_retry_scheduled",
                body: "请稍后继续",
                occurredAt: "2026-09-23T10:00:30.000Z",
                responseStatus: {
                  state: "RetryScheduled",
                  revision: 2,
                  nextEligibleAt: "2026-09-23T10:05:00.000Z",
                  safeReason: "rate_limit_exceeded",
                },
              },
              {
                kind: "HumanConversationTurn",
                messageId: "msg_cancelled",
                body: "停止这次回复",
                occurredAt: "2026-09-23T10:01:00.000Z",
                responseStatus: {
                  state: "Cancelled",
                  revision: 3,
                  reason: "HumanCancelled",
                },
              },
            ],
          } satisfies TranscriptRes),
      ],
    });
    renderConversation();
    await waitFor(() =>
      expect(screen.getByText("模型服务暂不可用 (HTTP 503)")).toBeTruthy(),
    );
    expect(screen.getByText("模型服务暂不可用")).toBeTruthy();
    expect(screen.getByText("触发限流，即将自动重试")).toBeTruthy();
    expect(screen.queryByText(/RetryBudgetExhausted/)).toBeNull();
    expect(screen.queryByText("报错码")).toBeNull();
    expect(screen.queryByText("技术详情")).toBeNull();
    expect(screen.queryByText(/自动重试已经停止/)).toBeNull();
    expect(screen.queryByRole("button", { name: "停止本次回复" })).toBeNull();

    const detailToggles = screen.getAllByRole("button", { name: "详情" });
    expect(detailToggles).toHaveLength(2);
    fireEvent.click(detailToggles[0] as HTMLElement);
    expect(
      screen.getByText(/模型 gpt-5 · HTTP 503 · 原因 overloaded · 已尝试 6 次/),
    ).toBeTruthy();

    const retryButtons = screen.getAllByRole("button", { name: "重试" });
    expect(retryButtons).toHaveLength(2);
    fireEvent.click(retryButtons[0] as HTMLElement);
    await waitFor(() => expect(harness.commandCalls).toHaveLength(1));
    expect(harness.commandCalls[0]?.commandType).toBe(
      "ResumeConversationResponse",
    );
    expect(harness.commandCalls[0]?.payload).toEqual({
      messageId: "msg_attention_diag",
      expectedJobRevision: 4,
    });
  });

  it("renders settled assistant reasoning chain-of-thought and tool calls collapsed by default and unfolds cleanly on click", async () => {
    installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_trace_1",
                body: "帮我检查项目入口并跑一下测试",
                occurredAt: "2026-09-23T10:05:00.000Z",
                responseStatus: {
                  state: "Answered",
                  revision: 2,
                  executionId: "exe_trace_1",
                },
              },
              {
                kind: "AssistantConversationTurn",
                executionId: "exe_trace_1",
                messageId: "msg_trace_1",
                body: "我已检查入口文件并完成了测试校验。",
                occurredAt: "2026-09-23T10:05:06.000Z",
                trace: {
                  hasReasoning: true,
                  reasoningText:
                    "先读取 apps/web/src/main.tsx 确认入口挂载，再执行单测。",
                  reasoningDurationMs: 2400,
                  toolCalls: [
                    {
                      callId: "call_1",
                      toolName: "read_file",
                      status: "done",
                      summary: "apps/web/src/main.tsx",
                      argumentsPreview:
                        '{\n  "path": "apps/web/src/main.tsx"\n}',
                      durationMs: 18,
                    },
                    {
                      callId: "call_2",
                      toolName: "shell",
                      status: "done",
                      summary: "pnpm test",
                      argumentsPreview: '{\n  "command": "pnpm test"\n}',
                      durationMs: 1420,
                    },
                  ],
                },
              },
            ],
          } satisfies TranscriptRes),
      ],
    });
    renderConversation();
    const traceToggle = await screen.findByRole("button", {
      name: /已思考 2\.4s · 调用 2 个工具 \(read_file, shell\)/,
    });
    expect(traceToggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByText(
        "先读取 apps/web/src/main.tsx 确认入口挂载，再执行单测。",
      ),
    ).toBeNull();

    fireEvent.click(traceToggle);
    expect(traceToggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByText(
        "先读取 apps/web/src/main.tsx 确认入口挂载，再执行单测。",
      ),
    ).toBeTruthy();
    expect(screen.getByText("apps/web/src/main.tsx")).toBeTruthy();
    expect(screen.getByText("pnpm test")).toBeTruthy();
  });

  it("submits StopExecution from the composer Stop button when Running and retries on network failure", async () => {
    const harness = installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_stop_retry",
                body: "正在运行的消息",
                occurredAt: "2026-09-23T10:00:00.000Z",
                responseStatus: {
                  state: "Running",
                  revision: 4,
                  executionId: "exe_running_stop",
                  attemptNo: 0,
                },
              },
            ],
          } satisfies TranscriptRes),
      ],
      commandResponses: [() => Promise.reject(new Error("offline")), committed],
    });
    renderConversation();
    await waitFor(() =>
      expect(screen.getByText("正在运行的消息")).toBeTruthy(),
    );
    const composerForm = screen
      .getByLabelText(/消息/)
      .closest("form") as HTMLElement;
    const stopButton = Array.from(composerForm.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("停止"),
    );
    expect(stopButton).toBeTruthy();
    fireEvent.click(stopButton as HTMLElement);
    const retry = await screen.findByRole(
      "button",
      { name: "重试原请求" },
      { timeout: 1500 },
    );
    fireEvent.click(retry);
    await waitFor(() => expect(harness.commandCalls).toHaveLength(2));
    expect(harness.commandCalls[1]?.commandId).toBe(
      harness.commandCalls[0]?.commandId,
    );
    expect(harness.commandCalls[1]?.payload).toEqual({
      executionId: "exe_running_stop",
    });
    expect(
      Object.keys(harness.commandCalls[1]?.payload as Record<string, unknown>),
    ).toEqual(["executionId"]);
    expect(harness.commandCalls[1]?.commandType).toBe("StopExecution");
  });

  it("submits CancelConversationResponse from the composer Stop button when Queued", async () => {
    const harness = installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_queued_stop",
                body: "排队中的消息",
                occurredAt: "2026-09-23T10:00:00.000Z",
                responseStatus: {
                  state: "Queued",
                  revision: 2,
                },
              },
            ],
          } satisfies TranscriptRes),
      ],
      commandResponses: [committed],
    });
    renderConversation();
    await waitFor(() => expect(screen.getByText("排队中的消息")).toBeTruthy());
    const composerForm = screen
      .getByLabelText(/消息/)
      .closest("form") as HTMLElement;
    const stopButton = Array.from(composerForm.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("停止"),
    );
    expect(stopButton).toBeTruthy();
    fireEvent.click(stopButton as HTMLElement);
    await waitFor(() => expect(harness.commandCalls).toHaveLength(1));
    expect(harness.commandCalls[0]?.commandType).toBe(
      "CancelConversationResponse",
    );
    expect(harness.commandCalls[0]?.payload).toEqual({
      messageId: "msg_queued_stop",
      expectedJobRevision: 2,
    });
  });

  it("surfaces inline ResumeConversationResponse TerminalRejected errors in ResponseStatusPanel", async () => {
    installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_resume_fail",
                body: "需要重试的消息",
                occurredAt: "2026-09-23T10:00:00.000Z",
                responseStatus: {
                  state: "NeedsAttention",
                  revision: 3,
                  reason: "RetryBudgetExhausted",
                  canResume: true,
                },
              },
            ],
          } satisfies TranscriptRes),
      ],
      commandResponses: [
        () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                commandId: "cmd_resume_rejected",
                resolution: "TerminalRejected",
                rejection: "AuthorityDenied",
                rejectionReason: "provider credentials are still missing",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ],
    });
    renderConversation();
    await waitFor(() =>
      expect(screen.getByText("需要重试的消息")).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(
        screen.getByText("provider credentials are still missing"),
      ).toBeTruthy(),
    );
  });

  it("supports message Edit/Quote actions, clean attachment/context pills, and ArrowUp prompt history recall", async () => {
    installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_rich_human",
                body: "[Attachment screen.png (image/png, att_1)]\n\n[Context @src/App.tsx]\nexport const App = () => null;\n\n请帮我检查这个组件",
                occurredAt: "2026-09-23T10:10:00.000Z",
                responseStatus: {
                  state: "Answered",
                  revision: 2,
                  executionId: "exe_rich_1",
                },
              },
              {
                kind: "AssistantConversationTurn",
                executionId: "exe_rich_1",
                messageId: "msg_rich_human",
                body: "该组件目前返回空节点，可以按需补充布局。",
                occurredAt: "2026-09-23T10:10:03.000Z",
              },
            ],
          } satisfies TranscriptRes),
      ],
    });
    renderConversation();
    await waitFor(() =>
      expect(screen.getByText("请帮我检查这个组件")).toBeTruthy(),
    );
    expect(screen.getByText("screen.png")).toBeTruthy();
    expect(screen.getByText("@src/App.tsx")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重新编辑" }));
    const composer = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(composer.value).toBe("请帮我检查这个组件");

    fireEvent.click(screen.getByRole("button", { name: "引用追问" }));
    expect(composer.value).toContain("> 该组件目前返回空节点");

    fireEvent.change(composer, { target: { value: "历史提问第一条" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(composer.value).toBe(""));
    fireEvent.keyDown(composer, { key: "ArrowUp" });
    expect(composer.value).toBe("历史提问第一条");
  });

  it("renders safeDiagnostic inline for NeedsAttention and RetryScheduled turns", async () => {
    installFetch({
      tree: rootTree,
      transcriptResponses: [
        () =>
          okValue({
            entries: [
              {
                kind: "HumanConversationTurn",
                messageId: "msg_diag_attention",
                body: "诊断测试 1",
                occurredAt: "2026-09-23T10:00:00.000Z",
                responseStatus: {
                  state: "NeedsAttention",
                  revision: 2,
                  reason: "AuthenticationFailed",
                  canResume: true,
                  safeDiagnostic:
                    "HTTP 401 · AuthenticationFailed · upstream_authentication_required",
                },
              },
              {
                kind: "HumanConversationTurn",
                messageId: "msg_diag_retry",
                body: "诊断测试 2",
                occurredAt: "2026-09-23T10:01:00.000Z",
                responseStatus: {
                  state: "RetryScheduled",
                  revision: 1,
                  nextEligibleAt: "2026-09-23T10:02:00.000Z",
                  safeReason: "Provider 暂时不可用",
                  safeDiagnostic: "HTTP 503 · ProviderUnavailable",
                },
              },
            ],
          } satisfies TranscriptRes),
      ],
    });
    renderConversation();
    const diagnostics = await screen.findAllByTestId(
      "conversation-safe-diagnostic",
      {},
      { timeout: 5000 },
    );
    expect(diagnostics.map((el) => el.textContent)).toEqual([
      "HTTP 401 · AuthenticationFailed · upstream_authentication_required",
      "HTTP 503 · ProviderUnavailable",
    ]);
  });
});
