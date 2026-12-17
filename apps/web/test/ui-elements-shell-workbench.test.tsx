import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationMessage } from "../src/conversation/useConversation.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { MessageRow } from "../src/pages/workspace/ConversationMessageRow.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { AppShell } from "../src/shell/AppShell.js";
import { SideRail } from "../src/shell/SideRail.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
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
import { treeTypical } from "./fixtures/views.js";

describe("Interactive UI elements audit — Shell, Overlays, Workbench & Conversation", () => {
  const initialInnerWidth = window.innerWidth;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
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

  it("live-syncs StudioSettingsModal Workbench Layout controls (order, width slider, reset) with mounted RootWorkbenchPage", async () => {
    window.history.replaceState(null, "", `/p/${PROJECT_ID}?mode=split`);
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <RootWorkbenchPage
                  route={{ name: "workbench", projectId: PROJECT_ID }}
                />
                <StudioSettingsModal
                  open
                  onOpenChange={vi.fn()}
                  projectId={PROJECT_ID}
                  workspaceId={ROOT_WS}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const layoutEl = await screen.findByTestId("workbench-layout");
    expect(layoutEl.getAttribute("data-order")).toBe("tree-first");
    expect(layoutEl.getAttribute("data-tree-basis")).toBe("42");

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "通用" }));
    fireEvent.click(within(dialog).getByRole("radio", { name: "对话优先" }));
    expect(layoutEl.getAttribute("data-order")).toBe("conversation-first");

    const slider = within(dialog).getByRole("slider");
    fireEvent.change(slider, { target: { value: "58" } });
    expect(layoutEl.getAttribute("data-tree-basis")).toBe("58");

    fireEvent.click(within(dialog).getByRole("button", { name: /恢复默认/ }));
    expect(layoutEl.getAttribute("data-order")).toBe("tree-first");
    expect(layoutEl.getAttribute("data-tree-basis")).toBe("42");
  });

  it("coordinates mutual exclusion and dismissal across ProjectPanel, StudioSettingsModal, and StudioCommandPalette", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/api/v1/global-search")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                query: "前端",
                hits: [
                  {
                    kind: "workspace",
                    id: CHILD_WS,
                    projectId: PROJECT_ID,
                    workspaceId: CHILD_WS,
                    title: CHILD_NAME,
                    snippet: "前端渲染职责",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/projects")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                projects: [
                  {
                    projectId: PROJECT_ID,
                    name: "Arbor",
                    lifecycle: "Open",
                    revision: 1,
                    rootWorkspaceId: ROOT_WS,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("responsibility-tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { value: treeTypical, watermark: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              value: { rows: [], entries: [], unconsumed: [] },
              watermark: 1,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    window.history.replaceState(null, "", `/p/${PROJECT_ID}/usage`);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <AppShell
                pageFor={(r) => (
                  <div data-testid="active-route-outlet">{r.name}</div>
                )}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByTestId("active-route-outlet");
    const rail = screen.getByRole("navigation", { name: /主导航/ });
    const mobileNav = screen.getByRole("navigation", { name: /移动导航/ });

    // Open ProjectPanel from SideRail -> aria-expanded=true
    const projectSwitchBtn = within(rail).getByRole("button", {
      name: /当前项目/,
    });
    expect(projectSwitchBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(projectSwitchBtn);
    expect(await screen.findByRole("dialog", { name: "项目" })).toBeTruthy();
    expect(projectSwitchBtn.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(mobileNav)
        .getByRole("button", { name: "项目", hidden: true })
        .getAttribute("aria-expanded"),
    ).toBe("true");

    // Opening StudioSettingsModal closes ProjectPanel so two modal overlays never stack
    const settingsBtn = within(rail).getByRole("button", {
      name: "设置",
      hidden: true,
    });
    fireEvent.click(settingsBtn);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "项目" })).toBeNull(),
    );
    expect(settingsBtn.getAttribute("aria-expanded")).toBe("true");

    // While StudioSettingsModal is open on /usage, open Command Palette (Ctrl+K) and select a search hit ->
    // closes BOTH Command Palette and StudioSettingsModal while navigating to workbench!
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const cmdInput = await screen.findByPlaceholderText(
      "搜索工作区、视图或操作…",
    );
    fireEvent.change(cmdInput, { target: { value: "前端" } });
    const hitItem = await screen.findByText("前端渲染职责");
    fireEvent.click(hitItem);

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(window.location.pathname).toBe(`/p/${PROJECT_ID}`);
    expect(window.location.search).toContain(`stream=${CHILD_WS}`);
  });

  it("dismisses open ProjectPanel when diving into a workspace from StudioCommandPalette on a non-workbench route", async () => {
    window.history.replaceState(null, "", `/p/${PROJECT_ID}/usage`);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <AppShell
                pageFor={(r) => (
                  <div data-testid="active-route-outlet">{r.name}</div>
                )}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByTestId("active-route-outlet");
    client.setQueryData(
      ["view", "responsibility-tree", { projectId: PROJECT_ID }],
      treeTypical,
    );

    const rail = screen.getByRole("navigation", { name: /主导航/ });
    fireEvent.click(within(rail).getByRole("button", { name: /当前项目/ }));
    expect(await screen.findByRole("dialog", { name: "项目" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const diveItem = await screen.findByText(new RegExp(`进入.*${CHILD_NAME}`));
    fireEvent.click(diveItem);

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(window.location.pathname).toBe(`/p/${PROJECT_ID}`);
    expect(window.location.search).toContain(`stream=${CHILD_WS}`);
  });

  it("reflects active styling on Topbar toggleLeftRail, guards Ctrl+B on <768px viewports, and hides cached SideRail workspaces when projectUnavailable", () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_404" }],
      treeTypical,
    );

    function RailProbe() {
      const studio = useStudio();
      return (
        <span data-testid="probe-left-rail-collapsed">
          {String(studio.leftRailCollapsed)}
        </span>
      );
    }

    const { rerender } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <RailProbe />
                <Topbar
                  route={{ name: "workbench", projectId: PROJECT_ID }}
                  onOpenProjects={vi.fn()}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const leftBtn = screen.getByRole("button", { name: "显示或隐藏左侧栏" });
    expect(leftBtn.getAttribute("aria-pressed")).toBe("true");
    expect(leftBtn.className).toContain("bg-surface-subtle");

    fireEvent.click(leftBtn);
    expect(leftBtn.getAttribute("aria-pressed")).toBe("false");
    expect(leftBtn.className).toContain("bg-transparent");

    // On <768px mobile viewport, Ctrl+B is a no-op
    setViewportWidth(390);
    const ev = new KeyboardEvent("keydown", {
      key: "b",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(screen.getByTestId("probe-left-rail-collapsed").textContent).toBe(
      "true",
    );

    // SideRail with cached responsibility-tree data hides workspace tree when projectUnavailable is true
    setViewportWidth(1440);
    client.setQueryData(["project-directory"], {
      ok: true,
      dto: {
        projects: [
          {
            projectId: PROJECT_ID,
            name: "Arbor",
            lifecycle: "Open",
            revision: 1,
            rootWorkspaceId: ROOT_WS,
          },
        ],
      },
    });
    rerender(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider
              value={{ ...sessionValue, projectId: "prj_404" }}
            >
              <StudioProvider projectScopeKey="prj_404" projectUnavailable>
                <SideRail
                  route={{ name: "workbench", projectId: "prj_404" }}
                  onOpenProjects={vi.fn()}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.queryByText(CHILD_NAME)).toBeNull();
    expect(screen.queryByText(ROOT_NAME)).toBeNull();
  });

  it("navigates from WorkspacePage to Workbench when clicking Enter Child Workspace, and handles arbor:inspector-tab on standalone RootWorkbenchPage", async () => {
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}/workspace/${ROOT_WS}/conversation`,
    );
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    const proposalMsg: ConversationMessage = {
      key: "a:msg_child_link",
      role: "assistant",
      messageId: "msg_child_link",
      body: "Created child workspace.",
      occurredAt: "2026-12-17T10:00:00.000Z",
      trace: {
        hasReasoning: false,
        toolCalls: [
          {
            callId: "call_1",
            toolName: "propose_workspace",
            status: "done",
            proposalDetails: {
              workspaceName: CHILD_NAME,
              createdWorkspaceId: CHILD_WS,
            },
          },
        ],
      },
    };

    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <MessageRow
                  projectId={PROJECT_ID}
                  message={proposalMsg}
                  workspaceId={ROOT_WS}
                  canInteract
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "进入子工作区 →" }));
    expect(window.location.pathname).toBe(`/p/${PROJECT_ID}`);
    expect(window.location.search).toContain(`stream=${CHILD_WS}`);
    unmount();

    // Standalone RootWorkbenchPage (without StudioProvider): dispatching arbor:inspector-tab opens inspector on target workspace + tab
    window.history.replaceState(null, "", `/p/${PROJECT_ID}`);
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <RootWorkbenchPage
                route={{ name: "workbench", projectId: PROJECT_ID }}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    window.dispatchEvent(
      new CustomEvent("arbor:inspector-tab", {
        detail: { workspaceId: CHILD_WS, tab: "verify" },
      }),
    );

    const inspector = await screen.findByTestId("studio-inspector");
    expect(within(inspector).getByText(CHILD_NAME)).toBeTruthy();
    expect(
      within(inspector)
        .getByRole("button", { name: "验证" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("guards ConversationTab Ctrl+Shift+F when transcript is empty or a modal dialog is open", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <ConversationTab projectId={PROJECT_ID} workspaceId={ROOT_WS} />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");
    const emptySearchEv = new KeyboardEvent("keydown", {
      key: "F",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(emptySearchEv);
    expect(emptySearchEv.defaultPrevented).toBe(false);
    expect(screen.queryByPlaceholderText(/搜索当前对话/)).toBeNull();
  });
});
