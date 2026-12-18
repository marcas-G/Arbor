import type {
  AttentionRow,
  ClarificationRequestDto,
  InboxViewRes,
  TreeViewNode,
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
import type { ProjectDirectoryEntry } from "../src/api/transport.js";
import { SubmitHumanMessageForm } from "../src/commands/forms/SubmitHumanMessageForm.js";
import { InlineToolActivityCard } from "../src/conversation/InlineToolActivityCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { zhCNMessages } from "../src/i18n/locales/zh-CN/index.js";
import { LOCALE_STORAGE_KEY, type Locale } from "../src/i18n/types.js";
import { AttentionPage } from "../src/pages/attention/AttentionPage.js";
import { MemoryRoutingSchedulesPanel } from "../src/pages/settings/MemoryRoutingSchedulesPanel.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { SelfHealingBlockCard } from "../src/problems/SelfHealingBlockCard.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { MobileTabbar } from "../src/shell/MobileTabbar.js";
import { SideRail } from "../src/shell/SideRail.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const sessionValue: SessionContextValue = {
  token: "tok_review",
  actor: "user:local",
  projectId: "prj_review",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
}

function wrap(
  ui: ReactNode,
  options?: { readonly locale?: Locale; readonly client?: QueryClient },
) {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, options?.locale ?? "zh-CN");
  const client = options?.client ?? makeClient();
  return render(
    <ThemeProvider>
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider value={sessionValue}>
            <StudioProvider projectScopeKey="prj_review">{ui}</StudioProvider>
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UX Boost Review Fixes", () => {
  it("1. wires workBinding into StudioTriageInbox reconciliation cards for 1-click submit, hides dead radio buttons when unbound, and deduplicates radio copy", async () => {
    expect(
      zhCNMessages.governance.permissionsSelfHeal.selfHeal.outcomeUnknown
        .choiceConfirmedDoneDesc,
    ).not.toContain("跳过重放并继续后续步骤");

    // Completely unbound SelfHealingBlockCard without executionId must not render dead radio buttons
    const unbound = wrap(
      <SelfHealingBlockCard
        scenario={{ kind: "outcome-unknown" }}
        projectId="prj_review"
        workspaceId="ws_root"
      />,
    );
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: "打开对应工作完成对账" }),
    ).toBeTruthy();
    unbound.unmount();

    // StudioTriageInbox wires outcomeUnknown + workBinding so user submits canonical ResolveOutcomeUnknownAction directly
    const submittedCommands: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const parsed = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          submittedCommands.push(parsed);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: parsed.commandId, resolution: "Committed" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("attention")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                watermark: 1,
                value: {
                  rows: [
                    {
                      source: "ReconciliationEscalated",
                      severity: "ActionRequired",
                      targetWorkspaceId: "ws_child",
                      dedupKey: "rec_live_1",
                      summaryRef:
                        "unreconcilable side effect: execution exe_abc escalated (tin_def)",
                      occurredAt: "2026-12-17T06:00:00Z",
                      executionId: "exe_abc",
                      workId: "wrk_runtime_1",
                      targetWorkRevision: 4,
                      outcomeUnknown: {
                        executionId: "exe_abc",
                        workId: "wrk_runtime_1",
                        workLifecycle: "Open",
                        actionId: "tin_def",
                        invocationRefs: ["tin_def"],
                        canUseCanonicalCommand: true,
                      },
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { watermark: 1, value: { unconsumed: [], requests: [] } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const childNode: TreeViewNode = {
      workspaceId: "ws_child" as never,
      parentWorkspaceId: "ws_root" as never,
      name: "Runtime Engines",
      status: "attention-flagged",
      currentWork: {
        workId: "wrk_runtime_1" as never,
        objective: "对齐运行时恢复契约",
        status: "Open",
        revision: 4 as never,
      },
      subtreeAttention: { attention: 0, actionRequired: 1 },
    };

    wrap(
      <StudioTriageInbox
        projectId="prj_review"
        workspaces={[childNode]}
        onDiveWorkspace={vi.fn()}
      />,
    );

    const submitBtn = await screen.findByRole("button", {
      name: "提交对账决定",
    });
    fireEvent.click(submitBtn);
    await waitFor(() => expect(submittedCommands).toHaveLength(1));
    expect(submittedCommands[0]).toMatchObject({
      commandType: "ResolveOutcomeUnknownAction",
      payload: {
        workId: "wrk_runtime_1",
        executionId: "exe_abc",
        actionId: "tin_def",
        disposition: "MarkCompleted",
      },
    });
  });

  it("2. synchronizes pending inbox badge counts across SideRail, Topbar, and MobileTabbar including pending clarifications and proposals", async () => {
    const client = makeClient();
    const projectEntry: ProjectDirectoryEntry = {
      projectId: "prj_review",
      name: "Arbor",
      lifecycle: "Open",
      rootWorkspaceId: "ws_root",
      revision: 1,
      updatedAt: "2026-12-17T00:00:00Z",
      resourceSource: { _tag: "ConversationOnly" },
    };
    client.setQueryData(["project-directory"], {
      ok: true,
      dto: { projects: [projectEntry] },
    });

    client.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_review" }],
      {
        nodes: [
          {
            workspaceId: "ws_root",
            parentWorkspaceId: null,
            name: "Arbor",
            status: "idle",
            subtreeAttention: { actionRequired: 1, attention: 1 },
          },
        ],
      },
    );
    client.setQueryData(["view", "attention", { projectId: "prj_review" }], {
      rows: [
        {
          source: "RecoveryEscalation",
          severity: "ActionRequired",
          targetWorkspaceId: "ws_root",
          dedupKey: "att_1",
          summaryRef: "escalated",
          occurredAt: "2026-12-17T00:00:00Z",
        },
        {
          source: "VerifierOrphan",
          severity: "Attention",
          targetWorkspaceId: "ws_root",
          dedupKey: "att_2",
          summaryRef: "orphan",
          occurredAt: "2026-12-17T00:00:00Z",
        },
      ],
    });
    client.setQueryData<InboxViewRes>(
      ["view", "inbox-view", { workspaceId: "ws_root" }],
      {
        unconsumed: [
          {
            entryKey: "gov:fpr_1:1",
            kind: "Governance",
            summary: "propose child",
            occurredAt: "2026-12-17T00:00:00Z",
          },
        ],
      } as unknown as InboxViewRes,
    );
    client.setQueryData<ReadonlyArray<ClarificationRequestDto>>(
      ["workspace-clarifications", "ws_root"],
      [
        {
          requestId: "clar_1",
          workspaceId: "ws_root",
          status: "Pending",
          createdAt: "2026-12-17T00:00:00Z",
          questions: [
            {
              id: "q1",
              question: "确认目标？",
              options: [{ label: "A" }],
              multiSelect: false,
            },
          ],
        },
      ],
    );

    const route = { name: "workbench" as const, projectId: "prj_review" };
    wrap(
      <>
        <Topbar route={route} onOpenProjects={vi.fn()} />
        <SideRail route={route} onOpenProjects={vi.fn()} />
        <MobileTabbar route={route} onOpenProjects={vi.fn()} />
      </>,
      { client },
    );

    // 2 attention rows + 1 pending proposal + 1 pending clarification = 4 across all three navigation surfaces
    const topGroup = screen.getByRole("group", { name: "工作台视图模式" });
    expect(
      within(topGroup).getByRole("button", { name: /待办\s*4/ }),
    ).toBeTruthy();
    const railNav = screen.getByRole("navigation", { name: /主导航/ });
    expect(
      within(railNav).getByRole("button", { name: /待办.*4/ }),
    ).toBeTruthy();
    const mobileNav = screen.getByRole("navigation", {
      name: zhCNMessages.shell.brand.mobileNavAriaLabel,
    });
    expect(
      within(mobileNav).getByRole("button", { name: /待办.*4/ }),
    ).toBeTruthy();
  });

  it("3. prevents mobile horizontal overflow in composer when both Stop and Send buttons render simultaneously", () => {
    const { container } = wrap(
      <SubmitHumanMessageForm
        actor="user:local"
        token="tok_review"
        projectId="prj_review"
        targetWorkspaceId="ws_root"
        isResponseRunning
        stopAction={{
          label: "停止",
          onStop: vi.fn(),
        }}
      />,
    );

    const textarea = screen.getByLabelText("消息");
    fireEvent.change(textarea, { target: { value: "补充一条排队指令" } });

    const footer = container.querySelector(".arbor-composer-footer");
    expect(footer?.className).not.toContain("max-sm:flex-nowrap");

    const stopBtn = screen.getByRole("button", { name: /停止/ });
    const sendBtn = screen.getByRole("button", { name: /排队发送/ });
    expect(stopBtn.className).toContain("max-sm:size-8");
    expect(sendBtn).toBeTruthy();
  });

  it("4. gates optimistic cold-open interactive composer off when cached project lifecycle is Closed", async () => {
    const client = makeClient();
    const closedProject: ProjectDirectoryEntry = {
      projectId: "prj_closed",
      name: "Archived Repo",
      lifecycle: "Closed",
      rootWorkspaceId: "ws_closed_root",
      revision: 3,
      updatedAt: "2026-12-17T00:00:00Z",
      resourceSource: { _tag: "ConversationOnly" },
    };
    client.setQueryData(["project-directory"], {
      ok: true,
      dto: { projects: [closedProject] },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("responsibility-tree")) {
          return new Promise<Response>(() => undefined);
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { watermark: 1, value: { rows: [], entries: [] } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    wrap(
      <RootWorkbenchPage
        route={{ name: "workbench", projectId: "prj_closed" }}
      />,
      { client },
    );

    expect(screen.queryByLabelText("消息")).toBeNull();
    expect(screen.getByText("正在准备对话…")).toBeTruthy();
  });

  it("5. localizes all ConversationAttentionReason codes on AttentionPage without bare unknown-enum fallback", async () => {
    const rows: ReadonlyArray<AttentionRow> = [
      {
        source: "ConversationNeedsAttention",
        severity: "ActionRequired",
        targetWorkspaceId: "ws_root" as never,
        dedupKey: "conv_det",
        summaryRef:
          "Conversation response requires attention (DeterministicFailure).",
        occurredAt: "2026-12-17T06:00:00Z",
        conversationAttention: {
          messageId: "msg_1" as never,
          jobRevision: 1,
          attentionReason: "DeterministicFailure",
          canResume: true,
          canCancel: true,
        },
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const value = url.includes("responsibility-tree")
          ? {
              nodes: [
                {
                  workspaceId: "ws_root",
                  parentWorkspaceId: null,
                  name: "Arbor",
                  status: "idle",
                  subtreeAttention: { attention: 0, actionRequired: 1 },
                },
              ],
            }
          : { rows };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { watermark: 1, value },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const { container } = wrap(
      <AttentionPage route={{ name: "attention", projectId: "prj_review" }} />,
    );

    await waitFor(() =>
      expect(screen.getByText("模型没有返回可用回复")).toBeTruthy(),
    );
    expect(container.textContent).not.toContain("DeterministicFailure");
  });

  it("6. flattens embedded ClarificationCard inside StudioTriageInbox without inner bordered question boxes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/clarifications")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                requests: [
                  {
                    requestId: "clar_box_1",
                    workspaceId: "ws_root",
                    status: "Pending",
                    createdAt: "2026-12-17T06:00:00Z",
                    questions: [
                      {
                        id: "q1",
                        question: "第一个真实开发目标选哪个？",
                        options: [{ label: "选项 A" }, { label: "选项 B" }],
                        multiSelect: false,
                      },
                    ],
                  },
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
              watermark: 1,
              value: { rows: [], unconsumed: [] },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const rootNode: TreeViewNode = {
      workspaceId: "ws_root" as never,
      parentWorkspaceId: null,
      name: "Arbor",
      status: "idle",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    };

    wrap(
      <StudioTriageInbox
        projectId="prj_review"
        workspaces={[rootNode]}
        onDiveWorkspace={vi.fn()}
      />,
    );

    const questionEl = await screen.findByText(/第一个真实开发目标选哪个/);
    const questionBox = questionEl.closest("div");
    expect(questionBox?.className ?? "").not.toContain("border-border/70");
  });

  it("7. extracts Arbor target.path / glob / grep / url summaries in folded tool traces and keeps untouched DreamingPolicy Save secondary + role routing datalist", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/api/v1/settings/models")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                activeDeploymentId: "dep_1",
                deployments: [
                  {
                    deploymentId: "dep_1",
                    protocol: "openai-responses",
                    endpoint: "https://api.deepseek.com/responses",
                    model: "deepseek-v4-flash",
                    label: "DeepSeek",
                    hasApiKey: true,
                    isDefault: true,
                    qualification: "Verified",
                    lastCheckStatus: "ok",
                  },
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
              enabled: true,
              minIdleMinutes: 10,
              maxDailyAutoRunsPerWorkspace: 2,
              entries: [],
              roleBindings: {},
              ollamaBaseUrl: "http://127.0.0.1:11434",
              schedules: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const { container } = wrap(
      <div>
        <InlineToolActivityCard
          reasoningSummaries={[]}
          toolEvents={[
            {
              callId: "r1",
              toolName: "read",
              status: "done",
              argumentsPreview: JSON.stringify({
                target: { mount: "workspace", path: "apps/web/src/App.tsx" },
                startLine: 1,
                endLine: 40,
              }),
            },
            {
              callId: "r2",
              toolName: "read",
              status: "done",
              argumentsPreview: JSON.stringify({
                target: { mount: "workspace", path: "apps/web/src/tokens.ts" },
              }),
            },
            {
              callId: "r3",
              toolName: "read",
              status: "done",
              argumentsPreview: JSON.stringify({
                target: { mount: "workspace", path: "apps/web/src/main.tsx" },
              }),
            },
            {
              callId: "g1",
              toolName: "grep",
              status: "done",
              argumentsPreview: JSON.stringify({
                target: { mount: "workspace", path: "apps/web/src" },
                query: "formatAttentionRowSummary",
              }),
            },
          ]}
        />
        <MemoryRoutingSchedulesPanel token="tok_review" defaultExpanded />
      </div>,
    );

    // Expand folded tool trace and verify grouped read preview + grep query extraction
    const traceToggle = screen.getByRole("button", { expanded: false });
    fireEvent.click(traceToggle);
    expect(container.textContent).toContain("apps/web/src/App.tsx:1-40");
    expect(container.textContent).toContain("formatAttentionRowSummary");

    // Dreaming policy Save button is calm secondary until dirty
    const savePolicyBtn = screen.getByRole("button", { name: "保存整理策略" });
    expect(savePolicyBtn.className).not.toContain("bg-primary");

    const idleInput = screen.getByLabelText("最小空闲时长（分钟）");
    fireEvent.change(idleInput, { target: { value: "15" } });
    expect(savePolicyBtn.className).toContain("bg-primary");

    // Role routing inputs connect to a <datalist> containing configured host models
    await waitFor(() =>
      expect(
        container.querySelector('datalist option[value="deepseek-v4-flash"]'),
      ).not.toBeNull(),
    );
  });
});
