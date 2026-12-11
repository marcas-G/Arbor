import type { TreeViewRes } from "@arbor/api-contracts";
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
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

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

const PROJECT_ID = "prj_routing";
const ROOT_WS = "ws_018f6a2e-0000-7000-8000-000000000001";
const CHILD_WS = "ws_018f6a2e-0000-7000-8000-000000000002";

const treeFixture: TreeViewRes = {
  nodes: [
    {
      workspaceId: ROOT_WS as never,
      parentWorkspaceId: null,
      name: "lgao",
      status: "idle",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    },
    {
      workspaceId: CHILD_WS as never,
      parentWorkspaceId: ROOT_WS as never,
      name: "backend-dev",
      status: "idle",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    },
  ],
};

const sessionValue = {
  token: "tok_routing",
  actor: "human:lgao",
  projectId: PROJECT_ID,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

interface CommandCall {
  readonly commandType: string;
  readonly payload: Record<string, unknown>;
}

const installMockBackend = (options?: {
  readonly failFirstCommand503?: boolean;
}) => {
  const commandCalls: CommandCall[] = [];
  let commandAttempt = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "/commands") {
        commandAttempt += 1;
        const body = JSON.parse(String(init?.body)) as CommandCall;
        commandCalls.push(body);
        if (options?.failFirstCommand503 === true && commandAttempt === 1) {
          return new Response(
            JSON.stringify({
              ok: false,
              status: 503,
              problem: {
                code: "transport/unavailable",
                category: "unavailable",
                message: "Service temporarily unavailable",
                correlationId: null,
                retryDisposition: "retryable",
                safeDetails: {},
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              commandId: `cmd_${commandAttempt}`,
              resolution: "Committed",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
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
                  projectId: PROJECT_ID,
                  name: "lgao",
                  lifecycle: "Open",
                  rootWorkspaceId: ROOT_WS,
                  revision: 1,
                  updatedAt: "2026-12-06T00:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("/api/v1/settings/models")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              providers: [],
              defaultSelection: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/permission-mode")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              workspaceId: ROOT_WS,
              mode: "Ask",
              humanLocked: false,
              revision: 0,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/clarifications")) {
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: { requests: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const value = url.includes("responsibility-tree")
        ? treeFixture
        : url.includes("attention")
          ? { rows: [] }
          : { entries: [] };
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

  return commandCalls;
};

function ModeControlProbe() {
  const studio = useStudio();
  return (
    <div>
      <button
        type="button"
        data-testid="probe-split-mode"
        onClick={() => studio.setStudioMode("split")}
      >
        split
      </button>
      <button
        type="button"
        data-testid="probe-stream-child"
        onClick={() => {
          studio.setStreamWorkspaceId(CHILD_WS);
          studio.setStudioMode("stream");
        }}
      >
        stream-child
      </button>
    </div>
  );
}

const renderStudioShell = () => {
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
              <SideRail route={route} onOpenProjects={vi.fn()} />
              <Topbar route={route} onOpenProjects={vi.fn()} />
              <ModeControlProbe />
              <RootWorkbenchPage route={route} />
            </StudioProvider>
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Child workspace conversation routing", () => {
  it("syncs streamWorkspaceId when selecting child in Graph and switching back to Stream, and keeps SideRail/Topbar aligned", async () => {
    const commandCalls = installMockBackend();
    renderStudioShell();

    await screen.findByLabelText("消息");
    const topbar = screen.getByRole("banner");
    const rail = screen.getByRole("navigation", { name: "主导航" });

    // Switch to Graph view and single-click the child workspace node
    fireEvent.click(within(topbar).getByRole("button", { name: "拓扑" }));
    const canvas = await screen.findByTestId("studio-topology-canvas");
    fireEvent.click(within(canvas).getByText("backend-dev"));

    // Switch back to Stream ("对话")
    fireEvent.click(within(topbar).getByRole("button", { name: "对话" }));

    expect(await screen.findByText("子工作区 · backend-dev")).toBeTruthy();
    expect(within(topbar).getByText("backend-dev")).toBeTruthy();
    const childRailBtn = within(rail).getByRole("button", {
      name: /backend-dev/,
    });
    const rootRailBtn = within(rail).getByRole("button", { name: /主工作区/ });
    expect(childRailBtn.getAttribute("aria-current")).toBe("true");
    expect(rootRailBtn.getAttribute("aria-current")).toBeNull();

    // Send message in child workspace stream
    const input = screen.getByLabelText("消息");
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(commandCalls[0]?.payload.targetWorkspaceId).toBe(CHILD_WS);
    expect(commandCalls[0]?.payload.bodyRef).toBe("你好");
  });

  it("clears both stream and inspected child selection when returning to root workspace", async () => {
    const commandCalls = installMockBackend();
    renderStudioShell();

    await screen.findByLabelText("消息");
    const rail = screen.getByRole("navigation", { name: "主导航" });
    fireEvent.click(within(rail).getByRole("button", { name: /backend-dev/ }));
    expect(await screen.findByText("子工作区 · backend-dev")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "返回主工作区" }));
    await waitFor(() => {
      expect(screen.queryByText("子工作区 · backend-dev")).toBeNull();
    });

    const childRailBtn = within(rail).getByRole("button", {
      name: /backend-dev/,
    });
    const rootRailBtn = within(rail).getByRole("button", { name: /主工作区/ });
    expect(childRailBtn.getAttribute("aria-current")).toBeNull();
    expect(rootRailBtn.getAttribute("aria-current")).toBe("true");

    const input = screen.getByLabelText("消息");
    fireEvent.change(input, { target: { value: "主区消息" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.payload.targetWorkspaceId).toBe(ROOT_WS);
  });

  it("routes message to selected child workspace in Split mode under StudioProvider", async () => {
    const commandCalls = installMockBackend();
    renderStudioShell();

    await screen.findByLabelText("消息");
    fireEvent.click(screen.getByTestId("probe-split-mode"));
    const canvas = await screen.findByTestId("studio-topology-canvas");
    fireEvent.click(within(canvas).getByText("backend-dev"));

    expect(await screen.findByText("子工作区 · backend-dev")).toBeTruthy();
    const input = screen.getByLabelText("消息");
    fireEvent.change(input, { target: { value: "分栏子区消息" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.commandType).toBe("SubmitHumanMessage");
    expect(commandCalls[0]?.payload.targetWorkspaceId).toBe(CHILD_WS);
    expect(commandCalls[0]?.payload.bodyRef).toBe("分栏子区消息");
  });

  it("isolates retry-locked pending submission so switching to child workspace sends the child message", async () => {
    const commandCalls = installMockBackend({ failFirstCommand503: true });
    renderStudioShell();

    await screen.findByLabelText("消息");
    const rootInput = screen.getByLabelText("消息");
    fireEvent.change(rootInput, { target: { value: "主区失败消息" } });
    fireEvent.keyDown(rootInput, { key: "Enter" });

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]?.payload.targetWorkspaceId).toBe(ROOT_WS);
    // Composer is now retry-locked in Root workspace
    await waitFor(() => {
      expect(
        (screen.getByLabelText("消息") as HTMLTextAreaElement).disabled,
      ).toBe(true);
    });

    // Switch stream to Child workspace
    fireEvent.click(screen.getByTestId("probe-stream-child"));
    expect(await screen.findByText("子工作区 · backend-dev")).toBeTruthy();

    const childInput = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(childInput.disabled).toBe(false);
    fireEvent.change(childInput, { target: { value: "子区新消息" } });
    fireEvent.keyDown(childInput, { key: "Enter" });

    await waitFor(() => expect(commandCalls).toHaveLength(2));
    expect(commandCalls[1]?.commandType).toBe("SubmitHumanMessage");
    expect(commandCalls[1]?.payload.targetWorkspaceId).toBe(CHILD_WS);
    expect(commandCalls[1]?.payload.bodyRef).toBe("子区新消息");
  });
});
