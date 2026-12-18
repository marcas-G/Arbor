import type {
  AttentionRow,
  CurrentWorkSummary,
  WorkDetailRes,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeConfigurationRequired } from "../src/api/modelConfigurationEvents.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { AttentionPage } from "../src/pages/attention/AttentionPage.js";
import { WorkPage } from "../src/pages/work/WorkPage.js";
import {
  deriveWorkSelfHealingScenario,
  SelfHealingBlockCard,
} from "../src/problems/SelfHealingBlockCard.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { WorkProgressView } from "../src/views/WorkProgressView.js";
import {
  workDetailBlocked,
  workDetailTerminalProviderFailure,
} from "./fixtures/views.js";
import {
  detailCurrentWork,
  verificationFull,
  WORK_CURRENT,
  WS,
} from "./fixtures/work.js";
import { treeWsFixture } from "./fixtures/workspace.js";

const sessionValue: SessionContextValue = {
  token: "tok_test",
  actor: "user:local",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

const wrapProviders = (node: React.ReactNode, client = makeClient()) => (
  <ThemeProvider>
    <I18nProvider>
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue}>
          {node}
        </SessionContext.Provider>
      </QueryClientProvider>
    </I18nProvider>
  </ThemeProvider>
);

beforeEach(() => {
  window.history.replaceState(null, "", "/p/prj_1");
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.lang = "zh";
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PR-4B WorkProgressView server-authoritative stage & non-contradiction", () => {
  it("checks terminalProviderFailure and blockedEpisode BEFORE waitingRunnable so it never contradicts '不会自动重试'", () => {
    const providerFailedWork: WorkDetailRes = {
      ...workDetailTerminalProviderFailure,
      lifecycle: "Open",
    };
    const matchingCurrent: CurrentWorkSummary = {
      workId: providerFailedWork.workId,
      objective: providerFailedWork.objective,
      status: "Open",
      revision: providerFailedWork.revision,
    };

    const { rerender } = render(
      <I18nProvider>
        <WorkProgressView
          work={providerFailedWork}
          current={matchingCurrent}
          verification={undefined}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("流程：模型服务阻断")).toBeTruthy();
    expect(screen.getByText(/不会自动重试/)).toBeTruthy();
    expect(screen.queryByText("流程：等待执行")).toBeNull();
    expect(screen.queryByText(/等待调度唤醒/)).toBeNull();

    const blockedWork: WorkDetailRes = {
      ...workDetailBlocked,
      lifecycle: "Open",
    };
    const blockedCurrent: CurrentWorkSummary = {
      workId: blockedWork.workId,
      objective: blockedWork.objective,
      status: "Open",
      revision: blockedWork.revision,
    };

    rerender(
      <I18nProvider>
        <WorkProgressView
          work={blockedWork}
          current={blockedCurrent}
          verification={undefined}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("流程：执行受阻")).toBeTruthy();
    expect(screen.getByText(/不会自动重试/)).toBeTruthy();
    expect(screen.queryByText("流程：等待执行")).toBeNull();
    expect(screen.queryByText(/等待调度唤醒/)).toBeNull();
  });

  it("honors server-projected canonical stage when present on WorkDetailRes and safely degrades unknown future stages", () => {
    const workWithServerStage = {
      ...workDetailBlocked,
      blockedEpisode: undefined,
      stage: "BlockedOutcomeUnknown",
    } as unknown as WorkDetailRes;

    const { unmount } = render(
      <I18nProvider>
        <WorkProgressView
          work={workWithServerStage}
          current={undefined}
          verification={undefined}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("流程：外部结果待对账")).toBeTruthy();
    unmount();

    const workWithUnknownStage = {
      ...workDetailBlocked,
      blockedEpisode: undefined,
      stage: "QuantumSuspendedStage",
    } as unknown as WorkDetailRes;

    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    render(
      <I18nProvider>
        <WorkProgressView
          work={workWithUnknownStage}
          current={undefined}
          verification={undefined}
        />
      </I18nProvider>,
    );
    const unknownBadge = screen.getByText("Unknown Status");
    expect(unknownBadge.className).toContain("arbor-badge-muted");
    expect(screen.getByTitle("QuantumSuspendedStage")).toBeTruthy();
  });
});

describe("PR-4B SelfHealingBlockCard (4 Self-Healing Scenarios)", () => {
  it("(a) KP-016 Linux sandbox missing: renders checklist, copies arbor sandbox setup, and triggers re-probe only on click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        fetchedUrls.push(url);
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              processExecutionMode: "NativeOsSupportedOnly",
              sandboxStatus: "Available",
              checkedAt: "2026-12-01T00:00:00.000Z",
              blockingReasons: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{ kind: "sandbox-missing" }}
          projectId="prj_1"
          workspaceId="ws_1"
        />,
      ),
    );

    expect(fetchedUrls).toHaveLength(0);
    expect(screen.getByText(/bubblewrap/)).toBeTruthy();
    expect(screen.getByText("arbor sandbox setup")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /复制安装命令/ }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("arbor sandbox setup"),
    );

    fireEvent.click(screen.getByRole("button", { name: /重新检测沙箱环境/ }));
    await waitFor(() =>
      expect(fetchedUrls).toContain("/api/v1/environment/recheck"),
    );
    expect(await screen.findByText(/已检测到可用沙箱环境/)).toBeTruthy();
  });

  it("(b) OutcomeUnknown: renders 3-choice reconciliation card and submits canonical or fallback resolution", async () => {
    const calls: Array<{
      readonly url: string;
      readonly body: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ url: String(url), body });
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body:
              String(url) === "/commands"
                ? { commandId: body.commandId, resolution: "Committed" }
                : { resolved: true },
          }),
          { status: 200 },
        );
      }),
    );

    const { unmount } = render(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{
            kind: "outcome-unknown",
            executionId: "exe_unknown_1",
            actionId: "tinv_1",
            actionSummary: "git push origin release/v1",
            canUseCanonicalCommand: true,
          }}
          projectId="prj_1"
          workspaceId="ws_1"
          workBinding={{
            workId: "wrk_reconcile_1",
            objective: "发布候选分支",
            expectedWorkRevision: 6,
          }}
        />,
      ),
    );

    expect(screen.getByRole("radio", { name: /确认外部已完成/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /放弃该未决动作/ })).toBeTruthy();
    expect(
      screen.getByRole("radio", { name: /确认外部未生效.*重新执行/ }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /确认外部已完成/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交对账决定/ }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/commands");
    expect(calls[0]?.body).toMatchObject({
      commandType: "ResolveOutcomeUnknownAction",
      payload: {
        workId: "wrk_reconcile_1",
        executionId: "exe_unknown_1",
        actionId: "tinv_1",
        disposition: "MarkCompleted",
      },
    });
    unmount();

    // Without actionId / Open Work binding, routes to audited fallback endpoint (never no-op SteerWork)
    render(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{
            kind: "outcome-unknown",
            executionId: "exe_unknown_2",
            actionSummary: "git push origin release/v2",
          }}
          projectId="prj_1"
          workspaceId="ws_1"
        />,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /提交对账决定/ }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]?.url).toBe(
      "/api/v1/projects/prj_1/outcome-unknown/resolve-fallback",
    );
    expect(calls[1]?.body).toMatchObject({
      executionId: "exe_unknown_2",
      disposition: "MarkCompleted",
    });
  });

  it("(c) Provider blocked: requests in-place model setup dialog and opens SteerWork resume Sheet drawer", async () => {
    localStorage.setItem("arbor.theme.v1", "dark");
    const setupRequests: string[] = [];
    const unsubscribe = subscribeConfigurationRequired((reason) => {
      setupRequests.push(reason);
    });
    render(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{
            kind: "provider-blocked",
            failureCode: "AuthenticationFailed",
            occurredAt: "2026-11-29T07:00:00.000Z",
          }}
          projectId="prj_1"
          workspaceId="ws_1"
          workBinding={{
            workId: "wrk_prov_1",
            objective: "重构前端视图",
            expectedWorkRevision: 4,
          }}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /前往模型与服务设置/ }));
    expect(setupRequests).toEqual(["manual"]);
    unsubscribe();

    fireEvent.click(screen.getByRole("button", { name: /纠偏并恢复推进/ }));
    const sheet = await screen.findByRole("dialog", {
      name: /纠偏并恢复推进/,
    });
    expect(within(sheet).getByLabelText("调整说明")).toBeTruthy();
  });

  it("(d) Read-Only Sealed: supports replacement task CTA for sealed Work and folder selection CTA for legacy unbound Project in en", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const commandCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const envelope = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          commandCalls.push(envelope);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: envelope.commandId, resolution: "Committed" },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            body: { profiles: [], conversationOnlySupported: true },
          }),
          { status: 200 },
        );
      }),
    );

    const { rerender } = render(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{
            kind: "sealed-readonly",
            targetType: "work",
            objective: "Migrate legacy schema safely",
          }}
          projectId="prj_1"
          workspaceId="ws_root"
          rootWorkspaceId="ws_root"
        />,
      ),
    );

    expect(screen.getByText(/Read-Only Sealed/i)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /Start Replacement Task/i }),
    );
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(
      within(sheet).getByRole("button", { name: /Send Replacement Task/i }),
    );
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "SubmitHumanMessage",
      payload: {
        targetWorkspaceId: "ws_root",
      },
    });

    rerender(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{
            kind: "sealed-readonly",
            targetType: "project",
          }}
          projectId="prj_legacy"
          workspaceId="ws_root"
        />,
      ),
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: /Select Local Folder for New Project/i,
      }),
    );
    const folderSheet = await screen.findByRole("dialog", {
      name: /Select Local Folder for New Project/i,
    });
    expect(within(folderSheet).getByLabelText(/Project Name/i)).toBeTruthy();
  });

  it("mounts SelfHealingBlockCard contextually in WorkPage and AttentionPage", async () => {
    const providerBlockedWork: WorkDetailRes = {
      ...workDetailTerminalProviderFailure,
      projectId: "prj_1" as never,
      workspaceId: WS as never,
      workId: WORK_CURRENT as never,
      lifecycle: "Open",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const dto = url.includes("work-detail")
          ? providerBlockedWork
          : url.includes("workspace-detail")
            ? detailCurrentWork
            : url.includes("verification")
              ? verificationFull
              : { unconsumed: [] };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: dto, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const { unmount } = render(
      wrapProviders(
        <WorkPage
          route={{
            name: "work",
            projectId: "prj_1",
            workspaceId: WS,
            workId: WORK_CURRENT,
          }}
        />,
      ),
    );

    expect(
      await screen.findByRole("button", { name: /前往模型与服务设置/ }),
    ).toBeTruthy();
    unmount();

    const sandboxRow: AttentionRow = {
      source: "SandboxProviderUnavailable",
      severity: "ActionRequired",
      targetWorkspaceId: "ws_1" as never,
      dedupKey: "att_sbx_1",
      summaryRef: "Sandbox missing on host",
      occurredAt: "2026-11-29T07:30:00.000Z",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const dto = url.includes("responsibility-tree")
          ? treeWsFixture
          : { rows: [sandboxRow] };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: dto, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrapProviders(
        <AttentionPage route={{ name: "attention", projectId: "prj_1" }} />,
      ),
    );
    expect(await screen.findByText("arbor sandbox setup")).toBeTruthy();
  });

  it("detects work.sealedReadOnly and routes ResolveOutcomeUnknownAction with lock and retry feedback", async () => {
    const sealedScenario = deriveWorkSelfHealingScenario({
      workId: "wrk_s1",
      objective: "Sealed",
      revision: 1,
      sealedReadOnly: true,
    } as never);
    expect(sealedScenario).toMatchObject({
      kind: "sealed-readonly",
      targetType: "work",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              status: 503,
              problem: {
                code: "transport/unavailable",
                category: "unavailable",
                message: "temporary",
                correlationId: null,
                retryDisposition: "retryable",
                safeDetails: {},
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    render(
      wrapProviders(
        <SelfHealingBlockCard
          scenario={{
            kind: "outcome-unknown",
            executionId: "exe_u2",
            actionId: "act_u2",
            actionSummary: "git push origin main",
          }}
          projectId="prj_1"
          workspaceId="ws_1"
          workBinding={{
            workId: "wrk_u2",
            objective: "Release",
            expectedWorkRevision: 3,
          }}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /提交对账决定/ }));
    expect(await screen.findByText(/服务不可用/)).toBeTruthy();
  });
});
