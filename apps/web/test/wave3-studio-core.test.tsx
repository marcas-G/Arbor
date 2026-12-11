import type {
  AttentionRow,
  ToolProposalDetails,
  TreeViewNode,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  notifyModelConfigured,
  recordModelConfigStatus,
  subscribeModelConfigStatus,
  subscribeModelConfigured,
} from "../src/api/modelConfigurationEvents.js";
import { ComposerFloatingPopups } from "../src/commands/forms/ComposerFloatingAccessories.js";
import { parseComposerSlashInput } from "../src/commands/forms/slashCommandParser.js";
import { ProjectDirectoryList } from "../src/components/ProjectDirectoryList.js";
import { InlineToolActivityCard } from "../src/conversation/InlineToolActivityCard.js";
import { ProposalDecisionItemCard } from "../src/conversation/ProposalDecisionItemCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { BootstrapPage } from "../src/pages/bootstrap/BootstrapPage.js";
import {
  clearLastProjectId,
  LAST_PROJECT_STORAGE_KEY,
  readLastProjectId,
  writeLastProjectId,
} from "../src/pages/bootstrap/lastProjectPreference.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { HumanTurnCard } from "../src/pages/workspace/HumanTurnCard.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ProjectPanel } from "../src/shell/ProjectPanel.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { StudioOverviewTab } from "../src/studio/StudioOverviewTab.js";
import { WorkspaceMergeToParentCard } from "../src/studio/WorkspaceMergeToParentCard.js";
import { WorkspaceVerifyPanel } from "../src/studio/WorkspaceVerifyPanel.js";
import {
  computeDirectAttentionMap,
  sumRootSubtreeActionRequired,
} from "../src/studio/workspaceAttention.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { WorkspaceFileBrowser } from "../src/views/WorkspaceFileBrowser.js";
import { WorkspaceTerminalPanel } from "../src/views/WorkspaceTerminalPanel.js";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly computeItemKey: (index: number, item: unknown) => string;
    readonly itemContent: (index: number, item: unknown) => ReactNode;
    readonly components?: { readonly Footer?: () => ReactNode };
  }) => (
    <div data-testid="mock-virtuoso">
      {props.data.map((item, idx) => (
        <div key={props.computeItemKey(idx, item)}>
          {props.itemContent(idx, item)}
        </div>
      ))}
      {props.components?.Footer?.()}
    </div>
  ),
}));

const SESSION: SessionContextValue = {
  token: "tok_wave3",
  actor: "human:tester",
  projectId: null,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    queryClient,
    Wrapper: ({ children }: { readonly children: ReactNode }) => (
      <I18nProvider>
        <ThemeProvider>
          <SessionContext.Provider value={SESSION}>
            <QueryClientProvider client={queryClient}>
              {children}
            </QueryClientProvider>
          </SessionContext.Provider>
        </ThemeProvider>
      </I18nProvider>
    ),
  };
}

function jsonRes(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeNode(
  id: string,
  name: string,
  parentWorkspaceId: string | null,
  actionRequired = 0,
): TreeViewNode {
  return {
    workspaceId: id as never,
    name,
    parentWorkspaceId: parentWorkspaceId as never,
    status: "Active" as never,
    isExecuting: false,
    responsibilitySummary: `${name} core scope`,
    subtreeAttention: { attention: 0, actionRequired },
  };
}

describe("Wave 3 Studio Core Regression Suite", () => {
  beforeEach(() => {
    window.localStorage.clear();
    history.replaceState(null, "", "/");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("Step 1: ProjectDirectoryList renders additive metadata and BootstrapPage auto-restores last active project with clean home escape", async () => {
    writeLastProjectId("prj_active");
    const projectsPayload = {
      ok: true,
      status: 200,
      body: {
        projects: [
          {
            projectId: "prj_active",
            name: "Arbor Core",
            lifecycle: "Open",
            rootWorkspaceId: "ws_root",
            rootDirectory: "/repo/arbor",
            lastActivityAt: "2026-12-11T10:00:00.000Z",
            activeWorkspaceCount: 3,
            pendingAttentionCount: 2,
          },
        ],
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(jsonRes(projectsPayload)),
    );

    const { Wrapper } = makeWrapper();
    const { unmount } = render(<ProjectDirectoryList />, { wrapper: Wrapper });

    expect(await screen.findByText("Arbor Core")).toBeTruthy();
    expect(screen.getByText(/3 个工作区/)).toBeTruthy();
    expect(screen.getByText(/2 待处理/)).toBeTruthy();
    unmount();

    // BootstrapPage auto-restores prj_active when visiting /
    const { Wrapper: Wrapper2 } = makeWrapper();
    render(<BootstrapPage onSubmitted={vi.fn()} />, { wrapper: Wrapper2 });
    await waitFor(() => expect(location.pathname).toBe("/p/prj_active"));

    // Explicit return-to-project-list clears saved preference and routes back to /
    const { Wrapper: Wrapper3 } = makeWrapper();
    const onClose = vi.fn();
    render(
      <ProjectPanel
        open
        route={{ name: "workbench", projectId: "prj_active" }}
        onClose={onClose}
        onProjectCreated={vi.fn()}
      />,
      { wrapper: Wrapper3 },
    );
    const backBtn = await screen.findByRole("button", {
      name: "返回项目列表",
    });
    fireEvent.click(backBtn);
    expect(readLastProjectId()).toBeNull();
    expect(window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY)).toBeNull();
    expect(location.pathname).toBe("/");
    expect(onClose).toHaveBeenCalled();
    clearLastProjectId();
  });

  it("Step 2 & 5 & 12: keeps StudioStreamPane mounted stably across stream <-> split, avoids double-counting attention, and dispatches model config events asynchronously", async () => {
    // 1) Non-double-counting attention math
    const rootNode = makeNode("ws_root", "主工作区", null, 1);
    const childNode = makeNode(
      "ws_child",
      "release-qualification",
      "ws_root",
      1,
    );
    const rows: ReadonlyArray<AttentionRow> = [
      {
        dedupKey: "attn_1",
        targetWorkspaceId: "ws_child" as never,
        severity: "ActionRequired",
        source: "ProposalAwaitingDecision" as never,
        summaryRef: "proposal awaiting decision",
        occurredAt: "2026-12-11T00:00:00Z",
      },
    ];
    expect(sumRootSubtreeActionRequired([rootNode, childNode])).toBe(1);
    const directMap = computeDirectAttentionMap([rootNode, childNode], rows);
    expect(directMap.get("ws_root")).toEqual({
      directActionRequired: 0,
      directAttention: 0,
      childActionRequired: 1,
      childAttention: 0,
    });
    expect(directMap.get("ws_child")).toEqual({
      directActionRequired: 1,
      directAttention: 0,
      childActionRequired: 0,
      childAttention: 0,
    });

    // 2) Model configuration notifications are async via queueMicrotask (never sync setState-in-render)
    let statusCalledSync = false;
    let configuredCalledSync = false;
    const unsub1 = subscribeModelConfigStatus(() => {
      statusCalledSync = true;
    });
    const unsub2 = subscribeModelConfigured(() => {
      configuredCalledSync = true;
    });
    recordModelConfigStatus("ready");
    notifyModelConfigured();
    expect(statusCalledSync).toBe(false);
    expect(configuredCalledSync).toBe(false);
    await Promise.resolve();
    expect(statusCalledSync).toBe(true);
    expect(configuredCalledSync).toBe(true);
    unsub1();
    unsub2();

    // 3) RootWorkbenchPage keeps <StudioStreamPane> DOM stably mounted across stream <-> split
    // and top orange attention banner navigates to inbox & hides when on inbox
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/views/responsibility-tree")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: { value: { nodes: [rootNode, childNode] }, watermark: 1 },
          }),
        );
      }
      if (url.endsWith("/views/attention")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: { value: { rows }, watermark: 1 },
          }),
        );
      }
      if (url.endsWith("/views/transcript")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: { value: { entries: [] }, watermark: 1 },
          }),
        );
      }
      if (url.endsWith("/views/pending-clarifications")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: { value: { items: [] }, watermark: 1 },
          }),
        );
      }
      if (url.endsWith("/views/queue")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: { value: { rows: [] }, watermark: 1 },
          }),
        );
      }
      if (url.includes("/permission-mode")) {
        return Promise.resolve(
          jsonRes({ ok: true, status: 200, body: { permissionMode: "Ask" } }),
        );
      }
      if (url.includes("/host-config/models")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: { providers: [], activeProviderId: null },
          }),
        );
      }
      return Promise.resolve(
        jsonRes({
          ok: true,
          status: 200,
          body: { value: { rows: [] }, watermark: 1 },
        }),
      );
    });

    function ModeToggleHarness() {
      const studio = useStudio();
      return (
        <>
          <button
            type="button"
            data-testid="toggle-split"
            onClick={() =>
              studio.setStudioMode(
                studio.studioMode === "split" ? "stream" : "split",
              )
            }
          >
            toggle
          </button>
          <span data-testid="current-mode">{studio.studioMode}</span>
          <RootWorkbenchPage
            route={{ name: "workbench", projectId: "prj_1" }}
          />
        </>
      );
    }

    const { Wrapper } = makeWrapper();
    render(
      <StudioProvider projectScopeKey="prj_1">
        <ModeToggleHarness />
      </StudioProvider>,
      { wrapper: Wrapper },
    );

    const textareaBefore = await screen.findByRole("textbox");
    const banner = await screen.findByTestId("studio-attention-banner");
    expect(banner.tagName).toBe("BUTTON");

    fireEvent.click(screen.getByTestId("toggle-split"));
    await waitFor(() =>
      expect(screen.getByTestId("workbench-layout")).toBeTruthy(),
    );
    const textareaAfter = screen.getByRole("textbox");
    expect(textareaAfter).toBe(textareaBefore);

    fireEvent.click(banner);
    await waitFor(() =>
      expect(screen.getByTestId("current-mode").textContent).toBe("inbox"),
    );
    expect(screen.queryByTestId("studio-attention-banner")).toBeNull();
  });

  it("Steps 3, 4 & 15: renders structured tool cards, child_report card, Proposal Modify, /bypass & localized @ badges", async () => {
    const proposalDetails: ToolProposalDetails = {
      proposalId: "prop_1",
      workspaceName: "docs-audit",
      purpose: "Review architecture docs",
      ownedResponsibilities: ["Check design sync"],
      includes: ["docs/**"],
      excludes: ["packages/**"],
      rationale: "Keep docs aligned",
      initialPrompt: "Audit docs/ARCHITECTURE.md",
      proposalState: "Approved",
      childWorkspaceId: "ws_docs",
    };
    const onEnterChild = vi.fn();

    const { Wrapper } = makeWrapper();
    render(
      <InlineToolActivityCard
        toolEvents={[
          {
            toolName: "propose_workspace",
            status: "done",
            durationMs: 42,
            proposalDetails,
          },
          {
            toolName: "shell",
            status: "done",
            summary: "pnpm typecheck",
            exitCode: 0,
            resultPreview: "All checks green",
            durationMs: 120,
          },
          {
            toolName: "write",
            status: "done",
            filePath: "src/app.ts",
            summary: '{"content":"huge dump that must not appear in header"}',
            durationMs: 8,
          },
        ]}
        reasoningSummaries={[
          "Step 1 reasoning\nLine 2\nLine 3\nLine 4\nLine 5",
        ]}
        steps={[
          { kind: "thinking", text: "Step 1 reasoning" },
          { kind: "tool", toolIndex: 0 },
          { kind: "tool", toolIndex: 1 },
          { kind: "tool", toolIndex: 2 },
        ]}
        onEnterChildWorkspace={onEnterChild}
      />,
      { wrapper: Wrapper },
    );

    // Expand activity group
    fireEvent.click(screen.getByRole("button", { name: /调用 3 个工具/ }));
    expect(screen.getAllByText("docs-audit").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("src/app.ts")).toBeTruthy();
    expect(screen.queryByText(/huge dump/)).toBeNull();

    // Verify propose_workspace structured details and click "进入子工作区 →"
    expect(screen.getByText("Review architecture docs")).toBeTruthy();
    expect(screen.getByText("docs/**")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /进入子工作区/ }));
    expect(onEnterChild).toHaveBeenCalledWith("ws_docs");

    // Open shell details (<summary>) and verify exitCode + resultPreview
    fireEvent.click(screen.getByText("shell"));
    expect(screen.getAllByText("退出码 0").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("All checks green")).toBeTruthy();

    // Child report card
    const { Wrapper: Wrapper2 } = makeWrapper();
    render(
      <HumanTurnCard
        workspaceId="ws_root"
        canInteract={false}
        copied={false}
        onCopy={vi.fn()}
        message={{
          key: "turn_report",
          occurredAt: "2026-12-11T10:00:00Z",
          role: "human",
          senderKind: "child_report",
          senderLabel: "docs-audit",
          body: "**All checks passed**",
        }}
      />,
      { wrapper: Wrapper2 },
    );
    expect(screen.getByTestId("child-report-card")).toBeTruthy();
    expect(screen.getByText(/子工作区汇报.*docs-audit/)).toBeTruthy();
    expect(screen.getByText("All checks passed")).toBeTruthy();

    // ProposalDecisionItemCard Modify action submits RecordDecision with _tag: "Modify"
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        jsonRes({
          ok: true,
          status: 200,
          body: { commandId: "cmd_1", resolution: "Committed" },
        }),
      ),
    );
    const onSettled = vi.fn();
    const { Wrapper: Wrapper3 } = makeWrapper();
    render(
      <ProposalDecisionItemCard
        item={{
          kind: "decision",
          entryKey: "prop:prop_1",
          summary:
            'formation proposal "docs-audit" revision 1 awaiting human decision',
          target: {
            proposalId: "prop_1",
            proposalRevision: 1,
          },
        }}
        projectId="prj_1"
        workspaceId="ws_root"
        proposalDetails={proposalDetails}
        actor="human:tester"
        token="tok_wave3"
        onSettled={onSettled}
      />,
      { wrapper: Wrapper3 },
    );
    fireEvent.click(screen.getByRole("button", { name: "带意见修改" }));
    fireEvent.change(screen.getByLabelText("修改意见 / 调整说明"), {
      target: { value: "Include scripts/** as well" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交修改" }));
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
    const sentInit = fetchSpy.mock.calls[0]?.[1];
    const parsedBody = JSON.parse(String(sentInit?.body ?? "{}")) as {
      readonly payload?: { readonly outcome?: { readonly _tag?: string } };
    };
    expect(parsedBody.payload?.outcome?._tag).toBe("Modify");

    // /bypass parser + localized @ mention kind badges
    expect(parseComposerSlashInput("/bypass", [], [])).toEqual({
      kind: "permission-mode",
      mode: "Bypass",
    });
    const { Wrapper: Wrapper4 } = makeWrapper();
    render(
      <ComposerFloatingPopups
        isDragOver={false}
        slashItems={[]}
        mentionCandidates={[
          { kind: "file", label: "README.md", path: "README.md" },
          { kind: "folder", label: "src/", path: "src" },
          { kind: "git_diff", label: "git:diff" },
          { kind: "git_status", label: "git:status" },
        ]}
        activeIndex={0}
        onSelectSlash={vi.fn()}
        onSelectMention={vi.fn()}
      />,
      { wrapper: Wrapper4 },
    );
    expect(screen.getByText("文件")).toBeTruthy();
    expect(screen.getByText("目录")).toBeTruthy();
    expect(screen.getByText("Git 差异")).toBeTruthy();
    expect(screen.getByText("Git 状态")).toBeTruthy();
  });

  it("Steps 6-10: verifies Merge clean state, Verify AI/command toggle, Files truncated guard & error state, Terminal history/cite, and Overview typed isolationRoot", async () => {
    // Step 6: Merge card compact 0-change state vs non-zero changes
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        jsonRes({ ok: true, status: 200, body: { pending: null } }),
      ),
    );
    const { Wrapper: W6 } = makeWrapper();
    const { rerender } = render(
      <WorkspaceMergeToParentCard
        workspaceId="ws_child"
        parentWorkspaceName="主工作区"
        changedFileCount={0}
      />,
      { wrapper: W6 },
    );
    expect(screen.getByText("当前工作区暂无未合并改动")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "合并到父工作区" })).toBeNull();
    rerender(
      <WorkspaceMergeToParentCard
        workspaceId="ws_child"
        parentWorkspaceName="主工作区"
        changedFileCount={3}
      />,
    );
    expect(screen.getByText(/3 个改动文件可合并至「主工作区」/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "合并到父工作区" })).toBeTruthy();
    cleanup();

    // Step 7: Verify panel defaults to AI agent mode and localizes summaryCode
    const verifyFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && url.endsWith("/verify")) {
          return Promise.resolve(
            jsonRes({
              ok: true,
              status: 200,
              body: {
                workspaceId: "ws_child",
                status: "Pass",
                summaryCode: "verify.snapshot_pass",
                summary: "Raw English fallback",
                command: null,
                exitCode: 0,
                changedPaths: ["src/a.ts", "src/b.ts"],
                stdout: "",
                stderr: "",
                durationMs: 250,
                verifiedAt: "2026-12-11T10:00:00Z",
              },
            }),
          );
        }
        return Promise.resolve(
          jsonRes({ ok: true, status: 200, body: { report: null } }),
        );
      });
    const { Wrapper: W7 } = makeWrapper();
    render(<WorkspaceVerifyPanel workspaceId="ws_child" />, { wrapper: W7 });
    fireEvent.click(
      await screen.findByRole("button", { name: "运行 AI 独立验证" }),
    );
    expect(await screen.findByText(/已核验 2 个改动文件/)).toBeTruthy();
    const postCall = verifyFetch.mock.calls.find(
      ([u, i]) => String(u).endsWith("/verify") && i?.method === "POST",
    );
    expect(JSON.parse(String(postCall?.[1]?.body ?? "{}"))).toMatchObject({
      mode: "agent",
    });
    cleanup();

    // Step 8: Files tab shows isolated root breadcrumb, disables edit on truncated files, and renders error state on failure
    let failTree = false;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/files/tree")) {
        if (failTree) {
          return Promise.resolve(
            jsonRes(
              {
                ok: false,
                status: 500,
                problem: {
                  code: "fs/fail",
                  category: "unavailable",
                  message: "fs failed",
                  correlationId: null,
                  retryDisposition: "retryable",
                  safeDetails: {},
                },
              },
              500,
            ),
          );
        }
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: {
              path: "",
              entries: [
                {
                  name: "big.log",
                  relativePath: "big.log",
                  kind: "file",
                  byteSize: 900_000,
                  modifiedAt: "2026-12-11T10:00:00Z",
                },
              ],
            },
          }),
        );
      }
      if (url.includes("/files/read")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: {
              path: "big.log",
              encoding: "utf8",
              content: "truncated preview",
              truncated: true,
              byteSize: 900_000,
            },
          }),
        );
      }
      return Promise.resolve(jsonRes({ ok: true, status: 200, body: {} }));
    });
    const { Wrapper: W8 } = makeWrapper();
    render(<WorkspaceFileBrowser workspaceId="ws_child" isChildWorkspace />, {
      wrapper: W8,
    });
    expect(await screen.findByText("隔离工作区根目录")).toBeTruthy();
    expect(screen.getByRole("button", { name: "代码索引" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /big\.log/ }));
    expect(await screen.findByText(/仅供只读预览与下载/)).toBeTruthy();
    const editBtn = screen.getByRole("button", {
      name: "编辑",
    }) as HTMLButtonElement;
    expect(editBtn.disabled).toBe(true);
    cleanup();

    failTree = true;
    const { Wrapper: W8Err } = makeWrapper();
    render(<WorkspaceFileBrowser workspaceId="ws_child" isChildWorkspace />, {
      wrapper: W8Err,
    });
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("此目录为空")).toBeNull();
    cleanup();

    // Step 9: Terminal auto-fetches background processes, supports history & cite-to-chat
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/host-workspace/background-processes")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: {
              processes: [
                {
                  processId: "proc_1",
                  command: "pnpm dev",
                  status: "running",
                  pid: 1234,
                  startedAt: "2026-12-11T10:00:00Z",
                },
              ],
            },
          }),
        );
      }
      if (url.includes("/host-workspace/terminal")) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            status: 200,
            body: {
              exitCode: 0,
              stdout: "hello world\n",
              stderr: "",
              durationMs: 12,
            },
          }),
        );
      }
      return Promise.resolve(jsonRes({ ok: true, status: 200, body: {} }));
    });
    const prefillSpy = vi.fn();
    window.addEventListener("arbor:composer-prefill", prefillSpy);
    const { Wrapper: W9 } = makeWrapper();
    render(<WorkspaceTerminalPanel workspaceId="ws_child" />, { wrapper: W9 });
    expect(
      await screen.findByRole("button", { name: /后台任务 \(1\)/ }),
    ).toBeTruthy();
    const cmdInput = screen.getByLabelText("Terminal command");
    fireEvent.change(cmdInput, { target: { value: "echo hi" } });
    fireEvent.click(screen.getByRole("button", { name: "运行" }));
    expect(await screen.findByText(/hello world/)).toBeTruthy();
    fireEvent.keyDown(cmdInput, { key: "ArrowUp" });
    expect((cmdInput as HTMLInputElement).value).toBe("echo hi");
    fireEvent.click(screen.getByRole("button", { name: "引用到对话" }));
    expect(prefillSpy).toHaveBeenCalled();
    window.removeEventListener("arbor:composer-prefill", prefillSpy);
    cleanup();

    // Step 10: Overview renders typed IsolatedGitWorktree (with branch, never undefined:undefined)
    // and reuses detail.dependencies without posting /views/dependencies
    const overviewFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(
          jsonRes({ ok: true, status: 200, body: { permissionMode: "Ask" } }),
        ),
      );
    const detail = {
      workspaceId: "ws_child",
      projectId: "prj_1",
      name: "release-qualification",
      status: "Active",
      permissionMode: "Ask",
      permissionCeiling: "Bypass",
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: "/tmp/wt/release-qualification",
        branchName: "arbor/ws/release-qualification",
      },
      workspaceSandboxAuthorization: {
        current: {
          state: "Granted",
          profile: "WorkspaceWrite",
          networkPolicy: { mode: "Disabled" },
        },
      },
      responsibility: {
        purpose: "Verify Linux release gates",
        ownedResponsibilities: ["Run sandbox checks"],
        includes: ["scripts/**"],
        excludes: ["docs/**"],
        obligations: [],
        interfaces: [],
      },
      responsibilityScope: {
        allowedWriteGlobs: ["scripts/**"],
      },
      dependencies: [],
    } as unknown as WorkspaceDetailRes;
    const { Wrapper: W10 } = makeWrapper();
    render(
      <StudioOverviewTab
        projectId="prj_1"
        workspaceId="ws_child"
        detail={detail}
        detailPending={false}
        detailError={null}
        onRetryDetail={vi.fn()}
      />,
      { wrapper: W10 },
    );
    expect(screen.getByText("隔离 Git Worktree")).toBeTruthy();
    expect(screen.getByText(/arbor\/ws\/release-qualification/)).toBeTruthy();
    expect(screen.getByText(/网络：已禁用/)).toBeTruthy();
    expect(screen.getByText("Verify Linux release gates")).toBeTruthy();
    expect(screen.getByText("scripts/**")).toBeTruthy();
    expect(screen.queryByText(/undefined:undefined/)).toBeNull();
    const depCalls = overviewFetch.mock.calls.filter(([u]) =>
      String(u).includes("/views/dependencies"),
    );
    expect(depCalls).toHaveLength(0);
    // Keep within imported and verify clean region rendering
    const authSection = screen.getByTestId("inspector-dual-axis-authority");
    expect(within(authSection).getByText("工作区读写")).toBeTruthy();
  });
});
