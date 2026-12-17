import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestModelSetupDialog } from "../src/api/modelConfigurationEvents.js";
import type { ConversationMessage } from "../src/conversation/useConversation.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import {
  MODEL_ONBOARDING_STORAGE_KEY,
  ModelSetupGate,
} from "../src/pages/ModelSetupGate.js";
import { QueuePage } from "../src/pages/queue/QueuePage.js";
import { FinOpsBudgetCard } from "../src/pages/usage/FinOpsBudgetCard.js";
import { WorkPage } from "../src/pages/work/WorkPage.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { ResponseStatusPanel } from "../src/pages/workspace/ConversationMessageRow.js";
import { SelfHealingBlockCard } from "../src/problems/SelfHealingBlockCard.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { AppShell } from "../src/shell/AppShell.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { InlineDiffCommentsPanel } from "../src/views/InlineDiffCommentsPanel.js";
import { WorkspaceFileBrowser } from "../src/views/WorkspaceFileBrowser.js";
import {
  CHILD_NAME,
  CHILD_WS,
  installMockBackend,
  PROJECT_ID,
  ROOT_NAME,
  ROOT_WS,
  sessionValue,
  setViewportWidth,
} from "./fixtures/rightPanelTestHarness.js";
import { treeTypical, workDetailBlocked } from "./fixtures/views.js";
import { detailCurrentWork, verificationFull } from "./fixtures/work.js";

describe("Independent Review Regressions — Overlays, Shortcuts, Mobile/Resize, Self-Healing & Live Child Dive", () => {
  const initialInnerWidth = window.innerWidth;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
    window.localStorage.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");
    setViewportWidth(1440);
    window.history.replaceState(null, "", `/p/${PROJECT_ID}`);
    installMockBackend();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setViewportWidth(initialInnerWidth);
    window.history.replaceState(null, "", "/");
  });

  it("keeps ModelSetupGate at z-[1201] above StudioCommandPalette and blocks Ctrl+K / Ctrl+O / Ctrl+, / Ctrl+1..4 while open", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <ModelSetupGate>
                <AppShell
                  pageFor={(route) =>
                    route.name === "workbench" ? (
                      <RootWorkbenchPage route={route} />
                    ) : null
                  }
                />
              </ModelSetupGate>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");

    // Topbar project breadcrumb and SideRail command palette buttons expose dialog ARIA state
    const topbarProjectBtn = screen.getByRole("button", {
      name: "切换项目",
    });
    const railCommandBtn = screen.getByRole("button", {
      name: /命令面板/,
    });
    expect(topbarProjectBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(topbarProjectBtn.getAttribute("aria-expanded")).toBe("false");
    expect(railCommandBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(railCommandBtn.getAttribute("aria-expanded")).toBe("false");

    // Open ModelSetupGate manually
    act(() => {
      requestModelSetupDialog("manual");
    });
    const gateDialog = await screen.findByRole("dialog", {
      name: "配置 Arbor 的模型",
    });
    expect(gateDialog.getAttribute("data-model-setup-gate")).toBe("true");
    expect(gateDialog.className).toContain("z-[1201]");

    // Dispatch Ctrl+K, Ctrl+O, Ctrl+,, and Ctrl+2 on window while ModelSetupGate is open
    for (const key of ["k", "o", ",", "2"]) {
      const ev = new KeyboardEvent("keydown", {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }

    expect(screen.queryByPlaceholderText(/搜索工作区、视图或操作/)).toBeNull();
    expect(screen.queryByRole("dialog", { name: "项目" })).toBeNull();
    expect(window.location.search).not.toContain("mode=graph");

    // Close ModelSetupGate, open ProjectPanel, and verify window-level Ctrl+2 is blocked behind ProjectPanel while Ctrl+O closes it
    fireEvent.click(within(gateDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "配置 Arbor 的模型" }),
      ).toBeNull(),
    );

    fireEvent.click(topbarProjectBtn);
    expect(await screen.findByRole("dialog", { name: "项目" })).toBeTruthy();
    expect(topbarProjectBtn.getAttribute("aria-expanded")).toBe("true");

    const modeBehindDialog = new KeyboardEvent("keydown", {
      key: "2",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(modeBehindDialog);
    expect(modeBehindDialog.defaultPrevented).toBe(false);
    expect(window.location.search).not.toContain("mode=graph");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "o",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "项目" })).toBeNull(),
    );
    expect(topbarProjectBtn.getAttribute("aria-expanded")).toBe("false");
  });

  it("hides Split View in StudioCommandPalette and blocks Ctrl+4 on <768px mobile, and transitions Inspector Sheet cleanly across 1024px resize", async () => {
    setViewportWidth(390);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <AppShell
                pageFor={(route) =>
                  route.name === "workbench" ? (
                    <RootWorkbenchPage route={route} />
                  ) : null
                }
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");

    // Open mobile Inspector Sheet via Topbar panel-right toggle
    const rightToggle = screen.getByRole("button", {
      name: "显示或隐藏右侧面板",
    });
    fireEvent.click(rightToggle);
    const mobileSheet = await screen.findByRole("dialog");
    expect(mobileSheet.getAttribute("data-inspector-sheet")).toBe("true");

    // Ctrl+4 on <768px must be ignored and must NOT close the open Inspector Sheet
    const splitShortcut = new KeyboardEvent("keydown", {
      key: "4",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(splitShortcut);
    expect(splitShortcut.defaultPrevented).toBe(false);
    expect(window.location.search).not.toContain("mode=split");
    expect(screen.getByRole("dialog")).toBeTruthy();

    // StudioCommandPalette on <768px omits "切换到分屏"
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    const paletteInput =
      await screen.findByPlaceholderText(/搜索工作区、视图或操作/);
    const paletteDialog = paletteInput.closest(
      '[role="dialog"]',
    ) as HTMLElement;
    expect(within(paletteDialog).queryByText("切换到分屏")).toBeNull();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    // Resize from <1024px (Sheet inspector) -> 1440px (docked inline inspector): no modal dialog remains
    act(() => {
      setViewportWidth(1440);
    });
    await waitFor(() =>
      expect(screen.queryAllByRole("dialog")).toHaveLength(0),
    );
    expect(screen.getByTestId("studio-inspector")).toBeTruthy();
    expect(rightToggle.getAttribute("aria-pressed")).toBe("true");
  });

  it("ignores arbor:inspector-tab events targeting a foreign project's workspaceId and protects StudioInspector from mismatched workspace tab switches", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <RootWorkbenchPage
                  route={{ name: "workbench", projectId: PROJECT_ID }}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    // Foreign workspaceId not in PROJECT_ID's responsibility-tree is rejected
    act(() => {
      window.dispatchEvent(
        new CustomEvent("arbor:inspector-tab", {
          detail: { workspaceId: "ws_foreign_project_99", tab: "verify" },
        }),
      );
    });
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    expect(window.location.search).not.toContain("ws_foreign_project_99");
    unmount();

    // Mounted StudioInspector ignores arbor:inspector-tab targeted at a different workspace
    const rootNode = treeTypical.nodes.find((n) => n.workspaceId === ROOT_WS);
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioInspector
                projectId={PROJECT_ID}
                node={rootNode}
                nodes={treeTypical.nodes}
                onClose={vi.fn()}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.getByText(ROOT_NAME)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "改动" }).getAttribute("aria-pressed"),
    ).toBe("true");

    act(() => {
      window.dispatchEvent(
        new CustomEvent("arbor:inspector-tab", {
          detail: { workspaceId: CHILD_WS, tab: "verify" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("arbor:inspector-tab", {
          detail: { workspaceId: ROOT_WS, tab: "not-a-valid-tab" },
        }),
      );
    });
    expect(
      screen.getByRole("button", { name: "改动" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("navigates unbound SelfHealingBlockCard CTAs to WorkPage and binds QueuePage reconciliation & WorkPage rootWorkspaceId", async () => {
    // 1. Unbound SelfHealingBlockCard with targetWorkId navigates directly to WorkPage
    const { rerender, unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <SelfHealingBlockCard
            scenario={{
              kind: "provider-blocked",
              failureCode: "RequestRejected",
              targetWorkId: "wrk_blocked_7",
            }}
            projectId={PROJECT_ID}
            workspaceId={ROOT_WS}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开受阻工作并恢复" }));
    expect(window.location.pathname).toBe(
      `/p/${PROJECT_ID}/workspace/${ROOT_WS}/work/wrk_blocked_7`,
    );

    rerender(
      <ThemeProvider>
        <I18nProvider>
          <SelfHealingBlockCard
            scenario={{
              kind: "outcome-unknown",
              executionId: "exe_1",
              targetWorkId: "wrk_reconcile_9",
            }}
            projectId={PROJECT_ID}
            workspaceId={ROOT_WS}
          />
        </I18nProvider>
      </ThemeProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "打开对应工作完成对账" }),
    );
    expect(window.location.pathname).toBe(
      `/p/${PROJECT_ID}/workspace/${ROOT_WS}/work/wrk_reconcile_9`,
    );
    unmount();

    // 2. QueuePage binds workBinding into QueueDetail so ReconciliationEscalated renders 1-click radios + submit
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("responsibility-tree")
          ? treeTypical
          : url.includes("attention")
            ? {
                rows: [
                  {
                    source: "ReconciliationEscalated",
                    severity: "ActionRequired",
                    targetWorkspaceId: ROOT_WS,
                    dedupKey: "rec_q_1",
                    summaryRef: "unreconcilable side effect",
                    occurredAt: "2026-12-17T08:00:00.000Z",
                  },
                ],
              }
            : url.includes("verification")
              ? verificationFull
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

    const queueClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queueRender = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={queueClient}>
            <SessionContext.Provider value={sessionValue}>
              <QueuePage
                route={{ name: "queue", projectId: PROJECT_ID } as never}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(
      await screen.findByRole("button", { name: "提交对账决定" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    queueRender.unmount();

    // 3. WorkPage derives rootWorkspaceId from isolationRoot: ProjectRootDirect so sealed Work offers Start Replacement Task
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("work-detail")
          ? {
              ...workDetailBlocked,
              projectId: PROJECT_ID as never,
              workspaceId: ROOT_WS as never,
              workId: "wrk_sealed_root" as never,
              lifecycle: "Open",
              sealedReadOnly: true,
            }
          : url.includes("workspace-detail")
            ? {
                ...detailCurrentWork,
                isolationRoot: "ProjectRootDirect",
              }
            : url.includes("verification")
              ? verificationFull
              : { rows: [] };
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

    const workClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={workClient}>
            <SessionContext.Provider value={sessionValue}>
              <WorkPage
                route={{
                  name: "work",
                  projectId: PROJECT_ID,
                  workspaceId: ROOT_WS,
                  workId: "wrk_sealed_root",
                }}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(
      await screen.findByRole("button", { name: "基于原目标发起替代任务" }),
    ).toBeTruthy();
  });

  it("renders Enter Child Workspace during live streaming ResponseStatusPanel, disables empty diff comment Add button, and exposes disclosure ARIA", async () => {
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}/workspace/${ROOT_WS}/conversation`,
    );

    const sseBody = [
      `id: 1\ndata: ${JSON.stringify({
        type: "tool-started",
        attemptNo: 1,
        callRef: "call_spawn_1",
        toolName: "propose_child_workspace",
        proposalDetails: {
          name: CHILD_NAME,
          purpose: "Verify live streaming child dive",
          createdWorkspaceId: CHILD_WS,
        },
      })}\n\n`,
    ].join("");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/conversation-progress/")) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseBody));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.includes("/files")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                entries: [
                  {
                    name: ".env",
                    relativePath: ".env",
                    kind: "file",
                    byteSize: 12,
                  },
                  {
                    name: "index.ts",
                    relativePath: "index.ts",
                    kind: "file",
                    byteSize: 42,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, body: { budget: null } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const runningHumanMsg: ConversationMessage = {
      key: "human:msg_live_1",
      role: "human",
      messageId: "msg_live_1" as never,
      body: "Split child workspace",
      occurredAt: "2026-12-17T09:00:00.000Z",
      responseStatus: {
        state: "Running",
        revision: 1,
        executionId: "exe_live_1",
        attemptNo: 1,
      },
    };

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <ResponseStatusPanel
                  message={runningHumanMsg}
                  projectId={PROJECT_ID}
                  isRoot
                  actor="user:local"
                  token="tok_test"
                  onResumed={vi.fn()}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const enterChildBtn = await screen.findByRole("button", {
      name: "进入子工作区 →",
    });
    fireEvent.click(enterChildBtn);
    expect(window.location.pathname).toBe(`/p/${PROJECT_ID}`);
    expect(window.location.search).toContain(`stream=${CHILD_WS}`);
    unmount();

    // InlineDiffCommentsPanel disables "+ 添加" while comment input is empty, FinOpsBudgetCard & WorkspaceFileBrowser expose ARIA toggle states
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <InlineDiffCommentsPanel filePaths={["src/App.tsx"]} />
              <FinOpsBudgetCard token="tok_test" />
              <WorkspaceFileBrowser
                workspaceId={ROOT_WS}
                token="tok_test"
                compact
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const addCommentBtn = screen.getByRole("button", { name: "添加批注" });
    expect((addCommentBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText(/输入行级修改意见/), {
      target: { value: "Check null guard" },
    });
    expect((addCommentBtn as HTMLButtonElement).disabled).toBe(false);

    const budgetToggle = await screen.findByRole("button", {
      name: "配置",
    });
    expect(budgetToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(budgetToggle);
    expect(
      screen
        .getByRole("button", { name: "收起" })
        .getAttribute("aria-expanded"),
    ).toBe("true");

    const showHiddenToggle = await screen.findByRole("button", {
      name: /显示隐藏项/,
    });
    expect(showHiddenToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(showHiddenToggle);
    expect(
      screen
        .getByRole("button", { name: /隐藏点文件/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
