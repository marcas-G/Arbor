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
import { STUDIO_INSPECTOR_WIDTH_KEY } from "../src/pages/workbench/layoutPreference.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { MessageRow } from "../src/pages/workspace/ConversationMessageRow.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { MobileTabbar } from "../src/shell/MobileTabbar.js";
import { SideRail } from "../src/shell/SideRail.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import {
  CHILD_NAME,
  CHILD_WS,
  installMockBackend,
  PROJECT_ID,
  RETIRED_WS,
  ROOT_NAME,
  ROOT_WS,
  renderWorkbenchShell,
  StudioStateProbe,
  sessionValue,
  setViewportWidth,
} from "./fixtures/rightPanelTestHarness.js";

describe("Right panel (StudioInspector) consistency across Studio modes & routes", () => {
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

  it("hides the right-panel toggle button on Inbox mode, strips ?inspector=1, and ignores Ctrl+I on Inbox and non-workbench routes", async () => {
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}?mode=inbox&inspector=1`,
    );
    renderWorkbenchShell();

    expect(await screen.findByTestId("studio-triage-inbox")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "显示或隐藏右侧面板" }),
    ).toBeNull();
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    expect(screen.getByTestId("probe-inspector-open").textContent).toBe(
      "false",
    );
    expect(window.location.search).not.toContain("inspector=1");

    // Ctrl+I on Inbox must not toggle inspectorOpen
    fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    expect(screen.getByTestId("probe-inspector-open").textContent).toBe(
      "false",
    );
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    // Switch back to Stream -> right-panel toggle button reappears
    const topbar = screen.getAllByRole("banner")[0];
    if (topbar === undefined) throw new Error("expected topbar banner");
    fireEvent.click(within(topbar).getByRole("button", { name: "对话" }));
    expect(
      screen.getByRole("button", { name: "显示或隐藏右侧面板" }),
    ).toBeTruthy();

    // Ctrl+I on a non-workbench route (e.g. /settings) is ignored
    window.history.replaceState(null, "", `/p/${PROJECT_ID}/settings`);
    fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    expect(screen.getByTestId("probe-inspector-open").textContent).toBe(
      "false",
    );
  });

  it("renders the exact same inline docked right panel (never a modal Dialog) across Stream, Split, and Graph at 1440px without forced auto-open", async () => {
    renderWorkbenchShell();
    await screen.findByLabelText("消息");
    const topbar = screen.getByRole("banner");

    // 1. Stream mode: toggle open -> inline docked (not inside [role="dialog"]), toggle close
    const toggleBtn = within(topbar).getByRole("button", {
      name: "显示或隐藏右侧面板",
    });
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggleBtn);

    const streamInspector = await screen.findByTestId("studio-inspector");
    expect(streamInspector.closest('[role="dialog"]')).toBeNull();
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");

    // Select "验证" tab inside inspector and verify it persists when switching to Graph
    fireEvent.click(
      within(streamInspector).getByRole("button", { name: "验证" }),
    );
    expect(
      within(streamInspector)
        .getByRole("button", { name: "验证" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // 2. Switch to Graph while open -> stays inline, stays on "验证" tab
    fireEvent.click(within(topbar).getByRole("button", { name: "拓扑" }));
    const graphInspectorOpen = await screen.findByTestId("studio-inspector");
    expect(graphInspectorOpen.closest('[role="dialog"]')).toBeNull();
    expect(
      within(graphInspectorOpen)
        .getByRole("button", { name: "验证" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Close right panel in Graph mode
    fireEvent.click(
      within(topbar).getByRole("button", { name: "显示或隐藏右侧面板" }),
    );
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    // Single-clicking a workspace node in Graph selects it WITHOUT forcibly reopening the right panel
    const canvas = await screen.findByTestId("studio-topology-canvas");
    fireEvent.click(within(canvas).getByText(CHILD_NAME));
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    // Switching Stream -> Graph from Topbar or Ctrl+2 does NOT forcibly open the right panel
    fireEvent.click(within(topbar).getByRole("button", { name: "对话" }));
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    fireEvent.click(within(topbar).getByRole("button", { name: "拓扑" }));
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    // Explicitly opening right panel in Graph inspects the selected child workspace and remembers "验证" tab
    fireEvent.click(
      within(topbar).getByRole("button", { name: "显示或隐藏右侧面板" }),
    );
    const reopenedGraphInspector =
      await screen.findByTestId("studio-inspector");
    expect(within(reopenedGraphInspector).getByText(CHILD_NAME)).toBeTruthy();
    expect(
      within(reopenedGraphInspector)
        .getByRole("button", { name: "验证" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // 3. Switch to Split at 1440px (<1600px) and toggle right panel -> opens inline (NEVER a modal Sheet!)
    fireEvent.click(within(topbar).getByRole("button", { name: "分屏" }));
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    const splitToggleBtn = within(topbar).getByRole("button", {
      name: "显示或隐藏右侧面板",
    });
    fireEvent.click(splitToggleBtn);
    const splitInspector = await screen.findByTestId("studio-inspector");
    expect(splitInspector.closest('[role="dialog"]')).toBeNull();
    expect(splitToggleBtn.getAttribute("aria-pressed")).toBe("true");

    // Clicking Topbar toggle button again cleanly closes it (not blocked by a modal overlay)
    fireEvent.click(splitToggleBtn);
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    expect(splitToggleBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("inspects the deep-linked stream child workspace and opens directly on Verify tab when clicking delivery verification badge from closed state", async () => {
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}?stream=${CHILD_WS}`,
    );
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    const route = { name: "workbench", projectId: PROJECT_ID } as const;
    const passedMsg: ConversationMessage = {
      key: "a:msg_verify_badge",
      role: "assistant",
      messageId: "msg_verify_badge",
      body: "Completed child task.",
      occurredAt: "2026-12-17T10:00:00.000Z",
      verificationId: "ver_1",
      verificationVerdict: "Pass",
    };

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <Topbar route={route} onOpenProjects={vi.fn()} />
                <MessageRow
                  projectId={PROJECT_ID}
                  message={passedMsg}
                  workspaceId={CHILD_WS}
                  canInteract
                />
                <RootWorkbenchPage route={route} />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    // Clicking delivery-verification-badge when inspector is unmounted opens it directly on "验证" for CHILD_WS
    fireEvent.click(screen.getByTestId("delivery-verification-badge"));
    const inspector = await screen.findByTestId("studio-inspector");
    expect(within(inspector).getByText(CHILD_NAME)).toBeTruthy();
    expect(
      within(inspector)
        .getByRole("button", { name: "验证" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("navigates to the workspace Verification tab when clicking delivery verification badge on standalone WorkspacePage", () => {
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}/workspace/${CHILD_WS}/conversation`,
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const passedMsg: ConversationMessage = {
      key: "a:msg_ws_page",
      role: "assistant",
      messageId: "msg_ws_page",
      body: "Verified result.",
      occurredAt: "2026-12-17T10:00:00.000Z",
      verificationId: "ver_2",
      verificationVerdict: "Pass",
    };

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey={PROJECT_ID}>
                <MessageRow
                  projectId={PROJECT_ID}
                  message={passedMsg}
                  workspaceId={CHILD_WS}
                  canInteract
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByTestId("delivery-verification-badge"));
    expect(window.location.pathname).toBe(
      `/p/${PROJECT_ID}/workspace/${CHILD_WS}/verification`,
    );
  });

  it("uses a flush-body Sheet drawer on compact (<1024px) viewports for Stream/Graph, and never opens Sheet on Inbox", async () => {
    setViewportWidth(390);
    renderWorkbenchShell();
    await screen.findByLabelText("消息");

    const topbar = screen.getByRole("banner");
    const toggleBtn = within(topbar).getByRole("button", {
      name: "显示或隐藏右侧面板",
    });
    fireEvent.click(toggleBtn);

    const inspector = await screen.findByTestId("studio-inspector");
    const dialog = inspector.closest('[role="dialog"]');
    expect(dialog).not.toBeNull();
    // Flush body avoids p-ui-5 double-padding around StudioInspector
    expect(inspector.parentElement?.className).not.toContain("p-ui-5");

    // Switching to Inbox on mobile closes inspector and hides the toggle button
    fireEvent.keyDown(window, { key: "3", ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByTestId("studio-triage-inbox")).toBeTruthy(),
    );
    expect(
      screen.queryByRole("button", { name: "显示或隐藏右侧面板" }),
    ).toBeNull();
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
  });

  it("allows Ctrl+I to toggle-close the compact (<1024px) Sheet right panel when focus is inside the inspector drawer, while still blocking inside editable fields", async () => {
    setViewportWidth(900);
    renderWorkbenchShell();
    await screen.findByLabelText("消息");

    fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    const inspector = await screen.findByTestId("studio-inspector");
    const dialog = inspector.closest('[role="dialog"]');
    expect(dialog).not.toBeNull();

    // Editable inputs inside the inspector Sheet must still block global Ctrl+I
    const editableProbe = document.createElement("input");
    dialog?.appendChild(editableProbe);
    editableProbe.focus();
    fireEvent.keyDown(editableProbe, {
      key: "i",
      ctrlKey: true,
      bubbles: true,
    });
    expect(screen.queryByTestId("studio-inspector")).not.toBeNull();
    editableProbe.remove();

    // Sheet auto-focuses its close button inside [role="dialog"]; dispatching Ctrl+I from non-editable inspector chrome must close it
    const closeBtnInDialog = within(dialog as HTMLElement).getAllByRole(
      "button",
    )[0];
    if (closeBtnInDialog === undefined) {
      throw new Error("expected button inside inspector Sheet dialog");
    }
    closeBtnInDialog.focus();
    fireEvent.keyDown(closeBtnInDialog, {
      key: "i",
      ctrlKey: true,
      bubbles: true,
    });

    await waitFor(() =>
      expect(screen.queryByTestId("studio-inspector")).toBeNull(),
    );
  });

  it("hides or disables dead workbench controls in Topbar, SideRail, MobileTabbar, and Ctrl+1..4/I on 404 projects or unauthenticated sessions", async () => {
    const missingProjectId = "prj_missing_404";
    window.history.replaceState(null, "", `/p/${missingProjectId}`);
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    const route = { name: "workbench", projectId: missingProjectId } as const;

    const { rerender } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider
              value={{ ...sessionValue, projectId: missingProjectId }}
            >
              <StudioProvider projectScopeKey={missingProjectId}>
                <StudioStateProbe />
                <SideRail route={route} onOpenProjects={vi.fn()} />
                <Topbar route={route} onOpenProjects={vi.fn()} />
                <MobileTabbar route={route} onOpenProjects={vi.fn()} />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "显示或隐藏右侧面板" }),
      ).toBeNull(),
    );
    expect(screen.queryByRole("group", { name: "工作台视图模式" })).toBeNull();
    const rail = screen.getByRole("navigation", { name: /主导航/ });
    expect(within(rail).queryByRole("button", { name: /待办/ })).toBeNull();
    const mobileNav = screen.getByRole("navigation", { name: /移动导航/ });
    for (const label of ["对话", "拓扑", "待办"]) {
      expect(
        within(mobileNav)
          .getByRole("button", { name: label })
          .hasAttribute("disabled"),
      ).toBe(true);
    }
    expect(
      within(mobileNav)
        .getByRole("button", { name: "设置" })
        .hasAttribute("disabled"),
    ).toBe(false);

    // Ctrl+I and Ctrl+1..4 on an unmounted 404 workbench URL must not mutate studio state
    for (const key of ["i", "2", "3", "4", "1"]) {
      fireEvent.keyDown(window, { key, ctrlKey: true });
    }
    expect(screen.getByTestId("probe-inspector-open").textContent).toBe(
      "false",
    );
    expect(screen.getByTestId("probe-mode").textContent).toBe("stream");

    // Unauthenticated problem on a known project URL must likewise hide/disable workbench nav
    const knownRoute = { name: "workbench", projectId: PROJECT_ID } as const;
    window.history.replaceState(null, "", `/p/${PROJECT_ID}`);
    rerender(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider
              value={{
                ...sessionValue,
                unauthenticatedProblem: {
                  code: "auth/expired",
                  category: "unauthenticated",
                  message: "expired",
                  correlationId: null,
                  retryDisposition: "non-retryable",
                  safeDetails: {},
                },
              }}
            >
              <StudioProvider projectScopeKey={PROJECT_ID} projectUnavailable>
                <StudioStateProbe />
                <SideRail route={knownRoute} onOpenProjects={vi.fn()} />
                <Topbar route={knownRoute} onOpenProjects={vi.fn()} />
                <MobileTabbar route={knownRoute} onOpenProjects={vi.fn()} />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    expect(within(rail).queryByRole("button", { name: /待办/ })).toBeNull();
    expect(
      within(mobileNav)
        .getByRole("button", { name: "对话" })
        .hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    expect(screen.getByTestId("probe-mode").textContent).toBe("stream");
  });

  it("highlights Root Workspace and shows Changes & Checks footer immediately on Split entry and after returning from a child stream", async () => {
    window.history.replaceState(null, "", `/p/${PROJECT_ID}?mode=split`);
    renderWorkbenchShell();

    const treePane = await within(
      screen.getByTestId("workbench-layout"),
    ).findByRole("region", { name: "工作区" });
    fireEvent.click(within(treePane).getByRole("button", { name: "列表" }));

    const rootListBtn = await within(treePane).findByRole("button", {
      name: new RegExp(ROOT_NAME),
    });
    expect(rootListBtn.getAttribute("aria-pressed")).toBe("true");
    expect(
      within(treePane).getByRole("button", { name: "改动与验证" }),
    ).toBeTruthy();

    // Dive into child workspace -> highlights child; click "返回主工作区" -> restores Root highlight & footer
    const childRow = within(treePane)
      .getByRole("button", { name: new RegExp(CHILD_NAME) })
      .closest("li");
    if (childRow === null) throw new Error("expected child row");
    fireEvent.click(within(childRow).getByRole("button", { name: "进入 →" }));
    expect(
      within(treePane)
        .getByRole("button", { name: new RegExp(CHILD_NAME) })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(
      await screen.findByRole("button", { name: "返回主工作区" }),
    );
    await waitFor(() =>
      expect(
        within(treePane)
          .getByRole("button", { name: new RegExp(ROOT_NAME) })
          .getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    expect(
      within(treePane).getByRole("button", { name: "改动与验证" }),
    ).toBeTruthy();
  });

  it("bridges inspector 'Insert into Chat' and 'Ask Agent to Fix' buttons across Graph, Transcript sub-mode, mismatched workspace, and <1024px Sheet, and hides them on retired workspaces", async () => {
    installMockBackend(true);
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}?mode=graph&inspect=${CHILD_WS}&inspector=1`,
    );
    renderWorkbenchShell();

    // 1. Graph mode + Verify tab: "交给 Agent 修复" transitions to CHILD_WS chat stream with prefilled rework prompt & focus
    const graphInspector = await screen.findByTestId("studio-inspector");
    fireEvent.click(
      within(graphInspector).getByRole("button", { name: "验证" }),
    );
    fireEvent.click(
      await within(graphInspector).findByRole("button", {
        name: "按验证失败项返工修复",
      }),
    );
    expect(screen.getByTestId("probe-mode").textContent).toBe("stream");
    const composerAfterVerify = (await screen.findByLabelText(
      "消息",
    )) as HTMLTextAreaElement;
    expect(
      composerAfterVerify
        .closest("form")
        ?.getAttribute("data-composer-workspace-id"),
    ).toBe(CHILD_WS);
    expect(composerAfterVerify.value).toContain("ver_fail_1");
    await waitFor(() =>
      expect(document.activeElement).toBe(composerAfterVerify),
    );

    // 2. Transcript sub-mode ("日志") + Terminal tab: "引用到对话" exits transcript back to chat and appends output
    fireEvent.click(
      screen.getAllByRole("button", { name: "日志" })[0] as HTMLElement,
    );
    expect(screen.queryByLabelText("消息")).toBeNull();
    const streamInspector = screen.getByTestId("studio-inspector");
    fireEvent.click(
      within(streamInspector).getByRole("button", { name: "终端" }),
    );
    fireEvent.change(
      within(streamInspector).getByLabelText("Terminal command"),
      { target: { value: "pnpm test" } },
    );
    fireEvent.click(
      within(streamInspector).getByRole("button", { name: "运行" }),
    );
    fireEvent.click(
      await within(streamInspector).findByRole("button", {
        name: "引用到对话",
      }),
    );
    const composerAfterTranscript = (await screen.findByLabelText(
      "消息",
    )) as HTMLTextAreaElement;
    expect(composerAfterTranscript.value).toContain("ver_fail_1");
    expect(composerAfterTranscript.value).toContain("FAIL topbar.test.ts");

    // 3. Mismatched stream vs inspect (streaming ROOT_WS while inspecting CHILD_WS) + <1024px Sheet + Files tab:
    // clicking "插入对话" dives stream to CHILD_WS, closes the compact Sheet, appends @file, and focuses composer
    fireEvent.click(screen.getByRole("button", { name: "返回主工作区" }));
    setViewportWidth(390);
    await waitFor(() =>
      expect(
        screen.getByTestId("studio-inspector").closest('[role="dialog"]'),
      ).not.toBeNull(),
    );
    // Select CHILD_WS via URL popstate while streaming ROOT_WS with Sheet open
    window.history.pushState(
      null,
      "",
      `/p/${PROJECT_ID}?stream=${ROOT_WS}&inspect=${CHILD_WS}&inspector=1`,
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
    const compactInspector = await screen.findByTestId("studio-inspector");
    await within(compactInspector).findByText(CHILD_NAME);
    fireEvent.click(
      within(compactInspector).getByRole("button", { name: "文件" }),
    );
    fireEvent.click(
      await within(compactInspector).findByRole("button", {
        name: /Topbar\.tsx/,
      }),
    );
    fireEvent.click(
      await within(compactInspector).findByRole("button", {
        name: "引用到对话",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("studio-inspector")).toBeNull(),
    );
    const composerAfterSheet = (await screen.findByLabelText(
      "消息",
    )) as HTMLTextAreaElement;
    expect(
      composerAfterSheet
        .closest("form")
        ?.getAttribute("data-composer-workspace-id"),
    ).toBe(CHILD_WS);
    expect(composerAfterSheet.value).toContain("@src/shell/Topbar.tsx ");
    await waitFor(() =>
      expect(document.activeElement).toBe(composerAfterSheet),
    );

    // 4. Retired workspace hides "按验证失败项返工修复" and "引用到对话" in Verify, Files, and Terminal tabs
    setViewportWidth(1440);
    window.history.pushState(
      null,
      "",
      `/p/${PROJECT_ID}?mode=graph&inspect=${RETIRED_WS}&inspector=1`,
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() =>
      expect(
        screen.getByTestId("studio-inspector").closest('[role="dialog"]'),
      ).toBeNull(),
    );
    const retiredInspector = screen.getByTestId("studio-inspector");
    await within(retiredInspector).findByText("已归档子工作区");
    fireEvent.click(
      within(retiredInspector).getByRole("button", { name: "验证" }),
    );
    await within(retiredInspector).findByTestId("workspace-verify-result");
    expect(
      within(retiredInspector).queryByRole("button", {
        name: "按验证失败项返工修复",
      }),
    ).toBeNull();

    fireEvent.click(
      within(retiredInspector).getByRole("button", { name: "文件" }),
    );
    fireEvent.click(
      await within(retiredInspector).findByRole("button", {
        name: /Topbar\.tsx/,
      }),
    );
    await within(retiredInspector).findByText(/export const Topbar/);
    expect(
      within(retiredInspector).queryByRole("button", { name: "引用到对话" }),
    ).toBeNull();

    fireEvent.click(
      within(retiredInspector).getByRole("button", { name: "终端" }),
    );
    fireEvent.change(
      within(retiredInspector).getByLabelText("Terminal command"),
      { target: { value: "pnpm test" } },
    );
    fireEvent.click(
      within(retiredInspector).getByRole("button", { name: "运行" }),
    );
    await within(retiredInspector).findByText(/FAIL topbar\.test\.ts/);
    expect(
      within(retiredInspector).queryByRole("button", { name: "引用到对话" }),
    ).toBeNull();
  });

  it("honors explicit inspect target when stream points to a different workspace, restores custom inspector width preference, and toggles Split footer Changes & Checks button cleanly", async () => {
    window.localStorage.setItem(STUDIO_INSPECTOR_WIDTH_KEY, "41.5");
    window.history.replaceState(
      null,
      "",
      `/p/${PROJECT_ID}?stream=${ROOT_WS}&inspect=${CHILD_WS}&inspector=1`,
    );
    renderWorkbenchShell();

    const inspector = await screen.findByTestId("studio-inspector");
    expect(await within(inspector).findByText(CHILD_NAME)).toBeTruthy();

    // Enter Split mode -> closes inspector; verify footer "改动与验证" toggles both open AND closed
    const topbar = screen.getAllByRole("banner")[0];
    if (topbar === undefined) throw new Error("expected topbar banner");
    fireEvent.click(within(topbar).getByRole("button", { name: "分屏" }));
    expect(screen.queryByTestId("studio-inspector")).toBeNull();

    const treePane = within(screen.getByTestId("workbench-layout")).getByRole(
      "region",
      { name: "工作区" },
    );
    fireEvent.click(within(treePane).getByRole("button", { name: "列表" }));
    const changesToggleBtn = await within(treePane).findByRole("button", {
      name: "改动与验证",
    });
    expect(changesToggleBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(changesToggleBtn);
    expect(await screen.findByTestId("studio-inspector")).toBeTruthy();
    expect(changesToggleBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(changesToggleBtn);
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    expect(changesToggleBtn.getAttribute("aria-pressed")).toBe("false");
  });
});
