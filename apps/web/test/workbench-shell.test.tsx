import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WORKBENCH_LAYOUT,
  parseWorkbenchLayout,
  RootWorkbenchPage,
  WORKBENCH_LAYOUT_KEY,
} from "../src/pages/workbench/RootWorkbenchPage.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { transcriptTypical, treeTypical } from "./fixtures/views.js";

// jsdom has no layout — Virtuoso renders zero items. Flat-render mock.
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

const route = { name: "workbench", projectId: "prj_workbench" } as const;

const session = {
  token: "tok",
  actor: "human:test",
  projectId: route.projectId,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const renderWorkbench = () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <RootWorkbenchPage route={route} />
      </SessionContext.Provider>
    </QueryClientProvider>,
  );
};

const installTree = (tree = treeTypical) => {
  const commandCalls: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { readonly body?: unknown }) => {
      const url = String(input);
      if (url === "/commands") {
        commandCalls.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { commandId: "cmd_1", resolution: "Committed" },
          }),
          { status: 200 },
        );
      }
      const value = url.includes("/transcript") ? transcriptTypical : tree;
      return new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          body: { value, watermark: 1 },
        }),
        { status: 200 },
      );
    }),
  );
  return commandCalls;
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("D3 Root Workbench shell", () => {
  it("uses the responsibility-tree view for real read-only Workbench context", async () => {
    installTree();
    renderWorkbench();
    expect(screen.getByRole("heading", { name: "工作台" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "工作区" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "对话" })).toBeTruthy();
    expect(
      await screen.findByText("平台根工作区", {}, { timeout: 5000 }),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("前端渲染"));
    expect(screen.getByText("查看工作")).toBeTruthy();
    expect(location.pathname).toBe("/");
  });

  it("keeps project-level overview separate from responsibility-tree nodes", async () => {
    installTree();
    renderWorkbench();
    expect(
      await screen.findByLabelText("项目概览", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByText("工作区数量")).toBeTruthy();
    expect(screen.getByText("正在运行")).toBeTruthy();
    expect(screen.getByText("需要关注")).toBeTruthy();
    expect(screen.getByText("主工作区：平台根工作区")).toBeTruthy();
  });

  it("navigates to attention and queue when overview counters are clicked", async () => {
    installTree();
    renderWorkbench();
    const overview = await screen.findByLabelText(
      "项目概览",
      {},
      { timeout: 5000 },
    );
    fireEvent.click(within(overview).getByRole("button", { name: /需要关注/ }));
    expect(location.pathname).toBe("/p/prj_workbench/attention");
    window.history.replaceState(null, "", "/");
    fireEvent.click(within(overview).getByRole("button", { name: /需要处理/ }));
    expect(location.pathname).toBe("/p/prj_workbench/queue");
  });

  it("counts active runs rather than open work that is waiting", async () => {
    const root = treeTypical.nodes[0];
    const child = treeTypical.nodes[1];
    if (
      root === undefined ||
      child === undefined ||
      root.currentWork === undefined
    )
      throw new Error("missing tree fixture");
    installTree({
      nodes: [
        root,
        {
          ...child,
          currentWork: { ...root.currentWork, activeExecution: undefined },
        },
      ],
    });
    renderWorkbench();
    const overview = await screen.findByLabelText(
      "项目概览",
      {},
      { timeout: 5000 },
    );
    const metric = within(overview).getByText("正在运行").parentElement;
    expect(metric?.textContent).toBe("正在运行1");
  });

  it("keeps the composer bound to the unique root when tree inspection changes", async () => {
    const root = treeTypical.nodes[0];
    if (root === undefined) throw new Error("missing root fixture");
    const commandCalls = installTree({
      nodes: [
        { ...root, currentWork: undefined },
        ...treeTypical.nodes.slice(1),
      ],
    });
    renderWorkbench();
    await screen.findByText("turn#12 请求评审", {}, { timeout: 5000 });
    fireEvent.click(screen.getByText("前端渲染"));
    fireEvent.change(screen.getByLabelText("消息"), {
      target: { value: "根工作区消息" },
    });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    const payload = commandCalls[0]?.payload as Record<string, unknown>;
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(payload.targetWorkspaceId).toBe(
      "ws_018f6a2e-0000-7000-8000-000000000001",
    );
  });

  it("keeps unified SubmitHumanMessage bound to the unique root even when open work exists and tree inspection changes", async () => {
    const root = treeTypical.nodes[0];
    if (root?.currentWork === undefined)
      throw new Error("missing root open work fixture");
    const commandCalls = installTree();
    renderWorkbench();
    await screen.findByText("turn#12 请求评审", {}, { timeout: 5000 });
    expect(screen.queryByTestId("studio-active-work-bar")).toBeNull();
    expect(screen.queryByTestId("composer-active-work-bar")).toBeNull();
    fireEvent.click(screen.getByText("前端渲染"));
    fireEvent.change(screen.getByLabelText("消息"), {
      target: { value: "继续补充根工作区约束" },
    });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    const payload = commandCalls[0]?.payload as Record<string, unknown>;
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(payload.targetWorkspaceId).toBe(root.workspaceId);
    expect(payload.bodyRef).toBe("继续补充根工作区约束");
  });

  it("swaps panes, drags the local divider, and resets it on double click", () => {
    installTree();
    renderWorkbench();
    const shell = screen.getByTestId("workbench-layout");
    const divider = screen.getByRole("separator", {
      name: "调整工作区与对话比例",
    });
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue({
      left: 0,
      width: 1000,
    } as DOMRect);

    expect(shell.dataset.order).toBe("tree-first");
    expect(shell.dataset.treeBasis).toBe(
      String(DEFAULT_WORKBENCH_LAYOUT.treeBasis),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "交换工作区与对话位置" }),
    );
    expect(shell.dataset.order).toBe("conversation-first");
    fireEvent.pointerDown(divider, { pointerId: 1, clientX: 600 });
    expect(shell.dataset.treeBasis).toBe(
      String(DEFAULT_WORKBENCH_LAYOUT.treeBasis),
    );
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 600 });
    expect(shell.dataset.treeBasis).toBe("40");
    fireEvent.pointerCancel(document, { pointerId: 1 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 700 });
    expect(shell.dataset.treeBasis).toBe("40");
    fireEvent.doubleClick(divider);
    expect(shell.dataset.treeBasis).toBe(
      String(DEFAULT_WORKBENCH_LAYOUT.treeBasis),
    );
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(shell.dataset.treeBasis).toBe(
      String(DEFAULT_WORKBENCH_LAYOUT.treeBasis - 2),
    );
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(shell.dataset.treeBasis).toBe(
      String(DEFAULT_WORKBENCH_LAYOUT.treeBasis),
    );
    fireEvent.keyDown(divider, { key: "End" });
    expect(shell.dataset.treeBasis).toBe("70");
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(shell.dataset.treeBasis).toBe("70");
    fireEvent.keyDown(divider, { key: "Home" });
    expect(shell.dataset.treeBasis).toBe("30");
  });

  it("keeps the preference local, exact, and rejects malformed payloads", () => {
    expect(
      parseWorkbenchLayout('{"order":"conversation-first","treeBasis":56}'),
    ).toEqual({
      order: "conversation-first",
      treeBasis: 56,
    });
    expect(
      parseWorkbenchLayout('{"order":"tree-first","treeBasis":0}'),
    ).toEqual(DEFAULT_WORKBENCH_LAYOUT);
    expect(
      parseWorkbenchLayout(
        '{"order":"tree-first","treeBasis":42,"projectId":"prj_x"}',
      ),
    ).toEqual(DEFAULT_WORKBENCH_LAYOUT);

    installTree();
    renderWorkbench();
    const saved = JSON.parse(
      localStorage.getItem(WORKBENCH_LAYOUT_KEY) ?? "null",
    ) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(["order", "treeBasis"]);
    expect(JSON.stringify(saved)).not.toContain("prj_workbench");
    expect(JSON.stringify(saved)).not.toMatch(/token|actor|workspace|command/i);
  });

  it("persists an edited local layout and restores it without project data", () => {
    installTree();
    const { unmount } = renderWorkbench();
    const shell = screen.getByTestId("workbench-layout");
    const divider = screen.getByRole("separator", {
      name: "调整工作区与对话比例",
    });
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue({
      left: 0,
      width: 1000,
    } as DOMRect);
    fireEvent.click(
      screen.getByRole("button", { name: "交换工作区与对话位置" }),
    );
    fireEvent.pointerDown(divider, { pointerId: 1, clientX: 600 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 600 });
    fireEvent.pointerUp(document, { pointerId: 1 });
    expect(
      JSON.parse(localStorage.getItem(WORKBENCH_LAYOUT_KEY) ?? "null"),
    ).toEqual({
      order: "conversation-first",
      treeBasis: 40,
    });
    unmount();
    installTree();
    renderWorkbench();
    expect(screen.getByTestId("workbench-layout").dataset.order).toBe(
      "conversation-first",
    );
    expect(screen.getByTestId("workbench-layout").dataset.treeBasis).toBe("40");
  });

  it("uses a local mobile pane switch without changing the route", () => {
    installTree();
    renderWorkbench();
    const shell = screen.getByTestId("workbench-layout");
    const tree = screen.getByRole("button", { name: "工作区" });
    const conversation = screen.getByRole("button", { name: "对话" });
    expect(conversation.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(tree);
    expect(tree.getAttribute("aria-pressed")).toBe("true");
    expect(conversation.getAttribute("aria-pressed")).toBe("false");
    expect(shell.dataset.mobilePane).toBe("tree");
    expect(location.pathname).not.toContain("conversation");
  });

  it("renders pending resource activation banner directly on Workbench with attention and refresh actions", async () => {
    let attentionCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/views/attention") {
          attentionCalls += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  rows: [
                    {
                      source: "WorkspaceResourceActivationPending",
                      severity: "Attention",
                      summaryRef: "Project resource activation is pending",
                      occurredAt: "2026-11-29T00:00:00.000Z",
                      targetWorkspaceId:
                        "ws_018f6a2e-0000-7000-8000-000000000001",
                      dedupKey: "pending:prj_workbench",
                    },
                  ],
                },
                watermark: 1,
              },
            }),
            { status: 200 },
          );
        }
        const value = url.includes("/transcript")
          ? transcriptTypical
          : treeTypical;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200 },
        );
      }),
    );
    renderWorkbench();
    const banner = await screen.findByText(
      /项目已创建，但资源尚未激活，文件操作暂不可用/,
      {},
      { timeout: 5000 },
    );
    expect(banner.getAttribute("role")).toBe("status");
    expect(
      screen.getByText("Project resource activation is pending"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(attentionCalls).toBeGreaterThanOrEqual(2));
    fireEvent.click(screen.getByRole("button", { name: "查看关注事项" }));
    expect(location.pathname).toBe("/p/prj_workbench/attention");
  });

  it("renders unconfirmed activation notice and ProblemCard when attention query fails on Workbench", async () => {
    let attentionCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/views/attention") {
          attentionCalls += 1;
          return new Response(
            JSON.stringify({
              ok: false,
              problem: {
                code: "view/unavailable",
                category: "unavailable",
                message: "view unavailable",
                correlationId: null,
                retryDisposition: "retryable",
                safeDetails: {},
              },
            }),
            { status: 503 },
          );
        }
        const value = url.includes("/transcript")
          ? transcriptTypical
          : treeTypical;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200 },
        );
      }),
    );
    renderWorkbench();
    const notice = await screen.findByText(
      "无法确认此项目的资源激活状态。请勿重复创建；刷新关注事项后再确认。",
      {},
      { timeout: 5000 },
    );
    expect(notice.getAttribute("role")).toBe("status");
    const alert = await screen.findByRole("alert", {}, { timeout: 5000 });
    expect(
      within(alert).getByRole("heading", { name: "服务不可用" }),
    ).toBeTruthy();
    expect(within(alert).getByText("连接暂时中断，请重试。")).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(attentionCalls).toBeGreaterThanOrEqual(2));
  });

  it("renders child-workspace activation bar without false project-created copy or raw English boilerplate, and triggers 1-click directory creation", async () => {
    let activateBody: unknown = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/views/attention") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  rows: [
                    {
                      source: "WorkspaceResourceActivationPending",
                      severity: "ActionRequired",
                      summaryRef:
                        "Project resource activation is pending; file actions are unavailable.",
                      occurredAt: "2026-12-03T16:00:17.241Z",
                      targetWorkspaceId:
                        "ws_018f6a2e-0000-7000-8000-000000000002",
                      dedupKey:
                        "resource-activation:prj_workbench:ws_018f6a2e-0000-7000-8000-000000000002:1",
                    },
                  ],
                },
                watermark: 1,
              },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("/host-workspace/resources/activation-status")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: "ws_018f6a2e-0000-7000-8000-000000000002",
                workspaceName: "前端渲染",
                isChildWorkspace: true,
                status: "Pending",
                displayPath: "backend",
                existsOnDisk: false,
                canCreateMissingDirectory: true,
              },
            }),
            { status: 200 },
          );
        }
        if (url === "/host-workspace/resources/activate") {
          activateBody = init?.body ? JSON.parse(String(init.body)) : undefined;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: "ws_018f6a2e-0000-7000-8000-000000000002",
                workspaceName: "前端渲染",
                isChildWorkspace: true,
                status: "Active",
                displayPath: "backend",
                existsOnDisk: true,
                canCreateMissingDirectory: false,
              },
            }),
            { status: 200 },
          );
        }
        const value = url.includes("/transcript")
          ? transcriptTypical
          : treeTypical;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200 },
        );
      }),
    );

    renderWorkbench();
    const banner = await screen.findByText(
      "子工作区 前端渲染 的目录 backend 尚未创建，文件工具暂未启用。",
      {},
      { timeout: 5000 },
    );
    expect(banner.getAttribute("role")).toBe("status");
    expect(screen.queryByText(/项目已创建，但资源尚未激活/)).toBeNull();
    expect(
      screen.queryByText(
        "Project resource activation is pending; file actions are unavailable.",
      ),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "创建目录并激活" }));
    await waitFor(() =>
      expect(activateBody).toEqual({
        workspaceId: "ws_018f6a2e-0000-7000-8000-000000000002",
        createMissingDirectories: true,
      }),
    );
  });
});
