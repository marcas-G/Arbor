/**
 * P13-007 session wiring: LoginCard validation + memory-only session state,
 * the mechanical no-web-storage scan (frozen contract `01` §4), the global
 * unauthenticated gate on 401 view problems (EC-4), and the App integration
 * smoke (login → tree view via mocked transport → command panel wiring →
 * disconnect).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { LoginCard } from "../src/session/LoginCard.js";
import { SessionProvider, useSession } from "../src/session/SessionContext.js";

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

interface FetchMock {
  readonly mock: {
    readonly calls: ReadonlyArray<readonly [string, RequestInit]>;
  };
}

type FetchFn = ReturnType<typeof vi.fn<FetchImpl>> & FetchMock;

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const unauthenticatedProblem = {
  code: "auth/unauthenticated",
  category: "unauthenticated",
  message: "令牌无效或已过期",
  correlationId: null,
  retryDisposition: "non-retryable",
  safeDetails: {},
};

const directoryResponse = () =>
  jsonResponse(200, {
    ok: true,
    status: 200,
    body: {
      projects: [
        {
          projectId: "prj_demo",
          name: "Demo",
          lifecycle: "Open",
          rootWorkspaceId: "ws_root",
          revision: 0,
          updatedAt: "t",
        },
      ],
    },
  });

const viewResponse = (url: string) =>
  url === "/views/responsibility-tree"
    ? jsonResponse(200, {
        ok: true,
        status: 200,
        body: {
          value: {
            nodes: [
              {
                workspaceId: "ws_root",
                parentWorkspaceId: null,
                name: "root",
                status: "Open",
                subtreeAttention: { attention: 0, actionRequired: 0 },
              },
            ],
          },
          watermark: 1,
        },
      })
    : jsonResponse(200, {
        ok: true,
        status: 200,
        body: { value: { rows: [] }, watermark: 1 },
      });

function stubFetch(impl: FetchImpl): FetchFn {
  const fetchMock = vi.fn(
    (url: Parameters<FetchImpl>[0], init: Parameters<FetchImpl>[1] = {}) =>
      url === "/model-setup"
        ? Promise.resolve(jsonResponse(200, { configured: true }))
        : impl(url, init),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock as unknown as FetchFn;
}

/** W-02: pick a project via the rail ProjectSwitcher (URL is authority). */
async function switchProject(projectId: string): Promise<void> {
  fireEvent.click(screen.getByText("选择项目"));
  const panel = within(screen.getByRole("dialog", { name: "项目" }));
  fireEvent.click(
    await panel.findByRole("button", { name: "Demo" }, { timeout: 5000 }),
  );
  expect(projectId).toBe("prj_demo");
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("LoginCard", () => {
  function SessionProbe() {
    const session = useSession();
    return (
      <span data-testid="session-probe">
        {JSON.stringify({ token: session.token, actor: session.actor })}
      </span>
    );
  }

  it("keeps 连接 disabled on empty inputs and stores token+actor in memory on submit", () => {
    render(
      <SessionProvider>
        <LoginCard />
        <SessionProbe />
      </SessionProvider>,
    );
    const connect = screen.getByRole("button", {
      name: "连接",
    }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    // Local single-user form: the provider pre-seeds the local session —
    // the login card is only reached after an explicit disconnect (or a
    // real 401 from a configured multi-user deployment).
    expect(
      JSON.parse(screen.getByTestId("session-probe").textContent ?? "null"),
    ).toEqual({
      token: "local",
      actor: "user:local",
    });
    fireEvent.change(screen.getByLabelText("访问凭据"), {
      target: { value: "tok_1" },
    });
    // The actor field pre-fills with the remembered local principal; clear
    // it to prove the disabled gate, then re-enter.
    fireEvent.change(screen.getByLabelText("用户标识"), {
      target: { value: "" },
    });
    expect(connect.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("用户标识"), {
      target: { value: "human:root" },
    });
    expect(connect.disabled).toBe(false);
    fireEvent.click(connect);
    expect(
      JSON.parse(screen.getByTestId("session-probe").textContent ?? "null"),
    ).toEqual({
      token: "tok_1",
      actor: "human:root",
    });
  });

  it("extracts CLI #token= fragment into React memory and strips hash via history.replaceState", () => {
    const ephemeralToken = "a".repeat(64);
    history.replaceState(null, "", `/#token=${ephemeralToken}`);
    try {
      render(
        <SessionProvider>
          <SessionProbe />
        </SessionProvider>,
      );
      expect(
        JSON.parse(screen.getByTestId("session-probe").textContent ?? "null"),
      ).toEqual({
        token: ephemeralToken,
        actor: "user:local",
      });
      expect(window.location.hash).toBe("");
      expect(window.location.pathname).toBe("/");
    } finally {
      history.replaceState(null, "", "/");
    }
  });

  it("exchanges #token= and setSession credentials for HttpOnly cookie and posts /auth/logout on clearSession", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse(200, { ok: true })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const ephemeralToken = "c".repeat(64);
    history.replaceState(null, "", `/#token=${ephemeralToken}`);
    function Controls() {
      const session = useSession();
      return (
        <>
          <button
            type="button"
            onClick={() => session.setSession("next-tok", "user:alice")}
          >
            login
          </button>
          <button type="button" onClick={() => session.clearSession()}>
            logout
          </button>
        </>
      );
    }
    try {
      render(
        <SessionProvider>
          <Controls />
        </SessionProvider>,
      );
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/auth/exchange",
          expect.objectContaining({
            method: "POST",
            credentials: "same-origin",
            body: JSON.stringify({ token: ephemeralToken }),
          }),
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "login" }));
      expect(fetchMock).toHaveBeenCalledWith(
        "/auth/exchange",
        expect.objectContaining({
          method: "POST",
          credentials: "same-origin",
          body: JSON.stringify({ token: "next-tok" }),
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "logout" }));
      expect(fetchMock).toHaveBeenCalledWith(
        "/auth/logout",
        expect.objectContaining({
          method: "POST",
          credentials: "same-origin",
        }),
      );
    } finally {
      history.replaceState(null, "", "/");
    }
  });
});

describe("memory-only session (frozen contract 01 §4)", () => {
  it("App.tsx + session/** sources never touch web storage or cookies", () => {
    const srcRoot = join(process.cwd(), "src");
    const targets: string[] = [join(srcRoot, "App.tsx")];
    const collect = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          collect(path);
        } else if (/\.(ts|tsx|css)$/.test(entry)) {
          targets.push(path);
        }
      }
    };
    collect(join(srcRoot, "session"));
    expect(targets.length).toBeGreaterThan(1);
    const violations: string[] = [];
    for (const path of targets) {
      const source = readFileSync(path, { encoding: "utf8" });
      for (const forbidden of [
        "localStorage",
        "sessionStorage",
        "document.cookie",
      ]) {
        if (source.includes(forbidden)) {
          violations.push(`${path}: ${forbidden}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("session unauthenticated gate (EC-4, Web v1 shell)", () => {
  it("a 401 unauthenticated view problem blocks content and offers re-login", async () => {
    let resolveTreeResponse!: (response: Response) => void;
    let treeResponseState: "pending" | "resolved" = "pending";
    const pendingTreeResponse = new Promise<Response>((resolve) => {
      resolveTreeResponse = resolve;
    });
    const fetchMock = stubFetch((url) => {
      if (url === "/projects") return Promise.resolve(directoryResponse());
      if (url === "/views/responsibility-tree") return pendingTreeResponse;
      return Promise.resolve(viewResponse(url));
    });
    render(<App />);
    await waitFor(() => expect(screen.getByText("选择项目")).toBeTruthy());
    await switchProject("prj_demo");
    await waitFor(
      () =>
        expect(
          fetchMock.mock.calls.some(
            ([url]) => url === "/views/responsibility-tree",
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(treeResponseState).toBe("pending");
    await act(async () => {
      treeResponseState = "resolved";
      resolveTreeResponse(
        jsonResponse(401, {
          ok: false,
          status: 401,
          problem: unauthenticatedProblem,
        }),
      );
    });
    const fetchSnapshot = () =>
      fetchMock.mock.calls.map(([url, init]) => ({
        url,
        method: init.method ?? "GET",
        authorization:
          (init.headers as Record<string, string> | undefined)
            ?.Authorization === "Bearer tok_1"
            ? "test-token-present"
            : "missing-or-other",
      }));
    const domSnapshot = () => {
      const snapshot = document.body.cloneNode(true) as HTMLElement;
      for (const input of snapshot.querySelectorAll<HTMLInputElement>(
        "input",
      )) {
        const identity = [
          input.name,
          input.id,
          input.placeholder,
          input.getAttribute("aria-label") ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (identity.includes("token")) {
          input.value = "[redacted]";
          input.setAttribute("value", "[redacted]");
        }
      }
      return snapshot.innerHTML
        .replace(/Bearer\s+[^\s"'<>]+/giu, "Bearer [redacted]")
        .replace(/\btok_[A-Za-z0-9_-]+\b/gu, "[redacted-token]");
    };
    try {
      await waitFor(() => expect(screen.getByText("连接已失效")).toBeTruthy(), {
        timeout: 5000,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${detail}\nDOM: ${domSnapshot()}\n` +
          `fetch requests: ${JSON.stringify(fetchSnapshot())}\n` +
          `tree response: ${treeResponseState}`,
      );
    }
    expect(screen.queryByRole("heading", { name: "工作台" })).toBeNull();
    const call = fetchMock.mock.calls.find(
      ([url]) => url === "/views/responsibility-tree",
    );
    expect(call).toBeDefined();
    const [url, init] = call as unknown as [string, RequestInit];
    expect(url).toMatch(/^\/views\//);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer local",
    );
    fireEvent.click(screen.getByRole("button", { name: "重新登录" }));
    await waitFor(
      () => expect(screen.getByLabelText("访问凭据")).toBeTruthy(),
      { timeout: 5000 },
    );
    expect(screen.queryByText("连接已失效")).toBeNull();
  });
});

describe("Web v1 shell integration smoke (W-02)", () => {
  it("offers inline project creation directly inside Project Center without opening a separate page", async () => {
    stubFetch((url) =>
      Promise.resolve(
        url === "/projects"
          ? directoryResponse()
          : jsonResponse(200, {
              ok: true,
              status: 200,
              body: { value: { rows: [] }, watermark: 1 },
            }),
      ),
    );
    history.replaceState(null, "", "/");
    render(<App />);
    await waitFor(() => expect(screen.getByText("选择项目")).toBeTruthy());
    fireEvent.click(screen.getByText("选择项目"));
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    const dialog = screen.getByRole("dialog", { name: "项目" });
    expect(within(dialog).getByLabelText("项目名称")).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "创建项目" }),
    ).toBeTruthy();
    expect(
      within(dialog).getByRole("region", { name: "项目列表" }),
    ).toBeTruthy();
    expect(within(dialog).queryByText("← 返回项目列表")).toBeNull();
  });

  it("uses the same project center from the topbar on project routes without duplicating Arbor switcher on home", async () => {
    stubFetch((url) =>
      Promise.resolve(
        url === "/projects"
          ? directoryResponse()
          : jsonResponse(200, {
              ok: true,
              status: 200,
              body: { value: { rows: [] }, watermark: 1 },
            }),
      ),
    );
    history.replaceState(null, "", "/");
    const { unmount } = render(<App />);
    await waitFor(() => expect(screen.getByText("选择项目")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "切换项目" })).toBeNull();
    unmount();

    history.replaceState(null, "", "/p/prj_demo");
    render(<App />);
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "切换项目" },
        { timeout: 5000 },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    const dialog = screen.getByRole("dialog", { name: "项目" });
    expect(within(dialog).getByLabelText("项目名称")).toBeTruthy();
  });

  it("project switch routes to /p/:projectId → V4 rail & topbar navigation → locale toggle", async () => {
    stubFetch((url) =>
      Promise.resolve(
        url === "/projects" ? directoryResponse() : viewResponse(url),
      ),
    );
    history.replaceState(null, "", "/");
    render(<App />);
    await waitFor(() => expect(screen.getByText("选择项目")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /断开/ })).toBeNull();
    await switchProject("prj_demo");
    await waitFor(() => expect(location.pathname).toBe("/p/prj_demo"), {
      timeout: 5000,
    });
    const nav = within(screen.getByRole("navigation", { name: "主导航" }));
    fireEvent.click(nav.getByRole("button", { name: /待办/ }));
    expect(await screen.findByTestId("studio-triage-inbox")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "切换语言" }));
    expect(document.documentElement.lang).toBe("en");
    expect(nav.getByRole("button", { name: /Tasks/ })).toBeTruthy();
  });
});
