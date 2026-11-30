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

async function login(actor = "human:root", token = "tok_1"): Promise<void> {
  // The app now opens pre-authenticated (local single-user form); the login
  // card is reached via an explicit disconnect.
  fireEvent.click(
    await screen.findByRole("button", { name: /断开/ }, { timeout: 5000 }),
  );
  await waitFor(() => expect(screen.getByLabelText("访问凭据")).toBeTruthy());
  fireEvent.change(screen.getByLabelText("访问凭据"), {
    target: { value: token },
  });
  fireEvent.change(screen.getByLabelText("用户标识"), {
    target: { value: actor },
  });
  fireEvent.click(screen.getByRole("button", { name: "连接" }));
  await waitFor(() => expect(screen.getByText("当前项目")).toBeTruthy());
}

/** W-02: pick a project via the rail ProjectSwitcher (URL is authority). */
async function switchProject(projectId: string): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: /当前项目.*选择项目/u }));
  const panel = within(screen.getByRole("dialog", { name: "项目中心" }));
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
    await login();
    await switchProject("prj_demo");
    const treeLinks = screen.getAllByRole("link", { name: /项目结构/ });
    fireEvent.click(treeLinks[0] as HTMLElement);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url]) => url === "/views/responsibility-tree",
        ),
      ).toBe(true),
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
      "Bearer tok_1",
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
  it("offers project creation directly from the project switcher", async () => {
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
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /当前项目.*选择项目/u }),
      ).toBeTruthy(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /当前项目.*选择项目/u }),
    );
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    const dialog = screen.getByRole("dialog", { name: "新建项目" });
    expect(within(dialog).getByLabelText("项目名称")).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "创建项目" }),
    ).toBeTruthy();
  });

  it("uses the same project center from the compact topbar", async () => {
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
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "打开项目中心" },
        { timeout: 5000 },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    const dialog = screen.getByRole("dialog", { name: "新建项目" });
    expect(within(dialog).getByLabelText("项目名称")).toBeTruthy();
  });

  it("login → project switch routes to /p/:projectId → rail nav → disconnect returns to login", async () => {
    stubFetch((url) =>
      Promise.resolve(
        url === "/projects" ? directoryResponse() : viewResponse(url),
      ),
    );
    history.replaceState(null, "", "/");
    render(<App />);
    await login();
    expect(screen.getByText("已连接")).toBeTruthy();
    expect(screen.queryByText("human:root")).toBeNull();
    await switchProject("prj_demo");
    await waitFor(
      () =>
        expect(screen.getByRole("heading", { name: "工作台" })).toBeTruthy(),
      { timeout: 5000 },
    );
    expect(location.pathname).toBe("/p/prj_demo");
    const treeLinks = screen.getAllByRole("link", { name: /项目结构/ });
    expect((treeLinks[0] as HTMLAnchorElement).getAttribute("href")).toBe(
      "/p/prj_demo/tree",
    );
    const ctrlClickEvent = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    treeLinks[0]?.dispatchEvent(ctrlClickEvent);
    expect(ctrlClickEvent.defaultPrevented).toBe(false);
    expect(location.pathname).toBe("/p/prj_demo");

    fireEvent.click(treeLinks[0] as HTMLElement);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { level: 1, name: "项目结构" }),
      ).toBeTruthy(),
    );
    expect(location.pathname).toBe("/p/prj_demo/tree");

    fireEvent.click(screen.getByRole("button", { name: "切换语言" }));
    expect(document.documentElement.lang).toBe("en");
    expect(
      screen.getAllByRole("link", { name: /Structure/ }).length,
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Access Token")).toBeTruthy(),
    );
  });
});
