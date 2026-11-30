import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchProjectDirectory,
  fetchProjectResources,
} from "../src/api/transport.js";
import { submitCommand } from "../src/commands/submitCommand.js";
import {
  connectInvalidation,
  RECONNECT_DELAYS_MS,
} from "../src/data/invalidation.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { AppProviders } from "../src/providers/AppProviders.js";
import { LoginCard } from "../src/session/LoginCard.js";
import {
  SessionContext,
  type SessionContextValue,
  useSession,
} from "../src/session/SessionContext.js";
import { DisconnectedBanner } from "../src/shell/DisconnectedBanner.js";
import { ProjectPanel } from "../src/shell/ProjectPanel.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("WS bounded exponential backoff & DisconnectedBanner", () => {
  it("retries at 1s, 2s, 4s, 8s (max 4 attempts), stops probing, and manual reconnect resets attempts", () => {
    vi.useFakeTimers();
    const sockets: Array<{
      onopen: (() => void) | null;
      onclose: (() => void) | null;
    }> = [];
    class FailingWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = () => undefined;
      close = () => undefined;
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", FailingWebSocket);

    const onDisconnected = vi.fn();
    const connection = connectInvalidation(
      "ws://127.0.0.1:8787/ws",
      {
        onInvalidate: () => undefined,
        onDisconnected,
      },
      {
        firstView: {
          token: "tok_1",
          view: "attention",
          request: { projectId: "prj_1" },
        },
      },
    );

    expect(RECONNECT_DELAYS_MS).toEqual([1000, 2000, 4000, 8000]);
    expect(sockets).toHaveLength(1);

    // Initial attempt closes -> schedules 1000ms
    sockets[0]?.onclose?.();
    expect(onDisconnected).not.toHaveBeenCalled();

    for (let i = 0; i < RECONNECT_DELAYS_MS.length; i += 1) {
      const delay = RECONNECT_DELAYS_MS[i] as number;
      vi.advanceTimersByTime(delay - 1);
      expect(sockets).toHaveLength(i + 1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(i + 2);
      sockets[i + 1]?.onclose?.();
    }

    // After 4 backoff retries (5 total socket attempts), onDisconnected fires and probing stops
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(5);

    // Explicit manual reconnect opens a fresh socket immediately
    connection.reconnect();
    expect(sockets).toHaveLength(6);
    connection.close();
  });

  it("shows DisconnectedBanner after 4 failed WS retries while preserving projectId, and reconnects on click", async () => {
    vi.useFakeTimers();
    const sockets: Array<{
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose: (() => void) | null;
    }> = [];
    class ControlledWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = () => {
        this.onmessage?.({
          data: JSON.stringify({
            ok: true,
            status: 200,
            body: { value: {}, watermark: 1 },
          }),
        });
      };
      close = () => undefined;
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", ControlledWebSocket);

    function SessionProbe() {
      const session = useSession();
      return (
        <div>
          <button
            type="button"
            onClick={() => session.setProjectId("prj_keep")}
          >
            Select Project
          </button>
          <span data-testid="project-id">{session.projectId ?? "none"}</span>
        </div>
      );
    }

    render(
      <I18nProvider>
        <AppProviders>
          <DisconnectedBanner />
          <SessionProbe />
        </AppProviders>
      </I18nProvider>,
    );

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Select Project" }));
    });
    expect(screen.getByTestId("project-id").textContent).toBe("prj_keep");
    expect(sockets).toHaveLength(1);

    // Exhaust initial + 4 retries
    act(() => {
      sockets[0]?.onclose?.();
      for (const delay of RECONNECT_DELAYS_MS) {
        vi.advanceTimersByTime(delay);
        sockets[sockets.length - 1]?.onclose?.();
      }
    });

    expect(screen.getByText("连接已中断")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新连接" })).toBeTruthy();
    expect(screen.getByTestId("project-id").textContent).toBe("prj_keep");

    // Manual reconnect succeeds and hides banner
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
      sockets[sockets.length - 1]?.onopen?.();
    });
    expect(screen.queryByText("连接已中断")).toBeNull();
  });
});

describe("Unified 401 escalation & Gate ergonomics", () => {
  it("escalates 401 across fetchProjectDirectory, fetchProjectResources, and submitCommand including non-JSON 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response("Unauthorized plain text", { status: 401 }),
      ),
    );

    const onDirUnauth = vi.fn();
    const dirRes = await fetchProjectDirectory({
      token: "expired",
      onUnauthenticated: onDirUnauth,
    });
    expect(dirRes.ok).toBe(false);
    expect(onDirUnauth).toHaveBeenCalledTimes(1);

    const onResUnauth = vi.fn();
    const catRes = await fetchProjectResources({
      token: "expired",
      onUnauthenticated: onResUnauth,
    });
    expect(catRes.ok).toBe(false);
    expect(onResUnauth).toHaveBeenCalledTimes(1);

    const onCmdUnauth = vi.fn();
    const cmdRes = await submitCommand(
      {
        commandType: "RenameProject",
        commandId: "cmd_1",
        projectId: "prj_1",
        actor: "user:test",
        issuedAt: "2026-11-29T00:00:00.000Z",
        payload: { name: "x", expectedRevision: 0 },
      },
      "expired",
      onCmdUnauth,
    );
    expect(cmdRes.ok).toBe(false);
    expect(onCmdUnauth).toHaveBeenCalledTimes(1);
  });

  it("renders LoginCard with password input inside centered main shell, and the empty project picker hides filters without fabricating user:root", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input) === "/projects"
          ? new Response(JSON.stringify({ ok: true, body: { projects: [] } }), {
              status: 200,
            })
          : new Response(
              JSON.stringify({
                ok: true,
                body: { profiles: [] },
              }),
              { status: 200 },
            ),
      ),
    );

    const noActorSession: SessionContextValue = {
      token: "local",
      actor: null,
      projectId: null,
      unauthenticatedProblem: null,
      setSession: () => undefined,
      clearSession: () => undefined,
      setProjectId: () => undefined,
      reportUnauthenticated: () => undefined,
    };

    const loginView = render(
      <I18nProvider>
        <SessionContext.Provider value={noActorSession}>
          <LoginCard />
        </SessionContext.Provider>
      </I18nProvider>,
    );
    expect(screen.getByLabelText("访问凭据").getAttribute("type")).toBe(
      "password",
    );
    expect(loginView.container.querySelector("main")).not.toBeNull();
    loginView.unmount();

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider value={noActorSession}>
            <ProjectPanel
              open
              route={null}
              onClose={() => {}}
              onChooseProject={() => {}}
              onProjectCreated={() => {}}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText("还没有项目，可以先创建一个项目。")).toBeTruthy(),
    );
    // Zero projects -> search input and archived checkbox hidden
    expect(screen.queryByLabelText("筛选项目")).toBeNull();
    expect(screen.queryByLabelText("显示已归档项目")).toBeNull();
    // Missing actor -> shows explicit missing-actor message instead of fabricating "user:root"
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    expect(screen.getByText("当前会话不可用")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "创建项目" })).toBeNull();
  });
});
