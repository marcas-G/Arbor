import type { TreeViewNode } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { BootstrapPage } from "../src/pages/bootstrap/BootstrapPage.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioCommandPalette } from "../src/studio/StudioCommandPalette.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { DiffFileViewer } from "../src/views/DiffFileViewer.js";
import { computeDiffFiles } from "../src/views/diffModel.js";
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

describe("Studio Inspector, Responsive Shell & Inline Project Creation", () => {
  it("StudioInspector scopes AcceptWorkOutcomeForm per workspace+work so switching nodes closes any open acceptance form", async () => {
    const nodeA: TreeViewNode = {
      ...(treeTypical.nodes[0] as TreeViewNode),
      currentWork: {
        workId: "wrk_accept_a" as never,
        objective: "工作项 A",
        status: "Open",
        revision: 2 as never,
      },
    };
    const nodeB: TreeViewNode = {
      ...(treeTypical.nodes[1] as TreeViewNode),
      currentWork: {
        workId: "wrk_accept_b" as never,
        objective: "工作项 B",
        status: "Open",
        revision: 4 as never,
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const bodyText = typeof init?.body === "string" ? init.body : "";
        if (url.includes("verification")) {
          const isB = bodyText.includes("wrk_accept_b");
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  verificationId: isB ? "ver_b" : "ver_a",
                  targetWorkRevision: isB ? 4 : 2,
                  verdict: "Pass",
                  criteriaResults: [],
                  evidenceRefs: [],
                },
                watermark: 1,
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
                projectId: "prj_studio",
                workspaceId: nodeA.workspaceId,
                workId: "wrk_accept_a",
                lifecycle: "Open",
                objective: "工作项 A",
                revision: 2,
              },
              watermark: 1,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const client = makeClient();
    const { rerender } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioInspector
                projectId="prj_studio"
                node={nodeA}
                onClose={vi.fn()}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    // Diff tab must not fetch legacy verification/work-detail; acceptance lives on Verify tab
    expect(screen.queryByRole("button", { name: "确认验收" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "验证" }));

    const openAcceptBtnA = await screen.findByRole("button", {
      name: "确认验收",
    });
    fireEvent.click(openAcceptBtnA);
    expect(screen.queryByRole("button", { name: "确认验收" })).toBeNull();

    rerender(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioInspector
                projectId="prj_studio"
                node={nodeB}
                onClose={vi.fn()}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(
      await screen.findByRole("button", { name: "确认验收" }),
    ).toBeTruthy();
  });

  it("closes StudioInspector via Topbar toggle / Ctrl+I even when opened from inside RootWorkbenchPage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("responsibility-tree")
          ? treeTypical
          : url.includes("attention")
            ? { rows: [] }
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

    function TopbarToggleProbe() {
      const studio = useStudio();
      return (
        <button
          type="button"
          data-testid="topbar-inspector-btn"
          aria-pressed={studio.inspectorOpen}
          onClick={studio.toggleInspector}
        >
          toggle-inspector
        </button>
      );
    }

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioProvider projectScopeKey="prj_studio">
                <TopbarToggleProbe />
                <RootWorkbenchPage
                  route={{ name: "workbench", projectId: "prj_studio" }}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByLabelText("消息");
    fireEvent.click(screen.getByTestId("topbar-inspector-btn"));
    expect(await screen.findByTestId("studio-inspector")).toBeTruthy();
    expect(
      screen.getByTestId("topbar-inspector-btn").getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(screen.getByTestId("topbar-inspector-btn"));
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
    expect(
      screen.getByTestId("topbar-inspector-btn").getAttribute("aria-pressed"),
    ).toBe("false");

    fireEvent.click(screen.getByTestId("topbar-inspector-btn"));
    expect(await screen.findByTestId("studio-inspector")).toBeTruthy();
    fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    expect(screen.queryByTestId("studio-inspector")).toBeNull();
  });

  it("falls back to mobile split layout on <768px mobile viewports even if studioMode was set to graph or inbox", async () => {
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 390,
    });
    window.dispatchEvent(new Event("resize"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("responsibility-tree")
          ? treeTypical
          : url.includes("attention")
            ? { rows: [] }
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

    try {
      render(
        <ThemeProvider>
          <I18nProvider>
            <QueryClientProvider client={makeClient()}>
              <SessionContext.Provider value={sessionValue}>
                <StudioProvider projectScopeKey="prj_studio">
                  <RootWorkbenchPage
                    route={{ name: "workbench", projectId: "prj_studio" }}
                  />
                </StudioProvider>
              </SessionContext.Provider>
            </QueryClientProvider>
          </I18nProvider>
        </ThemeProvider>,
      );

      await screen.findByLabelText("消息");
      fireEvent.keyDown(window, { key: "3", ctrlKey: true });
      expect(await screen.findByTestId("studio-triage-inbox")).toBeTruthy();
      fireEvent.keyDown(window, { key: "1", ctrlKey: true });
      expect(await screen.findByLabelText("消息")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: prevInnerWidth,
      });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("DiffFileViewer windows 1,200-line diffs and skips Shiki regexes on 40k-char minified lines without blocking", {
    timeout: 15_000,
  }, async () => {
    const minifiedLine = `const BUNDLE = ${Array.from({ length: 2200 }, (_, i) => `{k_${String(i)}:"v_${String(i)}"}`).join(",")};`;
    expect(minifiedLine.length).toBeGreaterThan(35_000);
    const oldLines = ["export const header = 1;"];
    const newLines = [
      "export const header = 1;",
      minifiedLine,
      ...Array.from(
        { length: 1200 },
        (_, idx) => `export const lineItem_${String(idx)} = ${String(idx)};`,
      ),
    ];
    const [largeDiff] = computeDiffFiles([
      {
        path: "src/generated/largeBundle.ts",
        status: "Modified",
        oldContent: oldLines.join("\n"),
        newContent: newLines.join("\n"),
      },
    ]);
    if (largeDiff === undefined) throw new Error("expected largeDiff");

    const [warmupDiff] = computeDiffFiles([
      {
        path: "src/warmup.ts",
        status: "Modified",
        oldContent: "const a = 1;\n",
        newContent: "const a = 2;\n",
      },
    ]);
    if (warmupDiff === undefined) throw new Error("expected warmupDiff");
    const warmup = render(
      <ThemeProvider>
        <I18nProvider>
          <DiffFileViewer file={warmupDiff} mode="unified" />
        </I18nProvider>
      </ThemeProvider>,
    );
    await waitFor(() => {
      expect(
        document.querySelector("[data-syntax-ready='true']"),
      ).not.toBeNull();
    });
    warmup.unmount();

    const startMs = performance.now();
    render(
      <ThemeProvider>
        <I18nProvider>
          <DiffFileViewer file={largeDiff} mode="split" />
        </I18nProvider>
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(
        document.querySelector("[data-syntax-ready='true']"),
      ).not.toBeNull();
    });
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(4000);

    // Minified >500-char line skips Shiki tokenization while normal lines highlight
    const minifiedNode = screen.getByText(/const BUNDLE =/);
    expect(minifiedNode.getAttribute("style") ?? "").not.toContain(
      "--shiki-token-",
    );

    const moreBtn = screen.getByRole("button", { name: /展开更多差异行/ });
    expect(moreBtn.textContent).toContain("803");
    expect(screen.queryByText(/lineItem_550/)).toBeNull();

    fireEvent.click(moreBtn);
    expect(screen.getAllByText(/lineItem_550/).length).toBeGreaterThanOrEqual(
      1,
    );
  });

  it("BootstrapPage preserves CreateProjectForm state across empty /projects resolution, uses profile placeholder, and avoids shortcut hijack or stray separator when projectScopeKey=null", async () => {
    let resolveProjects: ((res: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: unknown) => {
        const url = String(input);
        if (url === "/projects") {
          return new Promise<Response>((resolve) => {
            resolveProjects = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              body: {
                profiles: [
                  {
                    resourceProfileRef: "local-files",
                    version: "1",
                    displayName: "Project files",
                    available: true,
                  },
                ],
                conversationOnlySupported: true,
                directorySelectionSupported: false,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider
              value={{ ...sessionValue, projectId: null }}
            >
              <StudioProvider projectScopeKey={null}>
                <BootstrapPage onSubmitted={vi.fn()} />
                <StudioCommandPalette
                  open={true}
                  onOpenChange={vi.fn()}
                  route={null}
                  workspaces={[]}
                  onOpenProjects={vi.fn()}
                  onOpenSettingsModal={vi.fn()}
                />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(document.querySelectorAll("[cmdk-separator]")).toHaveLength(0);

    const tabSwitchEvent = new KeyboardEvent("keydown", {
      key: "1",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(tabSwitchEvent);
    expect(tabSwitchEvent.defaultPrevented).toBe(false);

    // Must NOT mount CreateProjectForm while /projects is still pending (prevents flicker & wasted GET /project-resources)
    expect(screen.queryByLabelText("项目名称")).toBeNull();

    resolveProjects?.(
      new Response(JSON.stringify({ ok: true, body: { projects: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    expect(
      await screen.findByText("还没有项目，可以先创建一个项目。"),
    ).toBeTruthy();
    const nameInput = (await screen.findByLabelText(
      "项目名称",
    )) as HTMLInputElement;
    expect(nameInput.placeholder).toBe("输入项目名称，例如：支付网关改造");
    fireEvent.change(nameInput, { target: { value: "首启不丢输入" } });
    expect(nameInput.value).toBe("首启不丢输入");
  });

  it("omits all ⌘ and Ctrl/Cmd UI badges/tooltips, opens Settings modal directly from SideRail when route=null, and expands New Project inline on BootstrapPage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: unknown) => {
        const url = String(input);
        if (url === "/projects") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ok: true,
                body: {
                  projects: [
                    {
                      projectId: "prj_existing",
                      name: "已有研发仓库",
                      lifecycle: "Open",
                      rootWorkspaceId: "ws_existing",
                      revision: 1,
                      updatedAt: "2026-12-01T10:00:00.000Z",
                      directoryPath: "/home/dev/repo",
                      resourceSource: {
                        _tag: "Profile",
                        resourceProfileRef: "dir",
                        version: "1",
                      },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              body: {
                profiles: [],
                conversationOnlySupported: false,
                directorySelectionSupported: true,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );

    function SettingsProbe() {
      const studio = useStudio();
      return (
        <span data-testid="settings-modal-open">
          {String(studio.settingsModalOpen)}
        </span>
      );
    }

    function Harness({ paletteOpen }: { readonly paletteOpen: boolean }) {
      return (
        <ThemeProvider>
          <I18nProvider>
            <QueryClientProvider client={makeClient()}>
              <SessionContext.Provider
                value={{ ...sessionValue, projectId: null }}
              >
                <StudioProvider projectScopeKey={null}>
                  <SideRail route={null} onOpenProjects={vi.fn()} />
                  <Topbar
                    route={{ name: "workbench", projectId: "prj_existing" }}
                    onOpenProjects={vi.fn()}
                  />
                  <BootstrapPage onSubmitted={vi.fn()} />
                  <StudioCommandPalette
                    open={paletteOpen}
                    onOpenChange={vi.fn()}
                    route={{ name: "workbench", projectId: "prj_existing" }}
                    workspaces={treeTypical.nodes}
                    onOpenProjects={vi.fn()}
                    onOpenSettingsModal={vi.fn()}
                  />
                  <SettingsProbe />
                </StudioProvider>
              </SessionContext.Provider>
            </QueryClientProvider>
          </I18nProvider>
        </ThemeProvider>
      );
    }

    const { container, rerender } = render(<Harness paletteOpen={false} />);

    expect(
      await screen.findByRole("article", { name: "已有研发仓库" }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "已有项目" })).toBeTruthy();
    expect(screen.queryByLabelText("项目目录")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    expect(await screen.findByLabelText("项目目录")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "已有项目" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "已有研发仓库" })).toBeTruthy();
    expect(screen.queryByLabelText("暂不绑定文件夹")).toBeNull();
    expect(screen.queryByRole("radio", { name: "仅对话" })).toBeNull();

    expect(screen.getByTestId("settings-modal-open").textContent).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: /^设置/u }));
    expect(screen.getByTestId("settings-modal-open").textContent).toBe("true");

    rerender(<Harness paletteOpen={true} />);
    await screen.findByText("打开设置…");
    const fullText = document.body.textContent ?? "";
    expect(fullText).not.toContain("⌘");
    expect(fullText.toLowerCase()).not.toContain("ctrl");
    for (const el of Array.from(
      container.ownerDocument.querySelectorAll("[title], [aria-label]"),
    )) {
      const attrs = `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`;
      expect(attrs).not.toContain("⌘");
      expect(attrs.toLowerCase()).not.toContain("ctrl");
    }
  });
});
