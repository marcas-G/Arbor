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
import { AcceptWorkOutcomeForm } from "../src/commands/forms/AcceptWorkOutcomeForm.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { LocalPreviewCard } from "../src/views/LocalPreviewCard.js";
import {
  type ProjectedChangedFile,
  type ProjectedVerifierSummary,
  WorkDiffReviewPanel,
} from "../src/views/WorkDiffReviewPanel.js";
import { verificationEligible, workDetailCurrent } from "./fixtures/work.js";

const sessionValue = {
  token: "tok_preview",
  actor: "user:local",
  projectId: "prj_1",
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
  vi.restoreAllMocks();
});

describe("F3.1 LocalPreviewCard — controlled sandbox web service preview", () => {
  it("renders inactive empty state when no port is registered and handles 404 on manual sync without fake ports", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("Not Found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <LocalPreviewCard
              projectId="prj_1"
              workspaceId="ws_alpha"
              workspaceName="支付网关子工作区"
              activeExecutionPresent={true}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(screen.getByText("支付网关子工作区")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /刷新预览状态/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "/api/v1/workspaces/ws_alpha/preview",
    );
    expect(screen.queryByRole("link", { name: /打开隔离预览/ })).toBeNull();
  });

  it("displays owning Workspace Name badge, toggles 127.0.0.1 preview via POST /api/v1/workspaces/:id/preview, and enforces rel=noopener noreferrer", async () => {
    let enabled = false;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (
          url === "/api/v1/workspaces/ws_pay/preview" &&
          init?.method === "POST"
        ) {
          const payload = JSON.parse(String(init.body)) as {
            readonly enabled?: boolean;
            readonly port: number;
          };
          enabled = payload.enabled !== false;
          const session = {
            workspaceId: "ws_pay",
            sandboxPort: payload.port,
            previewUrl: enabled ? "http://127.0.0.1:45173" : "",
            status: enabled ? "Active" : "Stopped",
            startedAt: "2026-12-08T00:00:00Z",
          };
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                ...session,
                session,
                sessions: enabled ? [session] : [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              session: null,
              sessions: enabled
                ? [
                    {
                      workspaceId: "ws_pay",
                      sandboxPort: 5173,
                      previewUrl: "http://127.0.0.1:45173",
                      status: "Active",
                      startedAt: "2026-12-08T00:00:00Z",
                    },
                  ]
                : [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <LocalPreviewCard
              projectId="prj_1"
              workspaceId="ws_pay"
              workspaceName="支付网关子工作区"
              activeExecutionPresent={true}
              initialPorts={[
                {
                  internalPort: 5173,
                  label: "Vite Dev Server",
                  enabled: false,
                  isolatedOriginUrl: null,
                  hmrSupported: true,
                },
              ]}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(screen.getByText("支付网关子工作区")).toBeTruthy();
    expect(screen.getByText(":5173")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /打开隔离预览/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /开启本机隔离预览/ }));
    const openLink = await screen.findByRole("link", {
      name: /在新标签页打开隔离预览/,
    });
    expect(openLink.getAttribute("href")).toBe("http://127.0.0.1:45173/");
    expect(openLink.getAttribute("target")).toBe("_blank");
    expect(openLink.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getByText(/HMR/)).toBeTruthy();
  });

  it("rejects non-loopback or unsafe URLs and automatically marks preview closed when activeExecution stops", async () => {
    const { rerender } = render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <LocalPreviewCard
              projectId="prj_1"
              workspaceId="ws_ui"
              workspaceName="管理台工作区"
              activeExecutionPresent={true}
              initialPorts={[
                {
                  internalPort: 5173,
                  enabled: true,
                  isolatedOriginUrl: "http://192.168.1.20:5173",
                  hmrSupported: true,
                },
                {
                  internalPort: 3000,
                  enabled: true,
                  isolatedOriginUrl: "http://127.0.0.1:43000",
                  hmrSupported: true,
                },
              ]}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    const links = screen.getAllByRole("link", {
      name: /在新标签页打开隔离预览/,
    });
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("http://127.0.0.1:43000/");

    rerender(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <LocalPreviewCard
              projectId="prj_1"
              workspaceId="ws_ui"
              workspaceName="管理台工作区"
              activeExecutionPresent={false}
              initialPorts={[
                {
                  internalPort: 3000,
                  enabled: true,
                  isolatedOriginUrl: "http://127.0.0.1:43000",
                  hmrSupported: true,
                },
              ]}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(screen.getByText(/预览已随运行停止关闭/)).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: /在新标签页打开隔离预览/ }),
    ).toBeNull();
  });
});

describe("F3.2 WorkDiffReviewPanel & DiffFileViewer — multi-file diff + Independent Verifier review", () => {
  const sampleFiles: ReadonlyArray<ProjectedChangedFile> = [
    {
      path: "src/auth/tokenGuard.ts",
      status: "Modified",
      oldContent: [
        "export function verifyToken(raw: string): boolean {",
        "  return raw.length > 0;",
        "}",
      ].join("\n"),
      newContent: [
        "export function verifyToken(raw: string): boolean {",
        "  const trimmed = raw.trim();",
        '  return trimmed.startsWith("arb_") && trimmed.length > 12;',
        "}",
      ].join("\n"),
    },
    {
      path: "src/auth/legacySession.ts",
      status: "Deleted",
      oldContent: "export const LEGACY_FLAG = true;\n",
      newContent: "",
    },
    {
      path: "src/auth/types.ts",
      oldPath: "src/auth/contracts.ts",
      status: "Renamed",
      oldContent: "export type SessionId = string;\n",
      newContent:
        "export type SessionId = string & { readonly _brand: 'SessionId' };\n",
    },
  ];

  const sampleVerifier: ProjectedVerifierSummary = {
    commands: [
      {
        command: "pnpm --filter @arbor/auth test",
        exitCode: 0,
        durationMs: 1420,
        cwd: "/workspace/repo",
      },
    ],
    logExcerpt:
      "✓ test/tokenGuard.test.ts (4 tests) 18ms\nTest Files 1 passed (1)",
  };

  it("renders Changed File Tree with +added/-removed counters, toggles Unified/Split views, lazy-loads Prism syntax coloring, and co-locates Independent Verifier summary", async () => {
    localStorage.setItem("arbor.theme.v1", "dark");
    render(
      <ThemeProvider>
        <I18nProvider>
          <WorkDiffReviewPanel
            work={workDetailCurrent}
            verification={verificationEligible}
            diffFiles={sampleFiles}
            verifierSummary={sampleVerifier}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    const fileTree = screen.getByRole("navigation", { name: /改动文件树/ });
    expect(within(fileTree).getByText("src/auth/tokenGuard.ts")).toBeTruthy();
    expect(within(fileTree).getByText("修改")).toBeTruthy();
    expect(within(fileTree).getByText("删除")).toBeTruthy();
    expect(within(fileTree).getByText("重命名")).toBeTruthy();
    expect(within(fileTree).getByText("+2")).toBeTruthy();
    expect(within(fileTree).getAllByText("-1").length).toBeGreaterThanOrEqual(
      1,
    );

    // Wait for lazy-loaded prism-react-renderer tokens
    await waitFor(() => {
      expect(
        document.querySelector('[data-syntax-ready="true"]'),
      ).not.toBeNull();
    });

    // Switch to Split view mode
    fireEvent.click(screen.getByRole("button", { name: "分栏对比" }));
    expect(document.querySelector('[data-diff-mode="split"]')).not.toBeNull();

    // Switch selected file in tree
    fireEvent.click(within(fileTree).getByText("src/auth/types.ts"));
    expect(screen.getByText(/src\/auth\/contracts\.ts/)).toBeTruthy();

    // Co-located Independent Verifier Summary
    expect(screen.getByText("pnpm --filter @arbor/auth test")).toBeTruthy();
    expect(screen.getByText(/退出码 0/)).toBeTruthy();
    expect(screen.getByText("10 视图 ×3 fixture 全部可渲染")).toBeTruthy();

    // Expand verifier log excerpt
    fireEvent.click(screen.getByText(/展开验证日志摘要/));
    expect(
      screen.getByText(/test\/tokenGuard\.test\.ts \(4 tests\)/),
    ).toBeTruthy();
  });

  it("mounts inside AcceptWorkOutcomeForm in English locale and preserves frozen AcceptWorkOutcome command submission", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          body: { commandId: "cmd_acc", resolution: "Committed" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <AcceptWorkOutcomeForm
          actor="human:root"
          projectId="prj_1"
          workId={workDetailCurrent.workId}
          targetWorkRevision={workDetailCurrent.revision}
          verificationId="ver_018f6a2e-0000-7000-8000-0000000000d1"
          work={workDetailCurrent}
          verification={verificationEligible}
          diffFiles={sampleFiles}
          verifierSummary={sampleVerifier}
          onSubmitted={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(
      screen.getByRole("navigation", { name: /Changed Files/i }),
    ).toBeTruthy();
    expect(screen.getByText("Exit 0")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Record Acceptance" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("parses projected unifiedDiff git patches directly from WorkDetailRes DTO", async () => {
    const unifiedDiff = [
      "--- a/src/server/previewGateway.ts",
      "+++ b/src/server/previewGateway.ts",
      "@@ -1,2 +1,3 @@",
      " export const PREVIEW_HOST = '127.0.0.1';",
      "-export const ALLOW_LAN = true;",
      "+export const ALLOW_LAN = false;",
      "+export const ISOLATE_ORIGIN = true;",
    ].join("\n");

    render(
      <ThemeProvider>
        <I18nProvider>
          <WorkDiffReviewPanel
            work={
              {
                ...workDetailCurrent,
                unifiedDiff,
              } as typeof workDetailCurrent
            }
            verification={verificationEligible}
          />
        </I18nProvider>
      </ThemeProvider>,
    );

    const fileTree = screen.getByRole("navigation", { name: /改动文件树/ });
    expect(
      within(fileTree).getByText("src/server/previewGateway.ts"),
    ).toBeTruthy();
    expect(within(fileTree).getByText("+2")).toBeTruthy();
    expect(within(fileTree).getAllByText("-1").length).toBeGreaterThanOrEqual(
      1,
    );
  });
});
