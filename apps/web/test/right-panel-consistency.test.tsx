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
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { treeTypical } from "./fixtures/views.js";

const PROJECT_ID = "prj_panel_consistency";
const ROOT_WS = treeTypical.nodes[0]?.workspaceId ?? "ws_root";
const CHILD_WS = treeTypical.nodes[1]?.workspaceId ?? "ws_child";
const CHILD_NAME = treeTypical.nodes[1]?.name ?? "前端渲染";

const sessionValue: SessionContextValue = {
  token: "tok_panel",
  actor: "user:local",
  projectId: PROJECT_ID,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function installMockBackend() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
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
                  directoryPath: "/repo/arbor",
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
      if (url.includes("/api/v1/settings/models")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              ok: true,
              mode: "multi-model",
              activeDeploymentId: "dep_1",
              deployments: [
                {
                  deploymentId: "dep_1",
                  label: "Claude",
                  protocol: "anthropic-messages",
                  endpoint: "https://api.anthropic.com/v1/messages",
                  model: "claude-sonnet-4-5",
                  isDefault: true,
                  hasConfiguredKey: true,
                  qualification: "Verified",
                  lastCheckStatus: "ok",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/workspaces/")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              files: [],
              entries: [],
              requests: [],
              processes: [],
              permissionMode: "Ask",
              report: null,
              pending: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          body: {
            value: {
              rows: [],
              entries: [],
              unconsumed: [],
              criteriaResults: [],
              evidenceRefs: [],
              responsibility: {
                purpose: "Test responsibility",
                ownedResponsibilities: [],
                includes: [],
                excludes: [],
              },
              boundary: { addresses: [] },
            },
            watermark: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.dispatchEvent(new Event("resize"));
}

function StudioStateProbe() {
  const studio = useStudio();
  return (
    <div hidden>
      <span data-testid="probe-mode">{studio.studioMode}</span>
      <span data-testid="probe-inspector-open">
        {String(studio.inspectorOpen)}
      </span>
    </div>
  );
}

function renderWorkbenchShell() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const route = { name: "workbench", projectId: PROJECT_ID } as const;
  return render(
    <ThemeProvider>
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider value={sessionValue}>
            <StudioProvider projectScopeKey={PROJECT_ID}>
              <StudioStateProbe />
              <SideRail route={route} onOpenProjects={vi.fn()} />
              <Topbar route={route} onOpenProjects={vi.fn()} />
              <RootWorkbenchPage route={route} />
            </StudioProvider>
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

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
});
