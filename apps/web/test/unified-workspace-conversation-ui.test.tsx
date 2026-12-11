import type { TreeViewNode } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { MessageRow } from "../src/pages/workspace/ConversationMessageRow.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { deriveWorkspaceDotState } from "../src/studio/StudioStatusDot.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { TranscriptView } from "../src/views/TranscriptView.js";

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
  token: "tok_unified",
  actor: "user:local",
  projectId: "prj_unified",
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

const wrap = (node: ReactNode, client = makeClient()) => (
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

const rootNode: TreeViewNode = {
  workspaceId: "ws_root_unified" as never,
  parentWorkspaceId: null,
  name: "平台主工作区",
  status: "idle",
  isExecuting: false,
  subtreeAttention: { attention: 0, actionRequired: 0 },
};

const childNodeOpenWork: TreeViewNode = {
  workspaceId: "ws_child_unified" as never,
  parentWorkspaceId: "ws_root_unified" as never,
  name: "后端子工作区",
  status: "executing",
  isExecuting: true,
  currentWork: {
    workId: "wrk_legacy_open" as never,
    objective: "旧任务标题不应劫持输入框",
    status: "Open",
    revision: 2 as never,
  },
  subtreeAttention: { attention: 0, actionRequired: 0 },
};

const childNodeNoWork: TreeViewNode = {
  workspaceId: "ws_child_clean" as never,
  parentWorkspaceId: "ws_root_unified" as never,
  name: "前端子工作区",
  status: "idle",
  isExecuting: false,
  subtreeAttention: { attention: 0, actionRequired: 0 },
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Unified Workspace Conversation Execution UI", () => {
  it("child workspace composer always dispatches SubmitHumanMessage (never SteerWork) with no active-work bars even when Open Work exists", async () => {
    const commandCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          commandCalls.push(parsed);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: parsed.commandId, resolution: "Committed" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("responsibility-tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: { nodes: [rootNode, childNodeOpenWork] },
                watermark: 1,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("transcript")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { value: { entries: [] }, watermark: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              requests: [],
              value: { unconsumed: [] },
              watermark: 1,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrap(
        <ConversationTab
          projectId="prj_unified"
          workspaceId={childNodeOpenWork.workspaceId}
          flush
        />,
      ),
    );

    const textarea = await screen.findByLabelText("消息");
    expect(screen.queryByTestId("studio-active-work-bar")).toBeNull();
    expect(screen.queryByTestId("composer-active-work-bar")).toBeNull();
    expect(screen.queryByText("旧任务标题不应劫持输入框")).toBeNull();

    fireEvent.change(textarea, {
      target: { value: "请直接更新子工作区 API 处理逻辑" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(commandCalls[0]?.payload).toMatchObject({
      targetWorkspaceId: childNodeOpenWork.workspaceId,
      bodyRef: "请直接更新子工作区 API 处理逻辑",
    });
  });

  it("renders ParentWorkspace badge and suppresses Edit prompt on MessageRow and TranscriptView", () => {
    render(
      wrap(
        <>
          <MessageRow
            workspaceId="ws_child_unified"
            canInteract={true}
            message={{
              key: "h:msg_parent_1",
              role: "human",
              messageId: "msg_parent_1",
              body: "请补全健康检查路由与单测",
              occurredAt: "2026-12-11T01:00:00.000Z",
              senderKind: "ParentWorkspace",
              senderLabel: "平台主工作区",
            }}
          />
          <MessageRow
            workspaceId="ws_child_unified"
            canInteract={true}
            message={{
              key: "h:msg_human_1",
              role: "human",
              messageId: "msg_human_1",
              body: "人工直接补充说明",
              occurredAt: "2026-12-11T01:01:00.000Z",
              senderKind: "Human",
            }}
          />
          <TranscriptView
            res={{
              entries: [
                {
                  kind: "HumanConversationTurn",
                  messageId: "msg_parent_t1",
                  body: "来自父工作区的委派说明",
                  occurredAt: "2026-12-11T01:02:00.000Z",
                  senderKind: "ParentWorkspace",
                  senderLabel: "平台主工作区",
                },
              ],
            }}
          />
        </>,
      ),
    );

    const parentBadges = screen.getAllByText("父工作区 · 平台主工作区");
    expect(parentBadges).toHaveLength(2);
    // Only the human-originated MessageRow exposes "重新编辑", not the ParentWorkspace turn
    expect(screen.getAllByRole("button", { name: "重新编辑" })).toHaveLength(1);
  });

  it("SideRail and StudioStatusDot show running state when node.isExecuting is true without currentWork", () => {
    expect(
      deriveWorkspaceDotState({
        status: "idle",
        currentWorkStatus: "Completed",
        activeExecutionPresent: true,
        actionRequired: 0,
        attention: 1,
      }),
    ).toBe("running");
    expect(
      deriveWorkspaceDotState({
        status: "idle",
        activeExecutionPresent: true,
        actionRequired: 1,
        attention: 0,
      }),
    ).toBe("action-required");
    expect(
      deriveWorkspaceDotState({
        status: "retired",
        activeExecutionPresent: true,
        actionRequired: 0,
        attention: 0,
      }),
    ).toBe("idle");

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, status: 200, body: { projects: [] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const executingRootWithoutWork: TreeViewNode = {
      ...rootNode,
      status: "idle",
      isExecuting: true,
      currentWork: undefined,
    };

    const client = makeClient();
    client.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_unified" }],
      { nodes: [executingRootWithoutWork, childNodeNoWork] },
    );

    const { container } = render(
      wrap(
        <StudioProvider projectScopeKey="prj_unified">
          <SideRail
            route={{ name: "workbench", projectId: "prj_unified" }}
            onOpenProjects={vi.fn()}
          />
        </StudioProvider>,
        client,
      ),
    );

    expect(screen.getByText("运行中")).toBeTruthy();
    expect(screen.queryByText("空闲")).toBeNull();
    const runningDot = container.querySelector('[data-dot-state="running"]');
    expect(runningDot).not.toBeNull();
  });

  it("StudioInspector Diff, Merge-to-Parent (OutOfScope -> confirm), and Verify tabs work with currentWork=undefined", async () => {
    const submittedCommands: Array<Record<string, unknown>> = [];
    const mergeCalls: Array<{
      readonly url: string;
      readonly body: Record<string, unknown>;
    }> = [];
    const verifyCalls: Array<{
      readonly method: string;
      readonly body?: Record<string, unknown>;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/commands") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          submittedCommands.push(parsed);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: parsed.commandId, resolution: "Committed" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/merge-staging")) {
          return new Response(
            JSON.stringify({ staged: false, files: [], unresolvedPaths: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/merge-to-parent")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          mergeCalls.push({ url, body });
          const resBody =
            body.allowOutOfScope === true
              ? {
                  status: "Merged",
                  changedPaths: ["src/child.ts", "shared/extra.ts"],
                  outOfScopePaths: ["shared/extra.ts"],
                  stagedConflictPaths: [],
                }
              : {
                  status: "OutOfScope",
                  changedPaths: ["src/child.ts", "shared/extra.ts"],
                  outOfScopePaths: ["shared/extra.ts"],
                  stagedConflictPaths: [],
                };
          return new Response(
            JSON.stringify({ ok: true, status: 200, body: resBody }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/verify")) {
          if (method === "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<
              string,
              unknown
            >;
            verifyCalls.push({ method, body });
            return new Response(
              JSON.stringify({
                ok: true,
                status: 200,
                body: {
                  workspaceId: childNodeNoWork.workspaceId,
                  status: "Pass",
                  command: body.command ?? null,
                  exitCode: 0,
                  summary: "Verification passed cleanly.",
                  output: "All 12 tests passed.",
                  changedPaths: ["src/child.ts"],
                  checkedAt: "2026-12-11T01:10:00.000Z",
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          verifyCalls.push({ method });
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: childNodeNoWork.workspaceId,
                status: "Unknown",
                command: null,
                exitCode: null,
                summary: "No verification has been run for this workspace yet.",
                output: "",
                changedPaths: [],
                checkedAt: null,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: childNodeNoWork.workspaceId,
                revision: 1,
                baseRevision: 1,
                truncated: false,
                files: [
                  {
                    path: "src/child.ts",
                    status: "Modified",
                    unifiedDiff:
                      "--- a/src/child.ts\n+++ b/src/child.ts\n@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
                    truncated: false,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: { rows: [] }, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrap(
        <StudioInspector
          projectId="prj_unified"
          node={childNodeNoWork}
          onClose={vi.fn()}
        />,
      ),
    );

    // No header steer button and no "无当前工作" empty gate
    expect(screen.queryByRole("button", { name: "纠偏" })).toBeNull();
    expect(screen.queryByText("无当前工作")).toBeNull();

    // Diff tab loads via workspace diff endpoint and sends inline comments as SubmitHumanMessage
    const lineBtn = await screen.findByRole("button", {
      name: "在第 2 行添加批注",
    });
    fireEvent.click(lineBtn);
    fireEvent.change(screen.getByPlaceholderText("输入行级修改意见..."), {
      target: { value: "Add unit test for b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    fireEvent.click(screen.getByRole("button", { name: "发送到对话" }));
    await waitFor(() => expect(submittedCommands).toHaveLength(1));
    expect(submittedCommands[0]?.commandType).toBe("SubmitHumanMessage");
    expect(submittedCommands[0]?.payload).toMatchObject({
      targetWorkspaceId: childNodeNoWork.workspaceId,
      bodyRef: "- src/child.ts#L2: Add unit test for b",
    });

    // Child Merge-to-Parent triggers POST /api/v1/workspaces/:id/merge-to-parent
    fireEvent.click(screen.getByRole("button", { name: "合并到父工作区" }));
    expect(
      await screen.findByRole("button", { name: "确认合并越界改动" }),
    ).toBeTruthy();
    expect(mergeCalls[0]?.url).toBe(
      `/api/v1/workspaces/${childNodeNoWork.workspaceId}/merge-to-parent`,
    );
    expect(mergeCalls[0]?.body).toEqual({});

    fireEvent.click(screen.getByRole("button", { name: "确认合并越界改动" }));
    expect(
      await screen.findByText("已将 2 个文件的改动合并到父工作区。"),
    ).toBeTruthy();
    expect(mergeCalls[1]?.body).toEqual({ allowOutOfScope: true });

    // Verify tab works with currentWork=undefined and executes POST /verify
    fireEvent.click(screen.getByRole("button", { name: "验证" }));
    expect(
      await screen.findByText("当前工作区尚未运行独立验证。"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "自定义命令" }));
    fireEvent.change(screen.getByLabelText("验证命令（可选）"), {
      target: { value: "pnpm test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "运行命令验证" }));
    expect(
      await screen.findByText("Verification passed cleanly."),
    ).toBeTruthy();
    expect(verifyCalls.some((c) => c.method === "GET")).toBe(true);
    expect(
      verifyCalls.some(
        (c) =>
          c.method === "POST" &&
          c.body?.mode === "command" &&
          c.body?.command === "pnpm test",
      ),
    ).toBe(true);
  });

  it("mounts MergeStagingPanel when child Merge-to-Parent returns Staged conflicts", async () => {
    let stagedActive = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/merge-to-parent")) {
          stagedActive = true;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                status: "Staged",
                changedPaths: ["src/conflict.ts"],
                outOfScopePaths: [],
                stagedConflictPaths: ["src/conflict.ts"],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/merge-staging")) {
          return new Response(
            JSON.stringify(
              stagedActive
                ? {
                    staged: true,
                    files: [
                      { path: "src/conflict.ts", hasConflictMarkers: true },
                    ],
                    unresolvedPaths: ["src/conflict.ts"],
                  }
                : { staged: false, files: [], unresolvedPaths: [] },
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: childNodeNoWork.workspaceId,
                revision: 1,
                baseRevision: 1,
                truncated: false,
                files: [
                  {
                    path: "src/conflict.ts",
                    status: "Modified",
                    unifiedDiff:
                      "--- a/src/conflict.ts\n+++ b/src/conflict.ts\n@@ -1 +1 @@\n-old\n+new\n",
                    truncated: false,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: { rows: [] }, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrap(
        <StudioInspector
          projectId="prj_unified"
          node={childNodeNoWork}
          onClose={vi.fn()}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "合并到父工作区" }));
    expect(
      await screen.findByText("检测到 1 个冲突文件，已进入隔离合并暂存区。"),
    ).toBeTruthy();
    const stagingPanel = await screen.findByTestId("merge-staging-panel");
    expect(stagingPanel).toBeTruthy();
    expect(within(stagingPanel).getByText("src/conflict.ts")).toBeTruthy();
  });
});
