import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceSandboxAuthorizationForm } from "../src/commands/forms/WorkspaceSandboxAuthorizationForm.js";
import { PermissionModeSwitch } from "../src/components/PermissionModeSwitch.js";
import {
  extractTransparentApprovalDetails,
  InlineApprovalCard,
  maskKnownSecrets,
} from "../src/conversation/InlineApprovalCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { RememberedRulesPanel } from "../src/pages/settings/RememberedRulesPanel.js";
import { SettingsPage } from "../src/pages/settings/SettingsPage.js";
import { RootWorkbenchPage } from "../src/pages/workbench/RootWorkbenchPage.js";
import { WorkspacePage } from "../src/pages/workspace/WorkspacePage.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import {
  currentWorkTypical,
  detailTypical,
  transcriptTypical,
  treeTypical,
} from "./fixtures/views.js";
import { treeWsFixture } from "./fixtures/workspace.js";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly computeItemKey: (index: number, item: unknown) => string;
    readonly itemContent: (index: number, item: unknown) => React.ReactNode;
  }) => (
    <div data-testid="virtuoso-flat">
      {props.data.map((item, index) => (
        <div key={props.computeItemKey(index, item)}>
          {props.itemContent(index, item)}
        </div>
      ))}
    </div>
  ),
}));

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

const grantedAuthDetail = (
  profile: "ReadOnly" | "WorkspaceWrite" = "WorkspaceWrite",
  extra: Record<string, unknown> = {},
): WorkspaceDetailRes =>
  ({
    ...detailTypical,
    ...extra,
    workspaceSandboxAuthorization: {
      expectedAuthorizationRevision: 3,
      resourceBoundaryRevision: 2,
      workspacePolicyRevision: 1,
      current: {
        version: 1,
        projectId: "prj_1",
        workspaceId: "ws_1",
        authorizationRevision: 3,
        commandId: "cmd_init",
        actorPrincipal: "user:local",
        recordedAt: "2026-11-29T06:00:00.000Z",
        state: "Granted",
        origin: { kind: "Human", principal: "user:local" },
        resourceBoundaryRevision: 2,
        workspacePolicyRevision: 1,
        profile,
        providerId: "linux-bwrap",
        networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
        expiresAt: null,
      },
    },
  }) as unknown as WorkspaceDetailRes;

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.lang = "zh";
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PR-4B PermissionModeSwitch (Plan / Ask / Bypass)", () => {
  it("renders accessible radiogroup, derives effective mode from server DTO, and navigates via keyboard", async () => {
    const commandCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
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
      }),
    );

    render(
      wrapProviders(
        <PermissionModeSwitch
          projectId="prj_1"
          workspaceId="ws_1"
          detail={grantedAuthDetail("WorkspaceWrite")}
        />,
      ),
    );

    const group = screen.getByRole("group", { name: /权限档位/ });
    const planBtn = within(group).getByRole("button", { name: /仅规划/ });
    const askBtn = within(group).getByRole("button", { name: /需确认/ });
    const bypassBtn = within(group).getByRole("button", { name: /自动执行/ });

    expect(askBtn.getAttribute("aria-pressed")).toBe("true");
    expect(planBtn.getAttribute("aria-pressed")).toBe("false");
    expect(bypassBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.keyDown(askBtn, { key: "ArrowLeft" });
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "SetWorkspacePermissionMode",
      payload: {
        workspaceId: "ws_1",
        permissionMode: "Plan",
      },
    });
    expect(screen.queryByText(/尚未完成沙箱授权初始化/)).toBeNull();
  });

  it("opens Radix confirmation Dialog with exact boundary notice before switching to Bypass, and supports zh-CN/en + dark theme", async () => {
    const commandCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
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
      }),
    );

    localStorage.setItem("arbor.theme.v1", "dark");
    const { unmount } = render(
      wrapProviders(
        <PermissionModeSwitch
          projectId="prj_1"
          workspaceId="ws_1"
          detail={grantedAuthDetail("WorkspaceWrite")}
        />,
      ),
    );

    expect(document.documentElement.dataset.theme).toBe("dark");
    fireEvent.click(screen.getByRole("button", { name: /自动执行/ }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "将在当前工作区 Linux 隔离沙箱内自动批准常规工具与命令；物理目录/网络边界、独立验证与最终人工验收依然生效",
      ),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(commandCalls).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /自动执行/ }));
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: /开启全自动/ }),
    );
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "SetWorkspacePermissionMode",
      payload: {
        workspaceId: "ws_1",
        permissionMode: "Bypass",
      },
    });
    unmount();

    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    render(
      wrapProviders(
        <PermissionModeSwitch
          projectId="prj_1"
          workspaceId="ws_1"
          detail={grantedAuthDetail("WorkspaceWrite", {
            permissionMode: "Bypass",
          })}
        />,
      ),
    );
    expect(
      screen
        .getByRole("button", { name: /^Auto$/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("locks tiers exceeding Child Workspace ceilingMode with clear explanation", () => {
    const commandCalls: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        if (String(url) === "/commands") commandCalls.push(init?.body);
        return new Response("{}", { status: 200 });
      }),
    );

    render(
      wrapProviders(
        <PermissionModeSwitch
          projectId="prj_1"
          workspaceId="ws_child"
          detail={grantedAuthDetail("ReadOnly")}
          ceilingMode="Plan"
        />,
      ),
    );

    const planBtn = screen.getByRole("button", { name: /仅规划/ });
    const askBtn = screen.getByRole("button", { name: /需确认/ });
    const bypassBtn = screen.getByRole("button", { name: /自动执行/ });

    expect(planBtn).toHaveProperty("disabled", false);
    expect(askBtn).toHaveProperty("disabled", true);
    expect(bypassBtn).toHaveProperty("disabled", true);
    expect(screen.getByText(/上级工作区权限上限/)).toBeTruthy();

    fireEvent.click(askBtn);
    fireEvent.click(bypassBtn);
    expect(commandCalls).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("mounts PermissionModeSwitch in WorkspacePage header and RootWorkbenchPage conversation header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const dto = url.includes("responsibility-tree")
          ? treeWsFixture
          : url.includes("workspace-detail")
            ? grantedAuthDetail("WorkspaceWrite")
            : url.includes("current-work")
              ? currentWorkTypical
              : url.includes("transcript")
                ? transcriptTypical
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
        <WorkspacePage
          route={{
            name: "workspace",
            projectId: "prj_1",
            workspaceId: "ws_1",
            tab: "overview",
          }}
        />,
      ),
    );
    expect(await screen.findByRole("group", { name: /权限档位/ })).toBeTruthy();
    unmount();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const dto = url.includes("responsibility-tree")
          ? treeTypical
          : url.includes("workspace-detail")
            ? grantedAuthDetail("WorkspaceWrite")
            : url.includes("transcript")
              ? transcriptTypical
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
    render(
      wrapProviders(
        <RootWorkbenchPage route={{ name: "workbench", projectId: "prj_1" }} />,
      ),
    );
    expect(await screen.findByRole("group", { name: /权限档位/ })).toBeTruthy();
  });
});

describe("PR-4B WorkspaceSandboxAuthorizationForm & RememberedRulesPanel", () => {
  it("trusts all server-verified OsEnforced candidates regardless of providerId while excluding unconfined candidates", async () => {
    const candidateId = `spc2_${"b".repeat(64)}`;
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const envelope = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        requests.push(envelope);
        return new Response(
          JSON.stringify({
            ok: true,
            body: { commandId: envelope.commandId, resolution: "Committed" },
          }),
          { status: 200 },
        );
      }),
    );

    render(
      wrapProviders(
        <WorkspaceSandboxAuthorizationForm
          actor="user:local"
          projectId="prj_1"
          workspaceId="ws_1"
          authorization={{
            expectedAuthorizationRevision: 2,
            resourceBoundaryRevision: 1,
            workspacePolicyRevision: 1,
            current: { state: "Revoked" } as never,
          }}
          candidateRead={
            {
              reason: "InitialDecision",
              commonPreconditions: {},
              candidates: [
                {
                  kind: "OsEnforced",
                  candidateId,
                  providerId: "linux-landlock-v2",
                  profile: "WorkspaceWrite",
                  networkMode: "Enabled",
                },
                {
                  kind: "TrustedLocalUnconfinedV1",
                  candidateId: `spc2_${"c".repeat(64)}`,
                },
              ],
            } as never
          }
          onSubmitted={vi.fn()}
        />,
      ),
    );

    const select = screen.getByLabelText("隔离环境") as HTMLSelectElement;
    expect(
      select.querySelector(`option[value="${candidateId}"]`),
    ).not.toBeNull();
    expect(select.options).toHaveLength(2);

    fireEvent.change(select, { target: { value: candidateId } });
    fireEvent.click(screen.getByRole("button", { name: "授权此工作区使用" }));

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      commandType: "AuthorizeWorkspaceSandbox",
      payload: {
        workspaceId: "ws_1",
        providerId: "linux-landlock-v2",
        profile: "WorkspaceWrite",
      },
    });
  });

  it("renders readable workspace authorizations & remembered grants with one-click revoke, and replaces limitation note in SettingsPage", async () => {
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
        if (url === "/projects") {
          return new Response(
            JSON.stringify({ ok: true, body: { projects: [] } }),
            { status: 200 },
          );
        }
        const dto = url.includes("responsibility-tree")
          ? treeWsFixture
          : grantedAuthDetail("WorkspaceWrite");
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
        <RememberedRulesPanel
          actor="user:local"
          projectId="prj_1"
          token="tok_test"
          grants={[
            {
              permissionGrantId: "pgr_018f6a2e-0000-7000-8000-000000000099",
              workspaceName: "渲染工作区",
              subjectKind: "WorkspaceAgent",
              subjectRef: "ws_1",
              capability: "shell:exec",
              target: "ws_1",
              expiresAt: null,
            },
          ]}
        />,
      ),
    );

    expect(await screen.findAllByText("渲染工作区")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: /撤销规则.*执行项目命令|撤销此条规则/,
      }),
    );
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "RevokePermission",
      payload: {
        permissionGrantId: "pgr_018f6a2e-0000-7000-8000-000000000099",
      },
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "撤销工作区授权：渲染工作区" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "确认撤销" }));
    await waitFor(() => expect(commandCalls).toHaveLength(2));
    expect(commandCalls[1]).toMatchObject({
      commandType: "RevokeWorkspaceSandboxAuthorization",
      payload: { workspaceId: "ws_1", expectedAuthorizationRevision: 3 },
    });
    unmount();

    render(
      wrapProviders(
        <SettingsPage route={{ name: "settings", projectId: "prj_1" }} />,
      ),
    );
    expect(screen.queryByText("已授予的权限暂时不能在这里撤销。")).toBeNull();
    expect(
      screen.getByText("为特定用户或工作区代理开放额外操作").closest("details"),
    ).not.toBeNull();
  });
});

describe("PR-4B InlineApprovalCard (Transparent 3-Button Stream Card)", () => {
  it("extracts command, cwd, and external targets while masking only known secrets", () => {
    const masked = maskKnownSecrets(
      "API_KEY=sk-proj-1234567890abcdef git push https://user:ghp_secret99999999@github.com/org/repo.git",
    );
    expect(masked).not.toContain("sk-proj-1234567890abcdef");
    expect(masked).not.toContain("ghp_secret99999999");
    expect(masked).toContain("git push");
    expect(masked).toContain("github.com/org/repo.git");

    const details = extractTransparentApprovalDetails({
      kind: "ExecutableApproval",
      approvalId: "eap_1",
      revision: 0,
      executionId: "exe_1",
      toolName: "shell",
      toolVersion: "1.0.0",
      validatedArgumentsPreview: JSON.stringify({
        command: "OPENAI_API_KEY=sk-live1234567890abcd pnpm publish --tag next",
        cwd: "/workspace/packages/web",
        destination: "https://registry.npmjs.org",
      }),
      targetResourceSpaceIds: ["network:https://registry.npmjs.org"],
      capabilities: ["shell:exec"],
      sideEffectSemantics: "NonIdempotent",
      expiresAt: "2099-01-01T00:00:00.000Z",
      actionDigest: "sha256:abc",
    });

    expect(details.command).toContain("pnpm publish --tag next");
    expect(details.command).not.toContain("sk-live1234567890abcd");
    expect(details.cwd).toBe("/workspace/packages/web");
    expect(details.targets).toContain("https://registry.npmjs.org");
  });

  it("supports Approve Once, Always Allow in Workspace, and Reject with Feedback in zh-CN and en", async () => {
    const approvalId = "eap:prj_1:exe_1:0:0:0:la_1:call_1:tinv_1";
    const executableEntry = {
      entryKey: `eap:${approvalId}:2`,
      kind: "Governance",
      summary: "Outbound publish command requires confirmation",
      watermark: 15,
      target: {
        kind: "ExecutableApproval",
        approvalId,
        revision: 2,
        executionId: "exe_1",
        toolName: "shell",
        toolVersion: "1.0.0",
        validatedArgumentsPreview: JSON.stringify({
          command: "git push origin feat/v1",
          cwd: "/workspace/arbor",
        }),
        targetResourceSpaceIds: ["https://github.com"],
        capabilities: ["shell:exec"],
        sideEffectSemantics: "NonIdempotent",
        expiresAt: "2099-01-02T00:00:00.000Z",
        actionDigest: "sha256:push1",
      },
    };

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
            status: 200,
            body: { value: { unconsumed: [executableEntry] }, watermark: 15 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const { unmount } = render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );

    expect(await screen.findByText("git push origin feat/v1")).toBeTruthy();
    expect(screen.getByText("/workspace/arbor")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "批准本次" }));
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId,
        expectedRevision: 2,
        decision: "Approve",
        reason: null,
      },
    });
    expect(
      (commandCalls[0]?.payload as Record<string, unknown> | undefined)
        ?.rememberForWorkspace,
    ).toBeUndefined();

    fireEvent.click(
      screen.getByRole("button", { name: "本工作区记住此类操作" }),
    );
    await waitFor(() => expect(commandCalls).toHaveLength(3));
    expect(commandCalls[1]).toMatchObject({
      commandType: "GrantPermission",
      payload: {
        subject: { _tag: "WorkspaceAgent", workspaceId: "ws_1" },
        capability: "shell:exec",
        target: "ws_1",
        expiresAt: null,
      },
    });
    expect(commandCalls[2]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId,
        expectedRevision: 2,
        decision: "Approve",
        rememberForWorkspace: true,
      },
    });

    unmount();
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Revise / Reject" }),
    );
    fireEvent.change(screen.getByLabelText(/Correction feedback/i), {
      target: { value: "Push to staging branch first" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Send Feedback & Reject/i }),
    );

    await waitFor(() => expect(commandCalls).toHaveLength(4));
    expect(commandCalls[3]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId,
        expectedRevision: 2,
        decision: "Reject",
        reason: "Push to staging branch first",
      },
    });
    expect(
      (commandCalls[3]?.payload as Record<string, unknown> | undefined)
        ?.rememberForWorkspace,
    ).toBeUndefined();
  });

  it("hides Always Allow on control approvals and does not permanently lock other actions on transient command error", async () => {
    const commandCalls: Array<Record<string, unknown>> = [];
    let failNextCommand = true;
    const controlEntry = {
      entryKey: "cap:cap_018f6a2e-0000-7000-8000-000000000099:1",
      kind: "Governance",
      summary: "assign_work awaits human approval",
      watermark: 16,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          if (failNextCommand) {
            failNextCommand = false;
            return new Response(
              JSON.stringify({
                ok: false,
                status: 503,
                problem: {
                  code: "transport/unavailable",
                  category: "unavailable",
                  message: "temporary failure",
                  correlationId: null,
                  retryDisposition: "retryable",
                  safeDetails: {},
                },
              }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          }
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
            status: 200,
            body: { value: { unconsumed: [controlEntry] }, watermark: 16 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );

    const approveOnce = await screen.findByRole("button", { name: "批准本次" });
    expect(
      screen.queryByRole("button", { name: "本工作区记住此类操作" }),
    ).toBeNull();

    fireEvent.click(approveOnce);
    await waitFor(() => expect(screen.getByText(/服务不可用/)).toBeTruthy());
    expect((approveOnce as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(approveOnce);
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "ResolveControlApproval",
      payload: {
        approvalId: "cap_018f6a2e-0000-7000-8000-000000000099",
        expectedRevision: 1,
        decision: "Approve",
      },
    });
  });
});
