import type { TreeViewNode } from "@arbor/api-contracts";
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
import { subscribeModelConfigured } from "../src/api/modelConfigurationEvents.js";
import { SubmitHumanMessageForm } from "../src/commands/forms/SubmitHumanMessageForm.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { QueuePage } from "../src/pages/queue/QueuePage.js";
import { McpAndPluginsPanel } from "../src/pages/settings/McpAndPluginsPanel.js";
import { MemoryRoutingSchedulesPanel } from "../src/pages/settings/MemoryRoutingSchedulesPanel.js";
import { ModelServicesPanel } from "../src/pages/settings/ModelServicesPanel.js";
import { RememberedRulesPanel } from "../src/pages/settings/RememberedRulesPanel.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { DiffFileViewer } from "../src/views/DiffFileViewer.js";
import { computeDiffFiles } from "../src/views/diffModel.js";
import { WorkspaceTerminalPanel } from "../src/views/WorkspaceTerminalPanel.js";
import {
  inboxDto,
  installProjectQueue,
  queueSessionValue,
  treeDto,
} from "./fixtures/queue.js";
import {
  CHILD_NAME,
  CHILD_WS,
  installMockBackend,
  PROJECT_ID,
  RETIRED_WS,
  ROOT_WS,
  sessionValue,
  setViewportWidth,
} from "./fixtures/rightPanelTestHarness.js";
import { treeTypical } from "./fixtures/views.js";

describe("Interactive UI elements audit — Panels, Queue, Permissions & Settings", () => {
  const initialInnerWidth = window.innerWidth;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
    setViewportWidth(1440);
    window.history.replaceState(null, "", `/p/${PROJECT_ID}`);
    installMockBackend();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setViewportWidth(initialInnerWidth);
    window.history.replaceState(null, "", "/");
  });

  it("makes deleted-line numbers clickable in unified DiffFileViewer, sets aria-pressed on Terminal sub-tabs, and syncs compact QueuePage aria-pressed", async () => {
    const onSelectLine = vi.fn();
    const [diff] = computeDiffFiles([
      {
        path: "src/deletedLine.ts",
        status: "Modified",
        oldContent: "const keep = 1;\nconst removed = 2;\n",
        newContent: "const keep = 1;\nconst added = 3;\n",
      },
    ]);
    if (diff === undefined) throw new Error("expected diff");

    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <DiffFileViewer
            file={diff}
            mode="unified"
            onSelectLineForComment={onSelectLine}
          />
          <WorkspaceTerminalPanel workspaceId={CHILD_WS} token="tok_panel" />
        </I18nProvider>
      </ThemeProvider>,
    );

    // Deleted line 2 has a visible clickable button with text "2" (and no empty-text line buttons)
    const commentBtns = screen.getAllByRole("button", {
      name: /在第 \d+ 行添加批注/,
    });
    for (const btn of commentBtns) {
      expect(
        (btn.textContent ?? "").replace(/\+/g, "").trim().length,
      ).toBeGreaterThan(0);
    }
    fireEvent.click(commentBtns[1] as HTMLElement);
    expect(onSelectLine).toHaveBeenCalledWith("src/deletedLine.ts", 2);

    // Terminal sub-tabs expose aria-pressed
    const sandboxTab = screen.getByRole("button", { name: "沙箱终端" });
    const processesTab = screen.getByRole("button", { name: /后台任务/ });
    expect(sandboxTab.getAttribute("aria-pressed")).toBe("true");
    expect(processesTab.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(processesTab);
    expect(sandboxTab.getAttribute("aria-pressed")).toBe("false");
    expect(processesTab.getAttribute("aria-pressed")).toBe("true");
    unmount();

    // Compact (<1024px) QueuePage keeps aria-pressed=false while Sheet is closed
    setViewportWidth(390);
    installProjectQueue(
      treeDto.nodes,
      () => [
        {
          entryKey: "gov:fpr_compact_q:1",
          kind: "Governance",
          summary: "compact decision item",
          watermark: 1,
        },
      ],
      () => inboxDto([]),
    );
    const qClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <I18nProvider>
        <QueryClientProvider client={qClient}>
          <SessionContext.Provider value={queueSessionValue as never}>
            <QueuePage route={{ name: "queue", projectId: "prj_1" } as never} />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    const queueItemBtn = await screen.findByRole("button", {
      name: /compact decision item/,
    });
    expect(queueItemBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(queueItemBtn);
    expect(queueItemBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(queueItemBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("disables PermissionModeSwitch on retired workspaces in StudioInspector & RememberedRulesPanel, respects permissionCeiling, and passes rootWorkspaceId to SelfHealingBlockCard", async () => {
    const retiredTree: { readonly nodes: ReadonlyArray<TreeViewNode> } = {
      nodes: [
        ...treeTypical.nodes,
        {
          workspaceId: RETIRED_WS as TreeViewNode["workspaceId"],
          parentWorkspaceId: ROOT_WS as TreeViewNode["parentWorkspaceId"],
          name: "已归档子工作区",
          status: "retired",
          subtreeAttention: { attention: 0, actionRequired: 0 },
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("responsibility-tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { value: retiredTree, watermark: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("workspace-detail")) {
          const isChild = bodyStr.includes(CHILD_WS);
          const isRetired = bodyStr.includes(RETIRED_WS);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  workspaceId: isRetired
                    ? RETIRED_WS
                    : isChild
                      ? CHILD_WS
                      : ROOT_WS,
                  permissionMode: "Ask",
                  permissionCeiling: isChild ? "Ask" : "Bypass",
                  responsibility: {
                    purpose: "Workspace purpose",
                    ownedResponsibilities: [],
                    includes: [],
                    excludes: [],
                  },
                  boundary: { addresses: [] },
                  dependencies: [],
                  ...(isRetired
                    ? {
                        inboxUnconsumed: [
                          {
                            entryKey: "leg:1",
                            kind: "Governance",
                            summary: "unbound legacy",
                            watermark: 1,
                            target: {
                              kind: "RetryVerificationUnboundLegacy",
                            },
                          },
                        ],
                      }
                    : {}),
                  workspaceSandboxAuthorization: {
                    expectedAuthorizationRevision: 1,
                    resourceBoundaryRevision: 1,
                    workspacePolicyRevision: 1,
                    current: {
                      state: "Granted",
                      profile: "WorkspaceWrite",
                      providerId: "linux-bwrap",
                      networkPolicy: {
                        version: 1,
                        mode: "Enabled",
                        destinations: [],
                      },
                      expiresAt: null,
                      origin: { kind: "Human" },
                    },
                  },
                },
                watermark: 1,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/permission-mode")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                permissionMode: "Ask",
                effectiveMode: "Ask",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { files: [], entries: [], processes: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const retiredNode = retiredTree.nodes.find(
      (candidate) => candidate.workspaceId === RETIRED_WS,
    );
    if (retiredNode === undefined) throw new Error("expected retiredNode");

    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <StudioInspector
                projectId={PROJECT_ID}
                node={retiredNode}
                nodes={retiredTree.nodes}
                onClose={vi.fn()}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "概览" }));
    const modeFieldset = await screen.findByRole("group", {
      name: "工作区权限档位",
    });
    for (const btn of within(modeFieldset).getAllByRole("button")) {
      expect(btn.hasAttribute("disabled")).toBe(true);
    }
    // SelfHealingBlockCard receives rootWorkspaceId so it offers replacement work instead of a dead "前往工作台发起替代任务" link
    expect(
      await screen.findByRole("button", { name: "基于原目标发起替代任务" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "前往工作台发起替代任务" }),
    ).toBeNull();
    unmount();

    // RememberedRulesPanel locks Bypass when permissionCeiling === "Ask" and locks all modes on retired workspace
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <RememberedRulesPanel
                actor="user:local"
                projectId={PROJECT_ID}
                token="tok_panel"
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const childGroup = await screen.findByRole("group", {
      name: new RegExp(CHILD_NAME),
    });
    const bypassButtons = within(childGroup).getAllByRole("button");
    expect(bypassButtons[0]?.hasAttribute("disabled")).toBe(false); // Plan
    expect(bypassButtons[1]?.hasAttribute("disabled")).toBe(false); // Ask
    expect(bypassButtons[2]?.hasAttribute("disabled")).toBe(true); // Bypass locked by Ask ceiling

    const retiredGroup = await screen.findByRole("group", {
      name: /已归档子工作区/,
    });
    for (const btn of within(retiredGroup).getAllByRole("button")) {
      expect(btn.hasAttribute("disabled")).toBe(true);
    }
  });

  it("surfaces upload failure from ComposerMediaToolbar file input, notifies model configured from ModelServicesPanel, and disables empty settings submits", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/attachments/upload")) {
          return new Response("too large", { status: 413 });
        }
        if (url.includes("/api/v1/settings/models")) {
          if (init?.method === "POST" || init?.method === "PUT") {
            return new Response(
              JSON.stringify({ ok: true, status: 200, body: { ok: true } }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                ok: true,
                mode: "multi-model",
                activeDeploymentId: "dep_1",
                deployments: [
                  {
                    deploymentId: "dep_1",
                    label: "Claude",
                    protocol: "anthropic-messages",
                    endpoint: "https://api.anthropic.com/v1/messages",
                    model: "claude-sonnet-4-5",
                    isDefault: false,
                    hasConfiguredKey: true,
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
              policy: {
                enabled: true,
                minIdleMinutes: 10,
                maxDailyAutoRunsPerWorkspace: 2,
              },
              servers: [],
              discoveredTools: [],
              plugins: [],
              hooks: [],
              entries: [],
              schedules: [],
              routing: { roleBindings: {} },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let modelConfiguredCount = 0;
    const unsubModel = subscribeModelConfigured(() => {
      modelConfiguredCount += 1;
    });

    try {
      render(
        <ThemeProvider>
          <I18nProvider>
            <QueryClientProvider client={client}>
              <SessionContext.Provider value={sessionValue}>
                <SubmitHumanMessageForm
                  actor="user:local"
                  projectId={PROJECT_ID}
                  targetWorkspaceId={ROOT_WS}
                  token="tok_panel"
                  onSubmitted={vi.fn()}
                />
                <ModelServicesPanel projectId={PROJECT_ID} token="tok_panel" />
                <McpAndPluginsPanel token="tok_panel" defaultExpanded />
                <MemoryRoutingSchedulesPanel
                  token="tok_panel"
                  defaultExpanded
                />
              </SessionContext.Provider>
            </QueryClientProvider>
          </I18nProvider>
        </ThemeProvider>,
      );

      // 1. Failed file input upload via ComposerMediaToolbar shows upload error alert
      const fileInput = document.querySelector(
        'input[type="file"]',
      ) as HTMLInputElement;
      const badFile = new File(["payload"], "broken.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [badFile] } });
      expect(await screen.findByText(/附件上传失败：broken\.png/)).toBeTruthy();

      // 2. Switching default deployment in ModelServicesPanel fires notifyModelConfigured
      const setDefaultBtn = await screen.findByRole("button", {
        name: "设为默认",
      });
      fireEvent.click(setDefaultBtn);
      await waitFor(() => expect(modelConfiguredCount).toBe(1));

      // 3. DreamingPolicySection, McpAndPluginsPanel, and MemoryRoutingSchedulesPanel disable clean/empty submit buttons
      const saveDreamBtn = screen.getByRole("button", {
        name: "保存整理策略",
      });
      expect(saveDreamBtn.hasAttribute("disabled")).toBe(true);

      const addMcpBtn = screen.getByRole("button", { name: "添加 MCP" });
      expect(addMcpBtn.hasAttribute("disabled")).toBe(true);

      const addHookBtn = screen.getByRole("button", { name: "添加钩子" });
      expect(addHookBtn.hasAttribute("disabled")).toBe(true);

      const saveMemBtn = screen.getByRole("button", { name: "保存记忆" });
      expect(saveMemBtn.hasAttribute("disabled")).toBe(true);

      const addSchedBtn = screen.getByRole("button", { name: "添加定时任务" });
      expect(addSchedBtn.hasAttribute("disabled")).toBe(true);
    } finally {
      unsubModel();
    }
  });
});
