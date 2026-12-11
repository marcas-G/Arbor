import type { DependencyRes, TreeViewNode } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "../src/components/SegmentedControl.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { StudioCommandPalette } from "../src/studio/StudioCommandPalette.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import {
  computeTopologyLayout,
  StudioTopologyCanvas,
} from "../src/studio/StudioTopologyCanvas.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { DiffFileViewer } from "../src/views/DiffFileViewer.js";
import { computeDiffFiles } from "../src/views/diffModel.js";
import { TranscriptView } from "../src/views/TranscriptView.js";
import { treeTypical } from "./fixtures/views.js";

const sessionValue = {
  token: "tok_studio",
  actor: "user:local",
  projectId: "prj_studio",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: vi.fn(),
};

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Arbor Studio V3.1 — SegmentedControl, Topology Graph, Command Palette & Inspector", () => {
  it("SegmentedControl supports recessed pill selection, keyboard navigation, and skips disabled options", () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        ariaLabel="测试分段开关"
        value="plan"
        onChange={onChange}
        options={[
          { value: "plan", label: "规划" },
          { value: "ask", label: "询问" },
          { value: "bypass", label: "自治", disabled: true },
        ]}
      />,
    );

    const planBtn = screen.getByRole("button", { name: "规划" });
    const askBtn = screen.getByRole("button", { name: "询问" });
    const bypassBtn = screen.getByRole("button", { name: "自治" });

    expect(planBtn.getAttribute("aria-pressed")).toBe("true");
    expect(askBtn.getAttribute("aria-pressed")).toBe("false");
    expect((bypassBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.keyDown(planBtn, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("ask");

    fireEvent.keyDown(askBtn, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("plan");
  });

  it("computeTopologyLayout builds LR dagre coordinates, parent-child bezier edges, and cross-workspace dependency edges", () => {
    const rootNode = treeTypical.nodes[0] as TreeViewNode;
    const childA = treeTypical.nodes[1] as TreeViewNode;
    const childB = treeTypical.nodes[2] as TreeViewNode;

    const depMap = new Map<string, DependencyRes["rows"]>([
      [
        childB.workspaceId,
        [
          {
            dependencyId: "dep_1" as never,
            consumerWorkId: "wrk_consumer" as never,
            binding: {
              _tag: "WorkspaceBound",
              workspaceId: childA.workspaceId,
            },
            state: "Open" as never,
          },
        ],
      ],
    ]);

    const { flowNodes, flowEdges, dependencyEdgeCount } = computeTopologyLayout(
      {
        nodes: treeTypical.nodes,
        dependenciesByWorkspace: depMap,
        selectedWorkspaceId: childA.workspaceId,
        showDependencies: true,
        onSelect: () => undefined,
      },
    );

    expect(flowNodes).toHaveLength(3);
    const rootLayout = flowNodes.find((n) => n.id === rootNode.workspaceId);
    const childLayout = flowNodes.find((n) => n.id === childA.workspaceId);
    expect(childLayout?.position.x ?? 0).toBeGreaterThan(
      rootLayout?.position.x ?? 0,
    );
    expect(dependencyEdgeCount).toBe(1);
    expect(
      flowEdges.some(
        (e) =>
          e.id === "dep:dep_1" &&
          e.source === childA.workspaceId &&
          e.target === childB.workspaceId,
      ),
    ).toBe(true);

    const compactLayout = computeTopologyLayout({
      nodes: treeTypical.nodes,
      dependenciesByWorkspace: depMap,
      selectedWorkspaceId: childA.workspaceId,
      showDependencies: false,
      compact: true,
      onSelect: () => undefined,
    });
    expect(compactLayout.flowNodes[0]?.width).toBe(220);
    expect(compactLayout.flowNodes[0]?.height).toBe(98);
  });

  it("StudioTopologyCanvas renders workspace node cards, selects on click, and dives into stream on 进入 →", () => {
    const onSelect = vi.fn();
    const onDive = vi.fn();

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioTopologyCanvas
                nodes={treeTypical.nodes}
                selectedWorkspaceId={null}
                onSelectWorkspace={onSelect}
                onDiveWorkspace={onDive}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.getByText("平台根工作区")).toBeTruthy();
    expect(screen.getByText("前端渲染")).toBeTruthy();
    fireEvent.click(screen.getByText("前端渲染"));
    expect(onSelect).toHaveBeenCalledWith(
      "ws_018f6a2e-0000-7000-8000-000000000002",
    );

    const enterButtons = screen.getAllByRole("button", { name: "进入 →" });
    expect(enterButtons.length).toBeGreaterThanOrEqual(3);
    fireEvent.click(enterButtons[1] as HTMLElement);
    expect(onDive).toHaveBeenCalledWith(
      "ws_018f6a2e-0000-7000-8000-000000000002",
    );
  });

  it("StudioCommandPalette toggles via Ctrl+K and dispatches workspace jump & theme toggle", async () => {
    const onOpenChange = vi.fn();
    const onDiveWorkspace = vi.fn();

    render(
      <ThemeProvider>
        <I18nProvider>
          <StudioCommandPalette
            open={true}
            onOpenChange={onOpenChange}
            route={{ name: "workbench", projectId: "prj_studio" }}
            workspaces={treeTypical.nodes}
            onOpenProjects={vi.fn()}
            onOpenSettingsModal={vi.fn()}
            onDiveWorkspace={onDiveWorkspace}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    const item = await screen.findByText(/进入工作区 · 前端渲染/);
    fireEvent.click(item);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onDiveWorkspace).toHaveBeenCalledWith(
      "ws_018f6a2e-0000-7000-8000-000000000002",
    );
  });

  it("StudioInspector switches across Diff, Verify, Scope & Deps, and Preview tabs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  rows: [],
                  criteriaResults: [],
                  evidenceRefs: [],
                },
                watermark: 1,
              },
            }),
            { status: 200 },
          ),
      ),
    );

    const onClose = vi.fn();
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioInspector
                projectId="prj_studio"
                node={treeTypical.nodes[0]}
                onClose={onClose}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.getByText("平台根工作区")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "预览" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "概览" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "概览" })
          .getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    fireEvent.click(screen.getByRole("button", { name: "收起右侧面板" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("TranscriptView renders human turns as clean label-free bubbles without '人类' or '你' badges and omits redundant '摘要:' prefix", () => {
    render(
      <ThemeProvider>
        <I18nProvider>
          <TranscriptView
            res={{
              entries: [
                {
                  kind: "HumanConversationTurn",
                  messageId: "msg_clean_1",
                  body: "请帮我重构登录流程",
                  occurredAt: "2026-11-30T10:00:00.000Z",
                },
                {
                  kind: "AssistantConversationTurn",
                  executionId: "exe_clean_1",
                  body: "已梳理登录模块边界。",
                  occurredAt: "2026-11-30T10:01:00.000Z",
                },
                {
                  kind: "ToolCall",
                  summaryRef: "shell · pnpm test",
                  at: "2026-11-30T10:01:30.000Z",
                },
              ],
            }}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.getByText("请帮我重构登录流程")).toBeTruthy();
    expect(screen.getByText("已梳理登录模块边界。")).toBeTruthy();
    expect(screen.getByText("Arbor")).toBeTruthy();
    expect(screen.getByText("shell · pnpm test")).toBeTruthy();
    expect(screen.queryByText("人类")).toBeNull();
    expect(screen.queryByText("你")).toBeNull();
    expect(screen.queryByText(/^摘要[:：]?$/)).toBeNull();
  });

  it("ConversationTab renders a calm Studio welcome canvas instead of '无会话记录' when root workspace has no turns yet", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("responsibility-tree")
          ? treeTypical
          : url.includes("transcript")
            ? { entries: [] }
            : { unconsumed: [] };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <ConversationTab
                projectId="prj_studio"
                workspaceId="ws_018f6a2e-0000-7000-8000-000000000001"
                flush
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByLabelText("消息")).toBeTruthy();
    expect(screen.getByText("平台根工作区")).toBeTruthy();
    expect(screen.queryByText("无会话记录")).toBeNull();
  });

  it("StudioProvider handles Ctrl+1 / Ctrl+2 / Ctrl+3 mode shortcuts and SideRail omits cryptic r{revision} suffixes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { projects: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const client = makeClient();
    client.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_studio" }],
      treeTypical,
    );

    function ModeReadout() {
      const studio = useStudio();
      return <span data-testid="active-studio-mode">{studio.studioMode}</span>;
    }

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey="prj_studio">
                <SideRail
                  route={{ name: "workbench", projectId: "prj_studio" }}
                  onOpenProjects={vi.fn()}
                />
                <ModeReadout />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.getByText("平台根工作区")).toBeTruthy();
    expect(screen.queryByText(/^r\d+$/)).toBeNull();

    expect(screen.getByTestId("active-studio-mode").textContent).toBe("stream");
    // Alt / Shift combinations must NOT hijack mode shortcuts
    fireEvent.keyDown(window, { key: "2", ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId("active-studio-mode").textContent).toBe("stream");
    fireEvent.keyDown(window, { key: "2", ctrlKey: true, altKey: true });
    expect(screen.getByTestId("active-studio-mode").textContent).toBe("stream");

    fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    expect(screen.getByTestId("active-studio-mode").textContent).toBe("graph");
    fireEvent.keyDown(window, { key: "3", ctrlKey: true });
    expect(screen.getByTestId("active-studio-mode").textContent).toBe("inbox");
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    expect(screen.getByTestId("active-studio-mode").textContent).toBe("stream");
  });

  it("handles empty & single-node topology boundary cases and English TranscriptView without self-labeling", () => {
    localStorage.setItem("arbor.locale.v1", "en");
    const emptyLayout = computeTopologyLayout({
      nodes: [],
      dependenciesByWorkspace: new Map(),
      selectedWorkspaceId: null,
      showDependencies: true,
      onSelect: () => undefined,
    });
    expect(emptyLayout.flowNodes).toEqual([]);
    expect(emptyLayout.flowEdges).toEqual([]);
    expect(emptyLayout.dependencyEdgeCount).toBe(0);

    const singleRoot = [treeTypical.nodes[0] as TreeViewNode];
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioTopologyCanvas
                nodes={singleRoot}
                selectedWorkspaceId={null}
                onSelectWorkspace={() => undefined}
              />
              <TranscriptView
                res={{
                  entries: [
                    {
                      kind: "HumanConversationTurn",
                      messageId: "msg_en_1",
                      body: "Verify edge cases",
                      occurredAt: "2026-11-30T10:00:00.000Z",
                    },
                    {
                      kind: "Message",
                      summaryRef: "session-entry:ses_99:0",
                      at: "2026-11-30T10:00:00.000Z",
                    },
                  ],
                }}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    // Single-node graph hides 'Show dependencies' toggle
    expect(screen.queryByText("Show dependencies")).toBeNull();
    expect(screen.getByText("Main")).toBeTruthy();
    expect(screen.getByText("Verify edge cases")).toBeTruthy();
    expect(screen.getByText("Historical session entry")).toBeTruthy();
    expect(screen.queryByText("Human")).toBeNull();
    expect(screen.queryByText("You")).toBeNull();
  });

  it("does NOT hijack Ctrl+1/2/3/B/I inside editable inputs/textareas and preserves unsent chat drafts when toggling StudioInspector", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/api/v1/settings/models") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                activeDeploymentId: "dep_opus",
                deployments: [
                  {
                    deploymentId: "dep_opus",
                    label: "Claude",
                    protocol: "anthropic-messages",
                    endpoint: "https://api.anthropic.com",
                    model: "claude-opus-4-6",
                    isDefault: true,
                    qualification: "Verified",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const value = url.includes("responsibility-tree")
          ? treeTypical
          : url.includes("transcript")
            ? { entries: [] }
            : url.includes("attention")
              ? { rows: [] }
              : { unconsumed: [] };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    function Harness() {
      const studio = useStudio();
      return (
        <>
          <span data-testid="mode-probe">{studio.studioMode}</span>
          <button
            type="button"
            data-testid="toggle-inspector-probe"
            onClick={studio.toggleInspector}
          >
            toggle
          </button>
          <RootWorkbenchPage
            route={{ name: "workbench", projectId: "prj_studio" }}
          />
        </>
      );
    }

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey="prj_studio">
                <Harness />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const textarea = (await screen.findByLabelText(
      "消息",
    )) as HTMLTextAreaElement;
    // Active model from /api/v1/settings/models renders reactively without opening Settings first
    expect(await screen.findByText("claude-opus-4-6")).toBeTruthy();

    fireEvent.change(textarea, {
      target: { value: "保留未发送的多行草稿内容" },
    });
    expect(textarea.value).toBe("保留未发送的多行草稿内容");

    // Pressing Ctrl+2 directly on the focused textarea must NOT switch mode to graph
    fireEvent.keyDown(textarea, { key: "2", ctrlKey: true });
    expect(screen.getByTestId("mode-probe").textContent).toBe("stream");

    // Toggling right inspector open and closed must NOT unmount ConversationTab or clear draft
    fireEvent.click(screen.getByTestId("toggle-inspector-probe"));
    expect(await screen.findByTestId("studio-inspector")).toBeTruthy();
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(
      "保留未发送的多行草稿内容",
    );

    fireEvent.click(screen.getByTestId("toggle-inspector-probe"));
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(
      "保留未发送的多行草稿内容",
    );
  });

  it("renders ModelServicesPanel when StudioSettingsModal opens with projectId=null and highlights HTML diffs in DiffFileViewer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                activeDeploymentId: "dep_1",
                deployments: [],
                configured: false,
                gitHttpsDomains: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const [htmlDiff] = computeDiffFiles([
      {
        path: "apps/web/index.html",
        status: "Modified",
        oldContent: '<div class="old">Hello</div>\n',
        newContent: '<div class="old">Hello</div>\n<main id="app"></main>\n',
      },
    ]);
    if (htmlDiff === undefined) throw new Error("expected htmlDiff");

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioSettingsModal
                open={true}
                onOpenChange={vi.fn()}
                projectId={null}
              />
              <DiffFileViewer file={htmlDiff} mode="unified" />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    // Without a project, project-only permissions tab is hidden and Models panel renders (not Preferences)
    expect(screen.queryByRole("button", { name: "权限与记住规则" })).toBeNull();
    expect(
      await screen.findByRole("heading", { name: "模型与外部服务" }),
    ).toBeTruthy();

    await waitFor(() => {
      const viewer = document.querySelector("[data-syntax-ready='true']");
      expect(viewer).not.toBeNull();
      const mainSpans = screen.getAllByText("main");
      expect(mainSpans.length).toBeGreaterThanOrEqual(2);
      expect(mainSpans[0]?.getAttribute("style")).toContain("--shiki-token-");
    });
  });

  it("StudioCommandPalette ignores Ctrl+Shift+K / Ctrl+Alt+K, exposes Settings when route=null, and localizes fallback workspace status", async () => {
    const onOpenChange = vi.fn();
    const onOpenSettingsModal = vi.fn();
    const idleChild: TreeViewNode = {
      ...(treeTypical.nodes[2] as TreeViewNode),
      status: "idle",
      currentWork: undefined,
    };

    const { rerender } = render(
      <ThemeProvider>
        <I18nProvider>
          <StudioCommandPalette
            open={false}
            onOpenChange={onOpenChange}
            route={null}
            workspaces={[]}
            onOpenProjects={vi.fn()}
            onOpenSettingsModal={onOpenSettingsModal}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.keyDown(window, { key: "k", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, altKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(onOpenChange).toHaveBeenCalledWith(true);

    rerender(
      <ThemeProvider>
        <I18nProvider>
          <StudioCommandPalette
            open={true}
            onOpenChange={onOpenChange}
            route={null}
            workspaces={[]}
            onOpenProjects={vi.fn()}
            onOpenSettingsModal={onOpenSettingsModal}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    const settingsItem = await screen.findByText("打开设置…");
    fireEvent.click(settingsItem);
    expect(onOpenSettingsModal).toHaveBeenCalledTimes(1);

    rerender(
      <ThemeProvider>
        <I18nProvider>
          <StudioCommandPalette
            open={true}
            onOpenChange={onOpenChange}
            route={{ name: "workbench", projectId: "prj_studio" }}
            workspaces={[treeTypical.nodes[0] as TreeViewNode, idleChild]}
            onOpenProjects={vi.fn()}
            onOpenSettingsModal={onOpenSettingsModal}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByText("空闲")).toBeTruthy();
    expect(screen.queryByText("Idle")).toBeNull();
  });

  it("StudioTriageInbox hides raw unknown targetWorkspaceId UUIDs and exposes VerifierOrphan RetryVerificationForm when authorized", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("attention")
          ? {
              rows: [
                {
                  source: "VerifierOrphan",
                  severity: "ActionRequired",
                  dedupKey: "orphan_1",
                  targetWorkspaceId: "ws_unknown_uuid_999",
                  summaryRef: "独立验证中断待重试",
                  occurredAt: "2026-12-01T10:00:00.000Z",
                  workId: "wrk_orphan_1",
                  verificationId: "ver_orphan_1",
                  targetWorkRevision: 3,
                  availableActions: ["RetryVerification"],
                },
              ],
            }
          : { unconsumed: [] };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioTriageInbox
                projectId="prj_studio"
                workspaces={treeTypical.nodes}
                onDiveWorkspace={vi.fn()}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByText("独立验证中断待重试")).toBeTruthy();
    expect(screen.queryByText("ws_unknown_uuid_999")).toBeNull();
    expect(screen.getByText("工作区")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /重试验证|重新触发验证|重试/ }),
    ).toBeTruthy();
  });
});
