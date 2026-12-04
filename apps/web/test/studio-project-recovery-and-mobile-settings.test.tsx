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
import { BootstrapPage } from "../src/pages/bootstrap/BootstrapPage.js";
import { SelfHealingBlockCard } from "../src/problems/SelfHealingBlockCard.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { MobileTabbar } from "../src/shell/MobileTabbar.js";
import { ProjectPanel } from "../src/shell/ProjectPanel.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { WorkDetailView } from "../src/views/WorkDetailView.js";

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Inline Project Fallbacks, Session Sync, Mobile Settings & Sticky Drawer", () => {
  it("falls back to folder basename when custom project name is cleared before submit, and syncs session.projectId when reopening an existing bound directory on BootstrapPage", async () => {
    const setProjectId = vi.fn();
    const onSubmitted = vi.fn();
    const commandEnvelopes: Array<Record<string, unknown>> = [];
    let returnExisting = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/projects") {
          return new Response(
            JSON.stringify({ ok: true, body: { projects: [] } }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url === "/project-resources") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                profiles: [],
                conversationOnlySupported: false,
                directorySelectionSupported: true,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/project-directories" && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: returnExisting
                ? {
                    path: "/home/dev/existing-app",
                    name: "existing-app",
                    selection: {
                      _tag: "Profile",
                      resourceProfileRef: "dir_existing",
                      version: "1",
                    },
                    existingProject: {
                      projectId: "prj_existing_bound",
                      name: "已有绑定工程",
                      lifecycle: "Open",
                      rootWorkspaceId: "ws_existing_bound",
                    },
                  }
                : {
                    path: "/home/dev/my-app",
                    name: "my-app",
                    selection: {
                      _tag: "Profile",
                      resourceProfileRef: "dir_my_app",
                      version: "1",
                    },
                    existingProject: null,
                  },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/commands") {
          const envelope = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          commandEnvelopes.push(envelope);
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                commandId: envelope.commandId,
                resolution: "Committed",
                result: { projectId: envelope.projectId },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider
              value={{
                token: "tok_test",
                actor: "user:local",
                projectId: null,
                unauthenticatedProblem: null,
                setSession: () => undefined,
                clearSession: () => undefined,
                setProjectId,
                reportUnauthenticated: vi.fn(),
              }}
            >
              <BootstrapPage onSubmitted={onSubmitted} />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const dirInput = await screen.findByLabelText("项目目录");
    const nameInput = screen.getByLabelText("项目名称") as HTMLInputElement;

    // Enter directory -> auto-fills "my-app" -> customize to "临时名称" -> clear back to ""
    fireEvent.change(dirInput, { target: { value: "/home/dev/my-app" } });
    expect(nameInput.value).toBe("my-app");
    fireEvent.change(nameInput, { target: { value: "临时名称" } });
    expect(nameInput.value).toBe("临时名称");
    fireEvent.change(nameInput, { target: { value: "" } });
    expect(nameInput.value).toBe("");

    // Submit with cleared name -> falls back to folder basename instead of failing Zod validation
    fireEvent.click(screen.getByRole("button", { name: "开始使用" }));
    await waitFor(() => expect(commandEnvelopes).toHaveLength(1));
    expect(screen.queryByText("项目名称必填")).toBeNull();
    expect(
      (commandEnvelopes[0]?.payload as { readonly name?: string } | undefined)
        ?.name,
    ).toBe("my-app");

    unmount();

    // Now test reopening an already-bound directory from BootstrapPage -> must call setProjectId + navigate
    returnExisting = true;
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider
              value={{
                token: "tok_test",
                actor: "user:local",
                projectId: null,
                unauthenticatedProblem: null,
                setSession: () => undefined,
                clearSession: () => undefined,
                setProjectId,
                reportUnauthenticated: vi.fn(),
              }}
            >
              <BootstrapPage onSubmitted={onSubmitted} />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const reopenDirInput = await screen.findByLabelText("项目目录");
    fireEvent.change(reopenDirInput, {
      target: { value: "/home/dev/existing-app" },
    });
    // Also clear name to verify reopening works with empty custom name
    fireEvent.change(screen.getByLabelText("项目名称"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开始使用" }));

    await waitFor(() =>
      expect(setProjectId).toHaveBeenCalledWith("prj_existing_bound"),
    );
    expect(window.location.pathname).toBe("/p/prj_existing_bound");
  });

  it("navigates and updates session.projectId when creating a newly bound project from LegacyUnknown SelfHealingBlockCard, and omits raw OutcomeUnknown / revision-advance hints", async () => {
    const setProjectId = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/project-resources") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                profiles: [
                  {
                    resourceProfileRef: "dir_rebound",
                    version: "1",
                    displayName: "Bound Directory",
                    available: true,
                  },
                ],
                conversationOnlySupported: false,
                directorySelectionSupported: false,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/commands") {
          const envelope = JSON.parse(String(init?.body)) as {
            readonly commandId: string;
            readonly projectId: string;
          };
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                commandId: envelope.commandId,
                resolution: "Committed",
                result: { projectId: envelope.projectId },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider
              value={{
                token: "tok_test",
                actor: "user:local",
                projectId: "prj_legacy",
                unauthenticatedProblem: null,
                setSession: () => undefined,
                clearSession: () => undefined,
                setProjectId,
                reportUnauthenticated: vi.fn(),
              }}
            >
              <SelfHealingBlockCard
                scenario={{ kind: "sealed-readonly", targetType: "project" }}
                projectId="prj_legacy"
                workspaceId="ws_legacy"
              />
              <SelfHealingBlockCard
                scenario={{
                  kind: "outcome-unknown",
                  executionId: "exe_u1",
                  actionSummary: "npm publish",
                }}
                projectId="prj_legacy"
                workspaceId="ws_legacy"
              />
              <WorkDetailView
                view={{
                  projectId: "prj_legacy" as never,
                  workspaceId: "ws_legacy" as never,
                  workId: "wrk_1" as never,
                  lifecycle: "Open",
                  objective: "验证故障恢复文案",
                  why: "检验原位恢复提示",
                  completionExpectation: "支持原位恢复并保留既有成果",
                  revision: 2 as never,
                  terminalProviderFailure: {
                    kind: "TerminalProviderFailure",
                    workId: "wrk_1" as never,
                    failureCode: "RateLimited",
                    occurredAt: "2026-12-01T12:00:00.000Z",
                    workRevision: 2 as never,
                  },
                }}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    // No raw "OutcomeUnknown" in card headings and no "推进新修订版本" instruction
    expect(
      screen.getByRole("heading", { name: "外部副作用结果未确认" }),
    ).toBeTruthy();
    expect(document.body.textContent ?? "").not.toContain("OutcomeUnknown");
    expect(document.body.textContent ?? "").not.toContain("推进新修订版本");

    fireEvent.click(
      screen.getByRole("button", { name: "选择本机目录新建绑定项目" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "选择本机目录新建绑定项目",
    });
    const nameInput = await within(dialog).findByLabelText("项目名称");
    fireEvent.change(nameInput, { target: { value: "重新绑定工程" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建项目" }));

    await waitFor(() => expect(setProjectId).toHaveBeenCalledTimes(1));
    const createdId = setProjectId.mock.calls[0]?.[0] as string;
    expect(createdId).toMatch(/^prj_/u);
    expect(window.location.pathname).toBe(`/p/${createdId}`);
  });

  it("enables Settings on MobileTabbar when route=null, guards Ctrl+, inside editable inputs, and keeps Sheet header sticky over 22+ projects + folder browser", async () => {
    const manyProjects = Array.from({ length: 22 }, (_, i) => ({
      projectId: `prj_many_${String(i + 1)}`,
      name: `存量仓库 ${String(i + 1)}`,
      lifecycle: "Open" as const,
      rootWorkspaceId: `ws_many_${String(i + 1)}`,
      revision: 1,
      updatedAt: "2026-12-01T10:00:00.000Z",
      directoryPath: `/home/dev/repo-${String(i + 1)}`,
      resourceSource: {
        _tag: "Profile" as const,
        resourceProfileRef: `ref_${String(i + 1)}`,
        version: "1",
      },
    }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/projects") {
          return new Response(
            JSON.stringify({ ok: true, body: { projects: manyProjects } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/project-resources") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                profiles: [],
                conversationOnlySupported: false,
                directorySelectionSupported: true,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("/project-directories")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                path: "/home/dev",
                parent: "/home",
                truncated: false,
                entries: [
                  { name: "alpha-service", path: "/home/dev/alpha-service" },
                  { name: "beta-service", path: "/home/dev/beta-service" },
                ],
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
              activeDeploymentId: "dep_1",
              deployments: [],
              configured: false,
              gitHttpsDomains: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    function ShellHarness({ panelOpen }: { readonly panelOpen: boolean }) {
      const studio = useStudio();
      return (
        <>
          <BootstrapPage onSubmitted={vi.fn()} />
          <MobileTabbar route={null} />
          <ProjectPanel
            open={panelOpen}
            route={{ name: "workbench", projectId: "prj_many_1" }}
            onClose={vi.fn()}
            onProjectCreated={vi.fn()}
          />
          <StudioSettingsModal
            open={studio.settingsModalOpen}
            onOpenChange={studio.setSettingsModalOpen}
            projectId={null}
          />
        </>
      );
    }

    const { rerender } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider
              value={{
                token: "tok_test",
                actor: "user:local",
                projectId: null,
                unauthenticatedProblem: null,
                setSession: () => undefined,
                clearSession: () => undefined,
                setProjectId: vi.fn(),
                reportUnauthenticated: vi.fn(),
              }}
            >
              <StudioProvider projectScopeKey={null}>
                <ShellHarness panelOpen={false} />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await screen.findByRole("article", { name: "存量仓库 1" });

    // Expand inline form on BootstrapPage and verify Ctrl+, inside input does NOT hijack typing
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    const folderInput = await screen.findByLabelText("项目目录");
    fireEvent.keyDown(folderInput, { key: ",", ctrlKey: true });
    expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();

    // MobileTabbar direct "设置" button opens StudioSettingsModal when route === null
    const settingsTabButton = screen.getByRole("button", { name: "设置" });
    expect(settingsTabButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(settingsTabButton);

    const settingsDialog = await screen.findByRole("dialog", {
      name: "设置",
    });
    fireEvent.click(
      within(settingsDialog).getByRole("button", { name: "通用" }),
    );
    fireEvent.click(
      within(settingsDialog).getByRole("radio", { name: /深林暗调/u }),
    );
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    fireEvent.keyDown(settingsDialog, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull(),
    );

    // Open ProjectPanel with 22 existing projects + inline CreateProjectForm + folder browser simultaneously
    rerender(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider
              value={{
                token: "tok_test",
                actor: "user:local",
                projectId: null,
                unauthenticatedProblem: null,
                setSession: () => undefined,
                clearSession: () => undefined,
                setProjectId: vi.fn(),
                reportUnauthenticated: vi.fn(),
              }}
            >
              <StudioProvider projectScopeKey={null}>
                <ShellHarness panelOpen={true} />
              </StudioProvider>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const drawer = await screen.findByRole("dialog", { name: "项目" });
    const header = drawer.querySelector("header");
    expect(header?.className).toContain("sticky");
    expect(header?.className).toContain("top-0");

    fireEvent.click(within(drawer).getByRole("button", { name: "新建项目" }));
    fireEvent.click(
      await within(drawer).findByRole("button", { name: "浏览文件夹" }),
    );
    expect(await within(drawer).findByText(/alpha-service/)).toBeTruthy();
    expect(
      within(drawer)
        .getByRole("region", { name: "项目列表" })
        .querySelectorAll("article"),
    ).toHaveLength(22);
  });
});
