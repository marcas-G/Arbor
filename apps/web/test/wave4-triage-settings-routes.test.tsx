import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dismissWorkspaceBlocker } from "../src/api/workspaceBlockers.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { enMessages } from "../src/i18n/locales/en/index.js";
import { zhCNMessages } from "../src/i18n/locales/zh-CN/index.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { AppRouter } from "../src/pages/AppRouter.js";
import { QueuePage } from "../src/pages/queue/QueuePage.js";
import { ModelServicesPanel } from "../src/pages/settings/ModelServicesPanel.js";
import { RememberedRulesPanel } from "../src/pages/settings/RememberedRulesPanel.js";
import { SettingsPage } from "../src/pages/settings/SettingsPage.js";
import { AppProviders } from "../src/providers/AppProviders.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioCommandPalette } from "../src/studio/StudioCommandPalette.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { treeTypical } from "./fixtures/views.js";

const sessionValue: SessionContextValue = {
  token: "tok_wave4",
  actor: "user:local",
  projectId: "prj_wave4",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const wrap = (node: ReactNode, session: SessionContextValue = sessionValue) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return {
    client,
    element: (
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={session}>
              {node}
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>
    ),
  };
};

const walkFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Wave 4 — Complete /api/v1/* API migration & blocker dismiss", () => {
  it("contains ZERO deprecated /host-workspace/* or /host-config/* fetch calls in apps/web/src", () => {
    const srcDir = join(process.cwd(), "src");
    const files = walkFiles(srcDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, `${file} contains legacy /host-workspace/`).not.toMatch(
        /["'`]\/host-workspace\//,
      );
      expect(text, `${file} contains legacy /host-config/`).not.toMatch(
        /["'`]\/host-config\//,
      );
    }
  });

  it("calls POST /api/v1/workspaces/:wsId/blockers/:blockerId/dismiss", async () => {
    const calls: Array<{ readonly url: string; readonly method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method ?? "GET" });
        return json({
          ok: true,
          status: 200,
          body: {
            dismissed: true,
            workspaceId: "ws_1",
            blockerId: "blk_01",
          },
        });
      }),
    );

    const res = await dismissWorkspaceBlocker("ws_1", "blk_01", "tok_wave4");
    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      {
        url: "/api/v1/workspaces/ws_1/blockers/blk_01/dismiss",
        method: "POST",
      },
    ]);
  });
});

describe("Wave 4 — Step 11 Triage Inbox, WorkEpisodeBlocked & Proposal Modify", () => {
  it("renders localized WorkEpisodeBlocked summary, collapsible diagnostics, direct Dismiss button, and avoids N+1 verification queries", async () => {
    const requestedUrls: string[] = [];
    let dismissed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(`${init?.method ?? "GET"} ${url}`);
        if (
          url ===
            "/api/v1/workspaces/ws_018f6a2e-0000-7000-8000-000000000002/blockers/blk_99/dismiss" &&
          init?.method === "POST"
        ) {
          dismissed = true;
          return json({
            ok: true,
            status: 200,
            body: {
              dismissed: true,
              workspaceId: "ws_018f6a2e-0000-7000-8000-000000000002",
              blockerId: "blk_99",
            },
          });
        }
        if (url.includes("/clarifications")) {
          return json({ ok: true, status: 200, body: { requests: [] } });
        }
        if (url === "/views/attention") {
          return json({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                rows: dismissed
                  ? []
                  : [
                      {
                        source: "WorkEpisodeBlocked",
                        severity: "ActionRequired",
                        targetWorkspaceId:
                          "ws_018f6a2e-0000-7000-8000-000000000002",
                        dedupKey: "blocker:blk_99",
                        blockerId: "blk_99",
                        summaryRef:
                          "Work is blocked by a terminal no-effect action denial.",
                        occurredAt: "2026-12-11T10:00:00.000Z",
                        failureCode: "InvocationAuthorityDenied",
                        safeDiagnostic: "Write outside workspace root denied",
                        availableActions: ["DismissBlocker"],
                      },
                    ],
              },
            },
          });
        }
        return json({
          ok: true,
          status: 200,
          body: { value: { unconsumed: [] }, watermark: 1 },
        });
      }),
    );

    const [rootNode, childNode] = treeTypical.nodes;
    if (rootNode === undefined || childNode === undefined) {
      throw new Error("Expected root and child fixture nodes");
    }
    const nodes: ReadonlyArray<TreeViewNode> = [
      {
        ...rootNode,
        currentWork: {
          workId: "wrk_root_running" as never,
          objective: "Root running",
          status: "Open",
          revision: 1 as never,
          activeExecution: {
            executionId: "exe_1" as never,
            admittedAt: "2026-12-11T09:00:00.000Z",
          },
        },
      },
      {
        ...childNode,
        currentWork: {
          workId: "wrk_child_open" as never,
          objective: "Child open",
          status: "Open",
          revision: 1 as never,
        },
      },
    ];

    const { element } = wrap(
      <StudioTriageInbox
        projectId="prj_wave4"
        workspaces={nodes}
        onDiveWorkspace={vi.fn()}
      />,
    );
    render(element);

    expect(await screen.findByText("执行受阻")).toBeTruthy();
    expect(
      screen.queryByText(
        "Work is blocked by a terminal no-effect action denial.",
      ),
    ).toBeNull();
    expect(screen.queryByText("未知状态")).toBeNull();
    expect(screen.queryByText("未知来源")).toBeNull();

    // Collapsible diagnostic details
    fireEvent.click(screen.getByText("查看诊断详情"));
    expect(
      screen.getByText("Write outside workspace root denied"),
    ).toBeTruthy();

    // Zero N+1 /views/verification queries fired for executing root or child workspaces
    expect(
      requestedUrls.some((entry) => entry.includes("/views/verification")),
    ).toBe(false);

    // Direct in-place Dismiss button clears the blocker
    fireEvent.click(screen.getByRole("button", { name: "清除提醒" }));
    await waitFor(() =>
      expect(
        requestedUrls.includes(
          "POST /api/v1/workspaces/ws_018f6a2e-0000-7000-8000-000000000002/blockers/blk_99/dismiss",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.queryByText("执行受阻")).toBeNull());
  });

  it("renders structured proposal details in QueueDetail and supports Modify decision submission", async () => {
    const commandSubmissions: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          commandSubmissions.push(
            JSON.parse(String(init?.body)) as Record<string, unknown>,
          );
          return json({
            ok: true,
            status: 200,
            body: { commandId: "cmd_mod_1", resolution: "Committed" },
          });
        }
        if (url === "/views/responsibility-tree") {
          return json({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                nodes: [
                  {
                    workspaceId: "ws_root",
                    parentWorkspaceId: null,
                    name: "Root Workspace",
                    status: "idle",
                    subtreeAttention: { attention: 0, actionRequired: 0 },
                  },
                ],
              },
            },
          });
        }
        if (url === "/views/inbox-view") {
          return json({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                unconsumed: [
                  {
                    entryKey: "gov:fpr_split_1:2",
                    kind: "Governance",
                    summary:
                      'formation proposal "API 子区" revision 2 awaiting',
                    watermark: 5,
                  },
                ],
              },
            },
          });
        }
        if (url === "/views/transcript") {
          return json({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                entries: [
                  {
                    entryId: "tr_prop_1",
                    kind: "HumanConversationTurn",
                    createdAt: "2026-12-11T10:05:00.000Z",
                    summary: "Proposed child workspace API 子区",
                    trace: {
                      toolCalls: [
                        {
                          toolName: "propose_child_workspace",
                          status: "completed",
                          proposalDetails: {
                            proposalId: "fpr_split_1",
                            workspaceName: "API 子区",
                            purpose: "负责 REST API 与校验层",
                            includes: ["src/api/**"],
                            excludes: ["src/ui/**"],
                            initialPrompt: "实现 /api/v1 路由",
                            rationale: "隔离后端与前端并行改动",
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          });
        }
        return json({
          ok: true,
          status: 200,
          body: { watermark: 1, value: { rows: [] } },
        });
      }),
    );

    const { element } = wrap(
      <QueuePage route={{ name: "queue", projectId: "prj_wave4" }} />,
    );
    render(element);

    expect(await screen.findByText("负责 REST API 与校验层")).toBeTruthy();
    expect(screen.getByText("src/api/**")).toBeTruthy();
    expect(screen.getByText("src/ui/**")).toBeTruthy();
    expect(screen.getByText("实现 /api/v1 路由")).toBeTruthy();
    expect(screen.getByText("隔离后端与前端并行改动")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("决策"), {
      target: { value: "Modify" },
    });
    const purposeInput = await screen.findByLabelText("目标与职责");
    fireEvent.change(purposeInput, {
      target: { value: "负责 REST API、鉴权与校验层" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交决策" }));

    await waitFor(() => expect(commandSubmissions).toHaveLength(1));
    expect(commandSubmissions[0]).toMatchObject({
      commandType: "RecordDecision",
      payload: {
        proposalId: "fpr_split_1",
        expectedProposalRevision: 2,
        outcome: {
          _tag: "Modify",
          proposal: {
            name: "API 子区",
            responsibilityDraft: {
              purpose: "负责 REST API、鉴权与校验层",
              includes: ["src/api/**"],
              excludes: ["src/ui/**"],
            },
            initialPrompt: "实现 /api/v1 路由",
            rationale: "隔离后端与前端并行改动",
          },
        },
      },
    });
  });
});

describe("Wave 4 — Step 13 Legacy Route Convergence & Bare /settings", () => {
  it("converges StudioCommandPalette search hit navigation into unified Studio URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          ok: true,
          body: {
            query: "triage",
            hits: [
              {
                kind: "work",
                id: "wrk_1",
                projectId: "prj_wave4",
                workspaceId: "ws_child_2",
                title: "Triage work item",
                snippet: "Converge route",
                updatedAt: "2026-12-11T10:00:00Z",
              },
            ],
          },
        }),
      ),
    );

    const { element } = wrap(
      <StudioCommandPalette
        open
        onOpenChange={vi.fn()}
        route={{ name: "queue", projectId: "prj_wave4" }}
        token="tok_wave4"
        workspaces={[]}
        onOpenProjects={vi.fn()}
        onOpenSettingsModal={vi.fn()}
      />,
    );
    render(element);

    const input = await screen.findByPlaceholderText(/搜索|Search|命令/u);
    fireEvent.change(input, { target: { value: "triage" } });
    fireEvent.click(await screen.findByText("Triage work item"));

    expect(window.location.pathname).toBe("/p/prj_wave4");
    expect(window.location.search).toBe(
      "?stream=ws_child_2&inspect=ws_child_2&inspector=1",
    );
  });

  it("redirects bare /settings to the active project settings instead of showing 404", async () => {
    window.history.replaceState(null, "", "/settings");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/projects") {
          return json({
            ok: true,
            body: {
              projects: [
                {
                  projectId: "prj_first",
                  name: "First Project",
                  lifecycle: "Open",
                  revision: 1,
                },
              ],
            },
          });
        }
        return json({ ok: true, body: { backups: [], deployments: [] } });
      }),
    );

    const noProjectSession: SessionContextValue = {
      ...sessionValue,
      projectId: null,
    };
    const { element } = wrap(
      <AppProviders>
        <AppRouter />
      </AppProviders>,
      noProjectSession,
    );
    render(element);

    await waitFor(() =>
      expect(window.location.pathname).toBe("/p/prj_first/settings"),
    );
    expect(screen.queryByText(/页面不存在或已移除/)).toBeNull();
  });
});

describe("Wave 4 — Steps 14 & 15 Q2-A Settings, Copy & Model Cards", () => {
  it("renders short 通用 nav/heading on SettingsPage and fires ZERO auto blobs/scan on mount", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/maintenance/backups") {
        return json({ ok: true, body: { backups: [] } });
      }
      return json({ ok: true, body: { projects: [], deployments: [] } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { element } = wrap(
      <SettingsPage route={{ name: "settings", projectId: "prj_wave4" }} />,
    );
    render(element);

    const nav = screen.getByRole("navigation", { name: "设置" });
    const firstLink = within(nav).getAllByRole("link")[0];
    expect(firstLink?.textContent).toBe("通用");
    expect(firstLink?.getAttribute("aria-current")).toBe("location");
    expect(
      screen.getByRole("heading", { level: 2, name: "通用" }),
    ).toBeTruthy();

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes("/api/v1/maintenance/backups"),
        ),
      ).toBe(true),
    );
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).includes("/maintenance/blobs/scan"),
      ),
    ).toBe(false);
  });

  it("includes workbench layout controls in StudioSettingsModal General tab and inline Plan/Ask/Bypass switch in RememberedRulesPanel", async () => {
    const modePutCalls: Array<{
      readonly url: string;
      readonly body: unknown;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/permission-mode") && init?.method === "PUT") {
          modePutCalls.push({
            url,
            body: JSON.parse(String(init.body)),
          });
          return json({
            ok: true,
            status: 200,
            body: { resolution: "Committed" },
          });
        }
        if (url.endsWith("/permission-mode")) {
          return json({
            ok: true,
            status: 200,
            body: {
              workspaceId: "ws_1",
              permissionMode: "Ask",
              effectiveMode: "Ask",
            },
          });
        }
        if (url === "/views/responsibility-tree") {
          return json({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                nodes: [
                  {
                    workspaceId: "ws_1",
                    parentWorkspaceId: null,
                    name: "主工作区",
                    status: "idle",
                    subtreeAttention: { attention: 0, actionRequired: 0 },
                  },
                ],
              },
            },
          });
        }
        if (url === "/views/workspace-detail") {
          return json({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                workspaceId: "ws_1",
                workspaceSandboxAuthorization: {
                  expectedAuthorizationRevision: 2,
                  current: {
                    state: "Granted",
                    profile: "WorkspaceWrite",
                    networkPolicy: { mode: "Enabled" },
                    providerId: "linux-bwrap",
                    origin: { kind: "SystemInitialization" },
                    expiresAt: null,
                  },
                },
              },
            },
          });
        }
        return json({ ok: true, body: { projects: [], deployments: [] } });
      }),
    );

    const { element } = wrap(
      <StudioSettingsModal
        open
        onOpenChange={vi.fn()}
        projectId="prj_wave4"
        initialSection="preferences"
      />,
    );
    render(element);

    fireEvent.click(screen.getByText("工作区优先"));
    expect(
      JSON.parse(localStorage.getItem("arbor.workbench-layout.v1") ?? "null"),
    ).toMatchObject({ order: "tree-first" });
    expect(screen.getByLabelText("工作区面板宽度")).toBeTruthy();

    cleanup();

    const rulesWrap = wrap(
      <RememberedRulesPanel
        actor="user:local"
        projectId="prj_wave4"
        token="tok_wave4"
      />,
    );
    render(rulesWrap.element);

    expect(await screen.findByText("允许公网访问（隔离内网）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "自动执行" }));
    await waitFor(() => expect(modePutCalls).toHaveLength(1));
    expect(modePutCalls[0]).toEqual({
      url: "/api/v1/workspaces/ws_1/permission-mode",
      body: { permissionMode: "Bypass" },
    });
  });

  it("matches Q2-A Ask/network copy in zh-CN & en and omits outdated Experimental badge on standard OpenAI/Anthropic model cards", async () => {
    expect(
      zhCNMessages.governance.permissionsSelfHeal.permissionMode.askShortDesc,
    ).toBe("只读检查自动放行，写文件、执行变更命令及创建/合并工作区需你确认");
    expect(
      enMessages.governance.permissionsSelfHeal.permissionMode.askShortDesc,
    ).toBe(
      "Read-only checks run automatically; file writes, mutating commands, and workspace creation/merges ask for confirmation",
    );
    expect(
      zhCNMessages.governance.permissionsSelfHeal.rememberedRules
        .networkEnabled,
    ).toBe("允许公网访问（隔离内网）");
    expect(
      enMessages.governance.permissionsSelfHeal.rememberedRules.networkEnabled,
    ).toBe("Public internet allowed (private/LAN isolated)");

    localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/settings/models") {
          return json({
            ok: true,
            body: {
              defaultDeploymentId: "dep_gpt54",
              deployments: [
                {
                  deploymentId: "dep_gpt54",
                  label: "OpenAI Relay",
                  protocolFamily: "openai-responses",
                  endpoint: "https://relay.example.com/v1",
                  wireModelName: "gpt-5.4",
                  isDefault: true,
                  qualificationBadge: "Experimental",
                  secretConfigured: true,
                },
                {
                  deploymentId: "dep_claude46",
                  label: "Anthropic Direct",
                  protocolFamily: "anthropic-messages",
                  endpoint: "https://api.anthropic.com/v1",
                  wireModelName: "claude-sonnet-4-6",
                  isDefault: false,
                  qualificationBadge: "Experimental",
                  secretConfigured: true,
                },
                {
                  deploymentId: "dep_deepseek_v4",
                  label: "DeepSeek Responses",
                  protocolFamily: "openai-responses",
                  endpoint: "https://api.deepseek.com/responses",
                  wireModelName: "deepseek-v4-flash",
                  isDefault: false,
                  qualificationBadge: "Experimental",
                  secretConfigured: true,
                },
              ],
            },
          });
        }
        if (url === "/api/v1/settings/search") {
          return json({ ok: true, body: null });
        }
        return json({ ok: true, body: { gitCredentials: [] } });
      }),
    );

    const { element } = wrap(
      <ModelServicesPanel projectId="prj_wave4" token="tok_wave4" />,
    );
    render(element);

    expect(await screen.findByText("gpt-5.4")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-6")).toBeTruthy();
    expect(screen.getByText("deepseek-v4-flash")).toBeTruthy();
    expect(screen.queryByText("实验性")).toBeNull();
  });
});
