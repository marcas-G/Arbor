import type { AttentionRow, TreeViewNode } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineToolActivityCard } from "../src/conversation/InlineToolActivityCard.js";
import { I18nProvider, useI18n } from "../src/i18n/I18nProvider.js";
import { enMessages } from "../src/i18n/locales/en/index.js";
import { zhCNMessages } from "../src/i18n/locales/zh-CN/index.js";
import { LOCALE_STORAGE_KEY, type Locale } from "../src/i18n/types.js";
import { AgentPreferencesSection } from "../src/pages/settings/AgentPreferencesSection.js";
import { McpAndPluginsPanel } from "../src/pages/settings/McpAndPluginsPanel.js";
import { MemoryRoutingSchedulesPanel } from "../src/pages/settings/MemoryRoutingSchedulesPanel.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioStreamPane } from "../src/studio/StudioStreamPane.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { formatAttentionRowSummary } from "../src/studio/WorkspaceActivationActionBar.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const sessionValue: SessionContextValue = {
  token: "tok_ux",
  actor: "user:local",
  projectId: "prj_ux",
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
            {ui}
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

describe("Frontend Aesthetic & UX Refinement", () => {
  describe("1. Humanized Attention Summaries (Zero Bare Diagnostic Codes / UUID Prose Leaks)", () => {
    const backendRows: ReadonlyArray<
      Pick<
        AttentionRow,
        | "source"
        | "summaryRef"
        | "targetWorkspaceId"
        | "failureCode"
        | "safeDiagnostic"
      >
    > = [
      {
        source: "RecoveryEscalation",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "unreconcilable side effect: execution exe_d30386cd-4448-7ce3-8af7-db3bb1f5d11d escalated (tin_018f2b3c-4d5e-7abc-8def-069c27ddf335)",
      },
      {
        source: "VerifierOrphan",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "open verification ver_498aed1d-81a6-7015-8d6a-0c636b8a75f3 has no active verifier execution (settle-without-conclude)",
      },
      {
        source: "RuntimeSafetyEnvelope",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "execution exe_998877 interrupted by runtime safety envelope (RuntimeSafetyStop)",
      },
      {
        source: "DependencyUnfulfillable",
        targetWorkspaceId: "ws_1" as never,
        summaryRef: "dependency dep_12345 marked unfulfillable (revision 4)",
      },
      {
        source: "Deadlock",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "deadlock cycle [wrk_a,wrk_b|dep_1,dep_2] awaits governance (withdraw / mark-unfulfillable / steer)",
      },
      {
        source: "VacantProducer",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "dependency dep_77 waits on vacant producer workspace ws_prod_9 (no Open Work, not retired)",
      },
      {
        source: "AssignWorkTargetBindingFailure",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "A committed AssignWork could not be proven to match its exact target; recovery is paused. (TargetMismatch)",
      },
      {
        source: "ConversationNeedsAttention",
        targetWorkspaceId: "ws_1" as never,
        failureCode: "RateLimited",
        summaryRef:
          "Conversation response requires attention (RateLimited). Review the diagnostic, then resume or cancel the response.",
      },
      {
        source: "SandboxProviderUnavailable",
        targetWorkspaceId: "ws_1" as never,
        summaryRef:
          "Required sandbox capabilities are unavailable; execution did not start.",
      },
    ];

    it("localizes backend attention boilerplate in zh-CN and strips raw IDs and internal codes", () => {
      let formatted: string[] = [];
      function Probe() {
        const { t } = useI18n();
        formatted = backendRows.map((row) =>
          formatAttentionRowSummary(row, t, { humanizeSandboxSummary: true }),
        );
        return null;
      }
      wrap(<Probe />, { locale: "zh-CN" });

      expect(formatted).toHaveLength(backendRows.length);
      const joined = formatted.join("\n");
      expect(joined).not.toContain("exe_");
      expect(joined).not.toContain("tin_");
      expect(joined).not.toContain("ver_");
      expect(joined).not.toContain("dep_");
      expect(joined).not.toContain("ws_prod_9");
      expect(joined).not.toContain("settle-without-conclude");
      expect(joined).not.toContain("RuntimeSafetyStop");
      expect(joined).not.toContain("unreconcilable side effect");
      expect(joined).not.toContain("TargetMismatch");
      expect(joined).not.toContain("RateLimited");
      expect(joined).not.toContain("Required sandbox capabilities");
      expect(formatted[2]).toContain("安全边界");
      expect(formatted[7]).toContain("触发速率限制");
    });

    it("humanizes backend attention boilerplate cleanly in English without raw IDs", () => {
      let formatted: string[] = [];
      function Probe() {
        const { t } = useI18n();
        formatted = backendRows.map((row) =>
          formatAttentionRowSummary(row, t, { humanizeSandboxSummary: true }),
        );
        return null;
      }
      wrap(<Probe />, { locale: "en" });

      const joined = formatted.join("\n");
      expect(joined).not.toContain("exe_");
      expect(joined).not.toContain("tin_");
      expect(joined).not.toContain("ver_");
      expect(joined).not.toContain("settle-without-conclude");
      expect(joined).not.toContain("RuntimeSafetyStop");
    });

    it("preserves custom, empty, or unknown-source summaryRef strings verbatim without mangling", () => {
      let formatted: string[] = [];
      function Probe() {
        const { t } = useI18n();
        formatted = [
          formatAttentionRowSummary(
            {
              source: "MysteryFutureSource" as never,
              targetWorkspaceId: "ws_1" as never,
              summaryRef: "mystery#1",
            },
            t,
            { humanizeSandboxSummary: true },
          ),
          formatAttentionRowSummary(
            {
              source: "Deadlock",
              targetWorkspaceId: "ws_1" as never,
              summaryRef: "wait-cycles#1",
            },
            t,
            { humanizeSandboxSummary: true },
          ),
          formatAttentionRowSummary(
            {
              source: "VerifierOrphan",
              targetWorkspaceId: "ws_1" as never,
              summaryRef: "",
            },
            t,
            { humanizeSandboxSummary: true },
          ),
        ];
        return null;
      }
      wrap(<Probe />, { locale: "zh-CN" });
      expect(formatted).toEqual(["mystery#1", "wait-cycles#1", ""]);
    });
  });

  describe("2. Flattened Triage Inbox Recovery Cards & Quick Verifier Retry", () => {
    it("flattens SelfHealingBlockCard and RetryVerificationForm inside StudioTriageInbox with zero nested .arbor-card cages and 1-click verifier retry", async () => {
      const rootNode: TreeViewNode = {
        workspaceId: "ws_root" as never,
        parentWorkspaceId: null,
        name: "主工作区",
        status: "idle",
        subtreeAttention: { attention: 1, actionRequired: 1 },
      };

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
                body: {
                  commandId: parsed.commandId,
                  resolution: "Committed",
                },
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
                        targetWorkspaceId: "ws_root",
                        dedupKey: "rec_1",
                        summaryRef:
                          "unreconcilable side effect: execution exe_abc123 escalated (tin_def456)",
                        occurredAt: "2026-12-17T06:00:00Z",
                      },
                      {
                        source: "VerifierOrphan",
                        severity: "Attention",
                        targetWorkspaceId: "ws_root",
                        dedupKey: "ver_orphan_1",
                        summaryRef:
                          "open verification ver_xyz789 has no active verifier execution (settle-without-conclude)",
                        occurredAt: "2026-12-17T06:05:00Z",
                        workId: "wrk_018f2b3c-4d5e-7abc-8def-069c27ddf335",
                        verificationId:
                          "ver_018f2b3c-4d5e-7abc-8def-069c27ddf336",
                        targetWorkRevision: 2,
                        availableActions: ["RetryVerification"],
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

      const { container } = wrap(
        <StudioTriageInbox
          projectId="prj_018f2b3c-4d5e-7abc-8def-069c27ddf330"
          workspaces={[rootNode]}
          onDiveWorkspace={vi.fn()}
        />,
      );

      await waitFor(() =>
        expect(screen.getByRole("form", { name: "重新启动验证" })).toBeTruthy(),
      );

      // Zero nested .arbor-card cages inside triage inbox rows
      expect(container.querySelector(".arbor-card")).toBeNull();
      // Zero leaked English boilerplate
      expect(container.textContent).not.toContain("unreconcilable side effect");
      expect(container.textContent).not.toContain("settle-without-conclude");

      // Embedded verifier retry in Triage Inbox allows immediate 1-click retry without mandatory typing
      const retrySubmit = screen.getByRole("button", {
        name: "提交重试",
      }) as HTMLButtonElement;
      expect(retrySubmit.disabled).toBe(false);
      fireEvent.click(retrySubmit);

      await waitFor(() => expect(submittedCommands).toHaveLength(1));
      expect(submittedCommands[0]?.commandType).toBe("RetryVerification");
    });
  });

  describe("3. Concise High-Standard Copy & Settings Polish", () => {
    it("eliminates leaked internal codes, fourth-wall adjectives, and duplicate form hints across zh-CN and en", () => {
      expect(
        zhCNMessages.settings.agentPreferences.globalInstructionsHint,
      ).not.toContain("A5");
      expect(
        enMessages.settings.agentPreferences.globalInstructionsHint,
      ).not.toContain("A5");
      expect(
        zhCNMessages.settings.agentPreferences.responseLanguageHelper,
      ).not.toContain("L1/L2/L3");
      expect(
        enMessages.settings.agentPreferences.responseLanguageHelper,
      ).not.toContain("L1/L2/L3");
      expect(zhCNMessages.settings.preferences.themeLightDesc).not.toMatch(
        /清爽中性|经典钴蓝/,
      );
      expect(zhCNMessages.settings.preferences.themeDarkDesc).not.toMatch(
        /沉静深邃|克制湛蓝/,
      );
      expect(enMessages.settings.preferences.themeLightDesc).not.toMatch(
        /Crisp neutral|classic cobalt/i,
      );
      expect(enMessages.settings.preferences.themeDarkDesc).not.toMatch(
        /Deep obsidian|refined sapphire/i,
      );
      expect(
        zhCNMessages.governance.forms.approvalCorrectionPlaceholder,
      ).not.toBe(zhCNMessages.governance.forms.approvalCorrectionHint);
    });

    it("removes Semantic-CPU and bilingual parenthetical clutter in Automation & Extensions panels, and de-emphasizes clean Save Instructions button", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                ok: true,
                status: 200,
                body: {
                  responseLanguage: "follow-ui",
                  uiLocale: "zh-CN",
                  effectiveLanguage: "zh-CN",
                  globalInstructions: "",
                  updatedAt: "2026-12-17T00:00:00Z",
                  entries: [],
                  roleBindings: {},
                  ollamaBaseUrl: "http://127.0.0.1:11434",
                  schedules: [],
                  servers: [],
                  discoveredTools: [],
                  plugins: [],
                  hooks: [],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        ),
      );

      const { container, unmount } = wrap(
        <div>
          <AgentPreferencesSection token="tok_ux" />
          <MemoryRoutingSchedulesPanel token="tok_ux" defaultExpanded />
          <McpAndPluginsPanel token="tok_ux" defaultExpanded />
        </div>,
        { locale: "zh-CN" },
      );

      const saveBtn = screen.getByRole("button", { name: "保存指令" });
      // Clean untouched button uses calm secondary styling instead of primary blue block
      expect(saveBtn.className).not.toContain("bg-primary");

      expect(container.textContent).not.toContain("(Planner)");
      expect(container.textContent).not.toContain("(Executor)");
      expect(container.textContent).not.toContain("(Dreaming)");
      expect(container.textContent).not.toContain("(UserPromptSubmit)");
      expect(container.textContent).not.toContain("(PreClaimCompletion)");
      unmount();

      const enView = wrap(
        <MemoryRoutingSchedulesPanel token="tok_ux" defaultExpanded />,
        { locale: "en" },
      );
      expect(enView.container.textContent).not.toContain("Semantic-CPU");
    });
  });

  describe("4. Clean Reasoning & Internal Tool Folding", () => {
    it("summarizes internal Semantic-CPU tool names in human-readable labels while preserving standard CLI tool names", () => {
      const { unmount } = wrap(
        <InlineToolActivityCard
          reasoningSummaries={["先梳理认证中间件改动范围，再委派执行器验证。"]}
          hasReasoning
          reasoningDurationMs={1800}
          toolEvents={[
            {
              callId: "c1",
              toolName: "dispatch_executor",
              status: "done",
              argumentsPreview: JSON.stringify({
                goal: "检查认证中间件并运行单测",
              }),
            },
          ]}
        />,
        { locale: "zh-CN" },
      );

      const toggleBtn = screen.getByRole("button", { expanded: false });
      expect(toggleBtn.textContent).not.toContain("dispatch_executor");
      expect(toggleBtn.textContent).toContain("检查认证中间件并运行单测");

      fireEvent.click(toggleBtn);
      expect(screen.getByRole("button", { expanded: true })).toBeTruthy();
      expect(screen.getByText(/先梳理认证中间件改动范围/)).toBeTruthy();
      unmount();

      // Standard CLI tools preserve exact names
      const { unmount: unmountCli } = wrap(
        <InlineToolActivityCard
          reasoningSummaries={["Check files"]}
          hasReasoning
          reasoningDurationMs={2400}
          toolEvents={[
            { callId: "c2", toolName: "read_file", status: "done" },
            { callId: "c3", toolName: "shell", status: "done" },
          ]}
        />,
        { locale: "zh-CN" },
      );
      expect(
        screen.getByRole("button", {
          name: /已思考 2\.4s · 调用 2 个工具 \(read_file, shell\)/,
        }),
      ).toBeTruthy();
      unmountCli();

      // Boundary case: >3 mixed internal + standard tools truncates cleanly with "+N" and zero raw Semantic-CPU names
      wrap(
        <InlineToolActivityCard
          reasoningSummaries={[]}
          toolEvents={[
            { callId: "m1", toolName: "workspace_memory_read", status: "done" },
            { callId: "m2", toolName: "mem", status: "done" },
            { callId: "m3", toolName: "dispatch_executor", status: "done" },
            { callId: "m4", toolName: "wait_external", status: "done" },
            { callId: "m5", toolName: "shell", status: "done" },
          ]}
        />,
        { locale: "zh-CN" },
      );
      const multiBtn = screen.getByRole("button", { expanded: false });
      expect(multiBtn.textContent).toContain(
        "调用 5 个工具 (读取记忆, 会话笔记, 执行步骤 +2)",
      );
      expect(multiBtn.textContent).not.toContain("workspace_memory_read");
      expect(multiBtn.textContent).not.toContain("dispatch_executor");
      expect(multiBtn.textContent).not.toContain("wait_external");
    });
  });

  describe("5. Fast Stream Mounting on Cold Workbench Load", () => {
    it("mounts ConversationTab and composer immediately using knownRootWorkspaceId while responsibility-tree is still pending", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: unknown) => {
          const url = String(input);
          if (url.includes("responsibility-tree")) {
            // Simulate slow cold responsibility-tree query
            return new Promise<Response>(() => undefined);
          }
          if (url.includes("transcript")) {
            return new Response(
              JSON.stringify({
                ok: true,
                status: 200,
                body: { watermark: 1, value: { entries: [] } },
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

      wrap(
        <StudioStreamPane
          projectId="prj_fast"
          hiddenOnMobile={false}
          streamWorkspaceId={null}
          knownRootWorkspaceId="ws_root_fast"
          onExitChildStream={vi.fn()}
        />,
      );

      // Composer mounts immediately without waiting on responsibility-tree!
      expect(await screen.findByLabelText("消息")).toBeTruthy();
      expect(screen.queryByText("正在准备对话…")).toBeNull();
    });
  });
});
