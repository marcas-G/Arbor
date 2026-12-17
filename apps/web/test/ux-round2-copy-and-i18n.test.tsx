import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubmitHumanMessageForm } from "../src/commands/forms/SubmitHumanMessageForm.js";
import {
  buildComposerCommandCatalog,
  parseComposerSlashInput,
} from "../src/commands/forms/slashCommandParser.js";
import { BatchProposalActionBar } from "../src/conversation/BatchProposalActionBar.js";
import {
  ClarificationCard,
  formatClarificationFollowUpMessage,
} from "../src/conversation/ClarificationCard.js";
import {
  formatBatchProposalFollowUpMessage,
  formatProposalFollowUpMessage,
  ProposalFollowUpThread,
} from "../src/conversation/ProposalFollowUpThread.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { enMessages } from "../src/i18n/locales/en/index.js";
import { zhCNMessages } from "../src/i18n/locales/zh-CN/index.js";
import { LOCALE_STORAGE_KEY, type Locale } from "../src/i18n/types.js";
import {
  MODEL_ONBOARDING_STORAGE_KEY,
  ModelSetupGate,
} from "../src/pages/ModelSetupGate.js";
import { McpAndPluginsPanel } from "../src/pages/settings/McpAndPluginsPanel.js";
import { MemoryRoutingSchedulesPanel } from "../src/pages/settings/MemoryRoutingSchedulesPanel.js";
import { ModelServicesPanel } from "../src/pages/settings/ModelServicesPanel.js";
import { SettingsPage } from "../src/pages/settings/SettingsPage.js";
import { ResponseStatusPanel } from "../src/pages/workspace/ConversationMessageRow.js";
import { HumanTurnCard } from "../src/pages/workspace/HumanTurnCard.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { Topbar } from "../src/shell/Topbar.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { StudioModelSwitcher } from "../src/studio/StudioModelSwitcher.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const sessionValue: SessionContextValue = {
  token: "tok_r2",
  actor: "user:local",
  projectId: "prj_r2",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function wrap(ui: ReactNode, locale: Locale = "zh-CN") {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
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

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectTsFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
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

describe("Round 2 Frontend Aesthetic, Copy Restraint & i18n Unification", () => {
  it("eliminates scattered hardcoded bilingual copy branches across apps/web/src", () => {
    const srcDir = join(process.cwd(), "src");
    const files = collectTsFiles(srcDir);
    const forbiddenFlagVar = /\bconst\s+(?:isEn|isZh)\s*=/;
    const violations: string[] = [];

    for (const file of files) {
      const rel = relative(srcDir, file).replace(/\\/g, "/");
      if (rel.startsWith("i18n/")) continue;
      const source = readFileSync(file, "utf8");
      if (forbiddenFlagVar.test(source)) {
        violations.push(`${rel}: contains local isEn/isZh copy flag`);
      }
      for (const match of source.matchAll(
        /\blocale\s*[!=]==\s*["'](?:en|zh-CN)["']/g,
      )) {
        const lineIndex =
          source.slice(0, match.index ?? 0).split("\n").length - 1;
        const lines = source.split("\n");
        const line = lines[lineIndex] ?? "";
        const windowText = lines
          .slice(Math.max(0, lineIndex - 1), lineIndex + 3)
          .join(" ");
        const isAllowedNonCopy =
          line.includes("en-US") ||
          line.includes("setLocale(") ||
          line.includes("checked={") ||
          line.includes("enMessages") ||
          windowText.includes("languageZhCNDesc") ||
          line.includes('listSeparator = locale === "zh-CN"') ||
          (rel === "views/TranscriptView.tsx" &&
            line.includes("return summary"));
        if (!isAllowedNonCopy) {
          violations.push(`${rel}:${lineIndex + 1}: ${line.trim()}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("removes repeated verification jargon, leaked internal kernel identifiers, and bare error codes from i18n copy", () => {
    const verifyKeys = [
      "workspaceVerifyHint",
      "workspaceVerifyAgentHint",
      "workspaceVerifyCommandHint",
      "workspaceVerifySummarySnapshotPassClean",
      "workspaceVerifySummarySnapshotPassChanged",
      "workspaceVerifySummaryCommandPass",
      "workspaceVerifySummaryCommandFail",
      "workspaceVerifySummaryPrepFailed",
    ] as const;

    for (const key of verifyKeys) {
      expect(zhCNMessages.studio[key]).not.toContain("临时隔离副本");
      expect(enMessages.studio[key]).not.toContain("isolated temporary copy");
    }

    expect(zhCNMessages.studio.memoryIndexHeading).not.toContain("MEMORY.md");
    expect(enMessages.studio.memoryIndexHeading).not.toContain("MEMORY.md");
    expect(zhCNMessages.studio.memoryWorkingNotesHeading).not.toContain(
      "WorkingNotes",
    );
    expect(zhCNMessages.studio.cpuExecutorBlobsLabel).not.toContain(".blobs");
    expect(enMessages.studio.cpuExecutorBlobsLabel).not.toContain(".blobs");
    expect(zhCNMessages.studio.cpuExecutorModeWarm).not.toContain("热缓存");
    expect(enMessages.studio.cpuExecutorModeWarm).not.toContain("Warm");
    expect(zhCNMessages.studio.cpuExecutorStatusYielded).not.toContain("水位");
    expect(enMessages.studio.cpuExecutorFlushedBadge).not.toContain(
      "Dirty trace",
    );

    expect(
      zhCNMessages.settings.modelServices.gate.localConfigurationRequired,
    ).not.toContain("local-configuration-required");
    expect(
      enMessages.settings.modelServices.gate.localConfigurationRequired,
    ).not.toContain("local-configuration-required");

    expect(zhCNMessages.devtoolsOps.preview.hmrSupportedNote).not.toContain(
      "宿主机",
    );
    expect(zhCNMessages.devtoolsOps.preview.loopbackOnlyNote).not.toContain(
      "控制面",
    );
    expect(enMessages.devtoolsOps.preview.loopbackOnlyNote).not.toContain(
      "control plane",
    );

    const zhSlash = buildComposerCommandCatalog([], [], "zh-CN");
    expect(zhSlash.find((c) => c.name === "clear")?.description).not.toContain(
      "纪元",
    );
  });

  it("keeps primary local-configuration-required prose clean while exposing diagnostic code inside collapsed <details>", async () => {
    window.localStorage.removeItem(MODEL_ONBOARDING_STORAGE_KEY);
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              init?.method === "POST"
                ? {
                    ok: false,
                    code: "model-setup/local-configuration-required",
                  }
                : { configured: false },
            ),
            {
              status: init?.method === "POST" ? 403 : 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      ),
    );

    wrap(
      <ModelSetupGate>
        <div>app</div>
      </ModelSetupGate>,
      "zh-CN",
    );

    const guide = await screen.findByTestId("first-install-model-guide");
    fireEvent.click(
      within(guide).getByRole("button", { name: "前往配置模型" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("模型名称"), {
      target: { value: "gpt-4.1" },
    });
    fireEvent.change(within(dialog).getByLabelText("API Key"), {
      target: { value: "sk-test-diag" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    const alert = await within(dialog).findByRole("alert");
    const primaryLine = alert.firstElementChild;
    expect(primaryLine?.textContent).toBe(
      "仅允许在本机（127.0.0.1 / localhost）修改模型配置。",
    );
    expect(primaryLine?.textContent).not.toContain(
      "local-configuration-required",
    );
    const details = alert.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain(
      "model-setup/local-configuration-required",
    );
  });

  it("unifies collapse/expand button labels across adjacent McpAndPluginsPanel and MemoryRoutingSchedulesPanel in zh-CN and en", () => {
    const zh = wrap(
      <div>
        <McpAndPluginsPanel token="tok" />
        <MemoryRoutingSchedulesPanel token="tok" />
      </div>,
      "zh-CN",
    );
    expect(
      within(zh.container).getAllByRole("button", { name: "展开管理" }),
    ).toHaveLength(2);
    zh.unmount();

    const en = wrap(
      <div>
        <McpAndPluginsPanel token="tok" />
        <MemoryRoutingSchedulesPanel token="tok" />
      </div>,
      "en",
    );
    expect(
      within(en.container).getAllByRole("button", { name: "Manage" }),
    ).toHaveLength(2);
    en.unmount();
  });

  it("hides redundant visual labels via sr-only in follow-up, clarification, and batch-revise cards while keeping accessible labels and validating missing answers", () => {
    const { unmount } = wrap(
      <div>
        <ProposalFollowUpThread
          projectId="prj_r2"
          workspaceId="ws_1"
          actor="user:local"
          proposalId="fpr_1"
          proposalName="auth"
          proposalRevision={1}
          defaultOpen
        />
        <ClarificationCard
          projectId="prj_r2"
          request={{
            requestId: "clr_r2",
            workspaceId: "ws_1",
            status: "Pending",
            createdAt: "2026-12-17T00:00:00Z",
            questions: [
              {
                id: "q1",
                question: "Select target?",
                multiSelect: false,
                options: [{ label: "Linux" }],
              },
            ],
          }}
          onAnswered={vi.fn()}
        />
        <BatchProposalActionBar
          projectId="prj_r2"
          workspaceId="ws_1"
          actor="user:local"
          onCompleted={vi.fn()}
          proposals={[
            { id: "1", proposalId: "fpr_a", proposalRevision: 1, label: "a" },
            { id: "2", proposalId: "fpr_b", proposalRevision: 1, label: "b" },
          ]}
        />
      </div>,
      "en",
    );

    const proposalTextarea = screen.getByLabelText(
      "Follow-up question or revision feedback",
    );
    expect(
      proposalTextarea.parentElement?.querySelector("label")?.className,
    ).toContain("sr-only");

    fireEvent.click(screen.getByRole("button", { name: "Ask a Follow-up" }));
    const clarificationTextarea = screen.getByLabelText(
      "Ask Agent a follow-up (no answers required yet)",
    );
    expect(
      clarificationTextarea.parentElement?.querySelector("label")?.className,
    ).toContain("sr-only");

    // Empty clarification submission surfaces localized error
    fireEvent.click(screen.getByRole("button", { name: "Submit Answers" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "Please answer each question before submitting.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Revise All" }));
    const batchTextarea = screen.getByLabelText("Batch revision feedback");
    expect(
      batchTextarea.parentElement?.querySelector("label")?.className,
    ).toContain("sr-only");
    unmount();
  });

  it("localizes ResponseStatusPanel timeout phase diagnostics cleanly in zh-CN and en", () => {
    const failedMsg = {
      key: "msg_timeout_1",
      messageId: "msg_timeout_1",
      role: "human" as const,
      body: "Run diagnostics",
      occurredAt: "2026-12-17T08:00:00Z",
      responseStatus: {
        state: "NeedsAttention" as const,
        reason: "RetryBudgetExhausted" as const,
        canResume: true,
        diagnostic: {
          timeoutPhase: "FirstEventTimeout" as const,
          providerAttempts: 2,
        },
      },
    };

    const zh = wrap(
      <ResponseStatusPanel
        message={failedMsg as never}
        projectId="prj_r2"
        isRoot
        actor="user:local"
        token="tok_r2"
        onResumed={vi.fn()}
      />,
      "zh-CN",
    );
    fireEvent.click(within(zh.container).getByText("详情"));
    expect(zh.container.textContent).toContain("首包超时");
    zh.unmount();

    const en = wrap(
      <ResponseStatusPanel
        message={failedMsg as never}
        projectId="prj_r2"
        isRoot
        actor="user:local"
        token="tok_r2"
        onResumed={vi.fn()}
      />,
      "en",
    );
    fireEvent.click(within(en.container).getByText("Details"));
    expect(en.container.textContent).toContain("First-byte timeout");
    en.unmount();
  });

  it("keeps StudioSettingsModal active section stable across parent re-renders with inline onOpenChange and covers pill hit-targets with radio inputs", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, body: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const { rerender } = wrap(
      <StudioSettingsModal
        open
        projectId="prj_r2"
        initialSection="preferences"
        onOpenChange={() => undefined}
      />,
      "en",
    );

    const darkRadio = screen.getByRole("radio", { name: /^Dark/ });
    expect(darkRadio.className).toContain("inset-0");

    fireEvent.click(
      screen.getByRole("button", { name: "Memory & Automation" }),
    );
    expect(
      screen.getByRole("heading", { name: "Memory & Automation" }),
    ).toBeTruthy();

    // Re-rendering with a fresh inline onOpenChange reference must NOT reset section back to initialSection
    rerender(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider
            client={
              new QueryClient({ defaultOptions: { queries: { retry: false } } })
            }
          >
            <SessionContext.Provider value={sessionValue}>
              <StudioSettingsModal
                open
                projectId="prj_r2"
                initialSection="preferences"
                onOpenChange={() => undefined}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(
      screen.getByRole("heading", { name: "Memory & Automation" }),
    ).toBeTruthy();
  });

  it("forbids hardcoded CJK UI literals outside i18n dictionaries (except wire-tag parsers and status token normalizers)", () => {
    const srcDir = join(process.cwd(), "src");
    const files = collectTsFiles(srcDir);
    const allowedCjkFiles = new Set([
      "conversation/ClarificationCard.tsx",
      "conversation/ProposalFollowUpThread.tsx",
      "studio/StudioStatusDot.tsx",
      "tokens.ts",
      "views/TranscriptView.tsx",
    ]);
    const cjkViolations: string[] = [];

    for (const file of files) {
      const rel = relative(srcDir, file).replace(/\\/g, "/");
      if (rel.startsWith("i18n/") || allowedCjkFiles.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
      withoutBlockComments.split("\n").forEach((line, idx) => {
        const withoutLineComment = line.replace(/\/\/.*$/, "");
        if (/[\u4e00-\u9fff]/u.test(withoutLineComment)) {
          cjkViolations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(cjkViolations).toEqual([]);
  });

  it("strips raw Chinese follow-up protocol tags and internal IDs from HumanTurnCard in both en and zh-CN", () => {
    const clarificationBody = formatClarificationFollowUpMessage(
      "clr_0195a8f3-4d12-7890-abcd-ef1234567890",
      "Should verification cover mobile viewports too?",
    );
    const proposalBody = formatProposalFollowUpMessage({
      proposalId: "fpr_0195a8f3-1111-7000-8000-abcdef123456",
      proposalName: "auth-domain",
      proposalRevision: 2,
      message: "Move packages/ports out before splitting",
    });
    const batchBody = formatBatchProposalFollowUpMessage({
      proposals: [
        { proposalId: "fpr_0195a1", label: "auth-domain" },
        { proposalId: "fpr_0195a2", label: "api-layer" },
      ],
      message: "Merge both into core-backend",
    });

    const onCopy = vi.fn();
    const enView = wrap(
      <div>
        <HumanTurnCard
          workspaceId="ws_root"
          canInteract
          copied={false}
          onCopy={onCopy}
          message={{
            key: "m1",
            messageId: "m1",
            role: "human",
            body: clarificationBody,
            occurredAt: "2026-12-17T09:00:00Z",
          }}
        />
        <HumanTurnCard
          workspaceId="ws_root"
          canInteract
          copied={false}
          onCopy={onCopy}
          message={{
            key: "m2",
            messageId: "m2",
            role: "human",
            body: proposalBody,
            occurredAt: "2026-12-17T09:01:00Z",
          }}
        />
        <HumanTurnCard
          workspaceId="ws_root"
          canInteract
          copied={false}
          onCopy={onCopy}
          message={{
            key: "m3",
            messageId: "m3",
            role: "human",
            body: batchBody,
            occurredAt: "2026-12-17T09:02:00Z",
          }}
        />
      </div>,
      "en",
    );

    const text = enView.container.textContent ?? "";
    expect(text).toContain("Clarification follow-up");
    expect(text).toContain("Proposal follow-up · auth-domain");
    expect(text).toContain("Batch proposal revision (2)");
    expect(text).toContain("Should verification cover mobile viewports too?");
    expect(text).toContain("Move packages/ports out before splitting");
    expect(text).toContain("Merge both into core-backend");
    expect(text).not.toContain("clr_0195a8f3");
    expect(text).not.toContain("fpr_0195");
    expect(text).not.toContain("针对澄清问题");
    expect(text).not.toContain("待办提案");

    const firstCopyBtn = within(enView.container).getAllByRole("button", {
      name: "Copy",
    })[0];
    if (firstCopyBtn === undefined) throw new Error("expected Copy button");
    fireEvent.click(firstCopyBtn);
    expect(onCopy).toHaveBeenCalledWith(
      "Should verification cover mobile viewports too?",
    );
    enView.unmount();
  });

  it("keeps Topbar inspector toggle accessible on mobile viewports and compacts mobile composer controls", () => {
    const view = wrap(
      <StudioProvider projectScopeKey="prj_r2">
        <Topbar
          route={{ name: "workbench", projectId: "prj_r2" }}
          onOpenProjects={vi.fn()}
        />
        <SubmitHumanMessageForm
          actor="user:local"
          token="tok_r2"
          projectId="prj_r2"
          targetWorkspaceId="ws_root"
          isResponseRunning
          leadingToolbar={
            <StudioModelSwitcher
              token="tok_r2"
              hostModels={{
                ok: true,
                mode: "multi-model",
                activeDeploymentId: "dep_1",
                deployments: [
                  {
                    deploymentId: "dep_1",
                    label: "Claude",
                    protocol: "anthropic-messages",
                    endpoint: "https://api.anthropic.com/v1/messages",
                    model: "claude-sonnet-4-5-20250929",
                    isDefault: true,
                    hasConfiguredKey: true,
                    qualification: "Verified",
                    lastCheckStatus: "ok",
                  },
                ],
              }}
              onOpenModelSettings={vi.fn()}
            />
          }
          stopAction={{
            label: "Stop",
            onStop: vi.fn(),
          }}
        />
      </StudioProvider>,
      "en",
    );

    const inspectorBtn = screen.getByRole("button", {
      name: enMessages.studio.toggleInspector,
    });
    expect(inspectorBtn.className).not.toContain("max-[47.99rem]:hidden");

    // Stop button stays icon-sized (max-sm:size-8) on mobile even before typing a queued message
    const stopBtn = screen.getByRole("button", { name: "Stop" });
    expect(stopBtn.className).toContain("max-sm:size-8");
    view.unmount();

    const inspectorView = wrap(
      <StudioInspector
        projectId="prj_r2"
        node={undefined}
        onClose={vi.fn()}
        inSheet
      />,
      "en",
    );
    const tabsGroup = within(inspectorView.container).getByRole("group", {
      name: enMessages.studio.inspectorTabsAria,
    });
    expect(tabsGroup.parentElement?.className).toContain("overflow-x-auto");
    inspectorView.unmount();
  });

  it("supports collapsing expanded SettingsPage panels, renders maintenance section heading, aligns standalone ModelServicesPanel, and aliases /auto", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              projects: [
                {
                  projectId: "prj_r2",
                  name: "Arbor",
                  lifecycle: "Open",
                  revision: 1,
                  rootWorkspaceId: "ws_root",
                },
              ],
              servers: [],
              discoveredTools: [],
              memories: [],
              schedules: [],
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    );

    const view = wrap(
      <div>
        <McpAndPluginsPanel token="tok_r2" showCollapsedHeading={false} />
        <MemoryRoutingSchedulesPanel
          token="tok_r2"
          showCollapsedHeading={false}
        />
        <ModelServicesPanel projectId="prj_r2" token="tok_r2" />
        <SettingsPage route={{ name: "settings", projectId: "prj_r2" }} />
      </div>,
      "zh-CN",
    );

    const manageBtns = screen.getAllByRole("button", { name: "展开管理" });
    if (manageBtns[0] === undefined) throw new Error("expected manage button");
    fireEvent.click(manageBtns[0]);
    const collapseBtn = await screen.findByRole("button", { name: "收起" });
    expect(collapseBtn).toBeTruthy();
    fireEvent.click(collapseBtn);

    const maintenanceSection = view.container.querySelector(
      "#settings-maintenance",
    );
    expect(maintenanceSection?.querySelector("h2")?.textContent).toBe(
      "数据与版本",
    );

    // Standalone ModelServicesPanel does not indent header by pr-12
    const modelSection = screen.getAllByLabelText("模型与外部服务")[0];
    if (modelSection === undefined) throw new Error("expected model section");
    expect(modelSection.firstElementChild?.className).not.toContain("pr-12");

    // /auto aliases /bypass and slash descriptions remove redundant (Bypass)/(Plan)/(Ask)
    expect(parseComposerSlashInput("/auto", [], [])).toEqual({
      kind: "permission-mode",
      mode: "Bypass",
    });
    expect(zhCNMessages.studio.slashDescAuto).not.toContain("Bypass");
    expect(enMessages.studio.slashDescAuto).not.toContain("Bypass");
    expect(zhCNMessages.views.workDetail.blockedHint).not.toContain("治理动作");
    expect(
      zhCNMessages.settings.modelServices.websearch.legacyHostNotice,
    ).not.toContain("守护进程");

    view.unmount();
  });
});
