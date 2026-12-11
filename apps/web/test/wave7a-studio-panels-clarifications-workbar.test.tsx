import type {
  ClarificationRequestDto,
  TreeViewNode,
} from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioActiveWorkBar } from "../src/studio/StudioActiveWorkBar.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { treeTypical } from "./fixtures/views.js";

const sessionValue: SessionContextValue = {
  token: "tok_wave7a",
  actor: "user:local",
  projectId: "prj_studio",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const wrap = (node: React.ReactNode) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return (
    <ThemeProvider>
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider value={sessionValue}>
            {node}
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>
  );
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Wave 7A — Re-mounted Studio panels, Child Clarifications & ActiveWorkBar", () => {
  it("mounts MCP & Extensions and Memory & Automation panels inside StudioSettingsModal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const body = url.includes("/api/v1/settings/models")
          ? {
              activeDeploymentId: "dep_1",
              deployments: [],
              gitHttpsDomains: [],
            }
          : url.includes("/api/v1/settings/mcp")
            ? { servers: [], discoveredTools: [] }
            : url.includes("/api/v1/settings/plugins")
              ? { plugins: [] }
              : url.includes("/api/v1/settings/hooks")
                ? { hooks: [] }
                : url.includes("/api/v1/settings/memory")
                  ? { entries: [] }
                  : url.includes("/api/v1/settings/routing")
                    ? {
                        roleBindings: {},
                        ollamaBaseUrl: "http://127.0.0.1:11434",
                      }
                    : url.includes("/api/v1/settings/schedules")
                      ? { schedules: [] }
                      : { projects: [] };
        return new Response(JSON.stringify({ ok: true, status: 200, body }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    render(
      wrap(
        <StudioSettingsModal
          open={true}
          onOpenChange={vi.fn()}
          projectId="prj_studio"
          workspaceId="ws_018f6a2e-0000-7000-8000-000000000001"
        />,
      ),
    );

    const extNav = screen.getByRole("button", { name: "MCP 与扩展" });
    fireEvent.click(extNav);
    expect(await screen.findByText(/MCP 服务 \(0\)/)).toBeTruthy();
    expect(screen.getByText(/生命周期拦截钩子 \(0\)/)).toBeTruthy();

    const autoNav = screen.getByRole("button", { name: "记忆与自动化" });
    fireEvent.click(autoNav);
    expect(await screen.findByText(/项目长期记忆 \(0\)/)).toBeTruthy();
    expect(screen.getByText("分角色模型指派")).toBeTruthy();
  });

  it("aggregates pending child workspace clarifications in StudioTriageInbox and submits answers", async () => {
    const childWs = treeTypical.nodes[1] as TreeViewNode;
    const pendingReq: ClarificationRequestDto = {
      requestId: "clr_child_1",
      workspaceId: childWs.workspaceId,
      status: "Pending",
      createdAt: "2026-12-09T12:00:00.000Z",
      questions: [
        {
          id: "q1",
          question: "选择数据库迁移方式？",
          multiSelect: false,
          options: [
            { label: "增量迁移", recommended: true },
            { label: "重建表结构", recommended: false },
          ],
        },
      ],
    };

    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/clarifications/clr_child_1/answer")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { ...pendingReq, status: "Answered" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/clarifications")) {
        const isChild = url.includes(encodeURIComponent(childWs.workspaceId));
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { requests: isChild ? [pendingReq] : [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const value = url.includes("attention")
        ? { rows: [] }
        : url.includes("verification")
          ? { criteriaResults: [], evidenceRefs: [] }
          : { unconsumed: [] };
      void init;
      return new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          body: { value, watermark: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      wrap(
        <StudioTriageInbox
          projectId="prj_studio"
          workspaces={treeTypical.nodes}
          onDiveWorkspace={vi.fn()}
        />,
      ),
    );

    expect(await screen.findByText("待确认澄清")).toBeTruthy();
    expect(screen.getByText(/选择数据库迁移方式？/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "增量迁移" }));
    fireEvent.click(screen.getByRole("button", { name: "提交回复" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, reqInit]) =>
            String(u) ===
              `/api/v1/workspaces/${encodeURIComponent(childWs.workspaceId)}/clarifications/clr_child_1/answer` &&
            typeof (reqInit as RequestInit | undefined)?.body === "string" &&
            String((reqInit as RequestInit).body).includes("answers"),
        ),
      ).toBe(true);
    });
  });

  it("renders StudioActiveWorkBar with live WorkEpisode SSE tool stream, verification CTA, and expandable WorkPlanCard", async () => {
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'id: 1\ndata: {"type":"tool-started","executionId":"exe_work_7a","providerTurnId":"ptn_1","attemptNo":0,"callRef":"c1","toolName":"shell","summary":"pnpm test"}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'id: 2\ndata: {"type":"tool-finished","executionId":"exe_work_7a","providerTurnId":"ptn_1","attemptNo":0,"callRef":"c1","toolName":"shell","ok":true,"durationMs":42}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'id: 3\ndata: {"type":"settled","executionId":"exe_work_7a"}\n\n',
          ),
        );
        controller.close();
      },
    });

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === "/conversation-progress/executions/exe_work_7a") {
          return new Response(sseStream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.includes("/permission-mode")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: "ws_1",
                permissionMode: "Plan",
                effectiveMode: "Plan",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/views/current-work")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  workId: "wrk_7a",
                  objective: "构建 Wave 7A 实时状态条",
                  status: "Open",
                  revision: 3,
                  activeExecution: {
                    executionId: "exe_work_7a",
                    admittedAt: "2026-12-09T12:00:00.000Z",
                  },
                  plan: {
                    workId: "wrk_7a",
                    targetWorkRevision: 3,
                    revision: 1,
                    updatedAt: "2026-12-09T12:01:00.000Z",
                    items: [
                      {
                        itemId: "p1",
                        text: "补充状态条组件",
                        status: "Completed",
                      },
                      {
                        itemId: "p2",
                        text: "挂载计划卡片",
                        status: "InProgress",
                      },
                    ],
                  },
                },
                watermark: 1,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/views/verification")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  verificationId: "ver_7a",
                  targetWorkRevision: 3,
                  verdict: "Pass",
                  criteriaResults: [],
                  evidenceRefs: [],
                },
                watermark: 1,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: null, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const onOpenInspector = vi.fn();
    render(
      wrap(
        <StudioActiveWorkBar
          projectId="prj_studio"
          workspaceId="ws_1"
          treeCurrentWork={{
            workId: "wrk_7a" as never,
            objective: "构建 Wave 7A 实时状态条",
            status: "Open",
            revision: 3 as never,
            activeExecution: {
              executionId: "exe_work_7a" as never,
              admittedAt: "2026-12-09T12:00:00.000Z",
            },
          }}
          isConversationStreaming={false}
          onOpenInspector={onOpenInspector}
        />,
      ),
    );

    expect(await screen.findByText("验证通过 · 待验收")).toBeTruthy();
    expect(await screen.findByText(/调用 shell/)).toBeTruthy();
    expect(await screen.findByText("补充状态条组件")).toBeTruthy();
    expect(screen.getByText("计划 1/2")).toBeTruthy();

    const acceptBtn = screen.getByRole("button", { name: "确认验收" });
    fireEvent.click(acceptBtn);
    expect(onOpenInspector).toHaveBeenCalledTimes(1);

    // When conversation stream is active, duplicate execution SSE stream must not be opened
    cleanup();
    requestedUrls.length = 0;
    render(
      wrap(
        <StudioActiveWorkBar
          projectId="prj_studio"
          workspaceId="ws_1"
          treeCurrentWork={{
            workId: "wrk_7a" as never,
            objective: "构建 Wave 7A 实时状态条",
            status: "Open",
            revision: 3 as never,
            activeExecution: {
              executionId: "exe_work_7a" as never,
              admittedAt: "2026-12-09T12:00:00.000Z",
            },
          }}
          isConversationStreaming={true}
        />,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("studio-active-work-bar")).toBeTruthy(),
    );
    expect(
      requestedUrls.some((u) =>
        u.includes("/conversation-progress/executions/exe_work_7a"),
      ),
    ).toBe(false);
  });
});
