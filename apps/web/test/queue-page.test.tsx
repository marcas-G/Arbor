/** W-08 — Governance Queue page tests (gov: entryKey structural binding). */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { QueuePage } from "../src/pages/queue/QueuePage.js";
import { SessionContext } from "../src/session/SessionContext.js";
import {
  inboxDto,
  installQueueViews as install,
  installProjectQueue,
  okBody,
  queueSessionValue as sessionValue,
  treeDto,
} from "./fixtures/queue.js";

afterEach(() => {
  localStorage.clear();
  document.documentElement.lang = "zh";
  vi.unstubAllGlobals();
});

const makeExecutableEntry = (opts: {
  readonly approvalId: string;
  readonly executionId: string;
  readonly actionDigest: string;
  readonly validatedArgumentsPreview: string;
  readonly targetResourceSpaceIds?: ReadonlyArray<string>;
  readonly capabilities?: ReadonlyArray<string>;
  readonly revision?: number;
  readonly summary?: string;
  readonly watermark?: number;
  readonly expiresAt?: string;
}) => ({
  entryKey: `eap:${opts.approvalId}:${String(opts.revision ?? 0)}`,
  kind: "Governance",
  summary: opts.summary ?? "shell action awaits human approval",
  watermark: opts.watermark ?? 11,
  target: {
    kind: "ExecutableApproval",
    approvalId: opts.approvalId,
    revision: opts.revision ?? 0,
    executionId: opts.executionId,
    toolName: "shell",
    toolVersion: "1.0.0",
    validatedArgumentsPreview: opts.validatedArgumentsPreview,
    targetResourceSpaceIds: opts.targetResourceSpaceIds ?? ["filesystem"],
    capabilities: opts.capabilities ?? ["shell:exec"],
    sideEffectSemantics: "NonIdempotent",
    expiresAt: opts.expiresAt ?? "2099-01-02T03:04:05.000Z",
    actionDigest: opts.actionDigest,
  },
});

const renderQueue = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue as never}>
          <QueuePage route={{ name: "queue", projectId: "prj_1" } as never} />
        </SessionContext.Provider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return {
    client,
    rerenderProject: (projectId: string) =>
      view.rerender(
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue as never}>
              <QueuePage route={{ name: "queue", projectId } as never} />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>,
      ),
  };
};

describe("W-08 Governance Queue（待处理）", () => {
  it("binds DecisionCards from the gov: structured key (W-00 proof ③)", async () => {
    install({
      "responsibility-tree": () => treeDto,
      "inbox-view": () =>
        inboxDto([
          {
            entryKey: "gov:fpr_018f6a2e-0000-7000-8000-00000000000f:3",
            kind: "Governance",
            summary:
              'formation proposal "拆分" revision 3 awaiting human decision',
            watermark: 9,
          },
        ]),
    });
    renderQueue();
    await waitFor(() => expect(screen.getByText("待决策")).toBeTruthy(), {
      timeout: 5000,
    });
    expect(
      within(screen.getByLabelText("可处理事项列表")).getByText("root"),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText("待处理详情")).getByText("root"),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText("可处理事项列表")).getByText(
        "创建工作区“拆分”需要你的决定",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "批准创建" })).toBeTruthy();
  });

  it("omits inbox entries without an exact structured action target", async () => {
    install({
      "responsibility-tree": () => treeDto,
      "inbox-view": () =>
        inboxDto([
          {
            entryKey: "weird-key",
            kind: "Governance",
            summary: "格式未知的治理条目",
            watermark: 4,
          },
          {
            entryKey: "msg:ses_1",
            kind: "Message",
            summary: "普通消息",
            watermark: 3,
          },
        ]),
    });
    renderQueue();
    await waitFor(() =>
      expect(screen.getByText("没有等你处理的事项")).toBeTruthy(),
    );
    expect(screen.queryByText("格式未知的治理条目")).toBeNull();
    expect(screen.queryByText("普通消息")).toBeNull();
  });

  it("submits the selected proposal after switching between decisions", async () => {
    const recorded = installProjectQueue(
      treeDto.nodes,
      () => [
        {
          entryKey: "gov:fpr_first:1",
          kind: "Governance",
          summary: "第一个提案",
          watermark: 2,
        },
        {
          entryKey: "gov:fpr_second:3",
          kind: "Governance",
          summary: "第二个提案",
          watermark: 1,
        },
      ],
      () => ({}),
    );
    renderQueue();
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /第二个提案/ },
        { timeout: 5000 },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "批准创建" }));
    await waitFor(() => expect(recorded.urls).toContain("/commands"));
    const command = recorded.bodies[recorded.urls.indexOf("/commands")] as {
      payload: unknown;
    };
    expect(command.payload).toMatchObject({
      proposalId: "fpr_second",
      expectedProposalRevision: 3,
    });
  });

  it("decision submit posts the frozen RecordDecision payload via /commands", async () => {
    const recorded = install({
      "responsibility-tree": () => treeDto,
      "inbox-view": () =>
        inboxDto([
          {
            entryKey: "gov:fpr_018f6a2e-0000-7000-8000-00000000000f:2",
            kind: "Governance",
            summary: "proposal",
            watermark: 9,
          },
        ]),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: { readonly body?: unknown }) => {
        const url = String(input);
        (recorded.urls as string[]).push(url);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        (recorded.bodies as unknown[]).push(body);
        if (url === "/commands") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: "cmd_q1", resolution: "Committed" },
            }),
            { status: 200 },
          );
        }
        const view = url.split("/views/")[1] ?? "";
        const dto =
          view === "responsibility-tree"
            ? treeDto
            : view === "inbox-view"
              ? inboxDto([
                  {
                    entryKey: "gov:fpr_018f6a2e-0000-7000-8000-00000000000f:2",
                    kind: "Governance",
                    summary: "proposal",
                    watermark: 9,
                  },
                ])
              : null;
        return new Response(okBody(dto), { status: 200 });
      }),
    );
    renderQueue();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "批准创建" })).toBeTruthy(),
    );
    expect(screen.getByText("处理待决事项")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准创建" }));
    await waitFor(() =>
      expect(recorded.urls.some((url) => url === "/commands")).toBe(true),
    );
    const commandBody = recorded.bodies[
      recorded.urls.indexOf("/commands")
    ] as Record<string, unknown>;
    expect(commandBody.commandType).toBe("RecordDecision");
    const payload = commandBody.payload as Record<string, unknown>;
    expect(payload.proposalId).toBe("fpr_018f6a2e-0000-7000-8000-00000000000f");
    expect(payload.expectedProposalRevision).toBe(2);
    expect(payload.outcome).toEqual({ _tag: "Approve" });
    expect(screen.getByText("已完成处理")).toBeTruthy();
  });

  it("submits an exact control approval decision", async () => {
    const recorded = installProjectQueue(
      [treeDto.nodes[0] as Record<string, unknown>],
      () => [
        {
          entryKey: "cap:cap_deadbeef:0",
          kind: "Governance",
          summary: JSON.stringify({
            action: "AssignWork",
            targetWorkspaceId: "ws_root",
            objective: "准备报告",
            why: "支持决策",
            constraints: ["使用公开数据"],
            completionExpectation: "提交报告",
            verificationMission: {
              goal: "核实报告",
              criteria: [
                {
                  criterionId: "c1",
                  requirement: "来源可追溯",
                  required: true,
                },
              ],
              riskRequirements: ["保护隐私"],
            },
          }),
          watermark: 10,
        },
      ],
      () => ({}),
    );
    renderQueue();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "批准并继续" })).toBeTruthy(),
    );
    expect(
      within(screen.getByLabelText("待处理详情")).getByText("工作目标"),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText("待处理详情")).getByText("支持决策"),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText("待处理详情")).getByText("提交报告"),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText("待处理详情")).getByText("工作交给：root"),
    ).toBeTruthy();
    expect(screen.getByText("来源可追溯（必须）")).toBeTruthy();
    expect(screen.getByText("保护隐私")).toBeTruthy();
    expect(
      within(screen.getByLabelText("可处理事项列表")).getByText(
        "安排工作：准备报告",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准并继续" }));
    await waitFor(() =>
      expect(recorded.urls.some((url) => url === "/commands")).toBe(true),
    );
    const body = recorded.bodies[recorded.urls.indexOf("/commands")] as Record<
      string,
      unknown
    >;
    expect(body.commandType).toBe("ResolveControlApproval");
    expect(body.payload).toEqual({
      approvalId: "cap_deadbeef",
      expectedRevision: 0,
      decision: "Approve",
      reason: null,
    });
  });

  it("submits the exact Executable approval while keeping cap: on the Control route", async () => {
    const approvalId = "eap:prj_1:exe_1:4:0:0:la_1:call_1:tinv_1";
    const executableEntry = makeExecutableEntry({
      approvalId,
      executionId: "exe_1",
      validatedArgumentsPreview: '{"command":"echo P38-UI-MARKER"}',
      targetResourceSpaceIds: ["space_workspace"],
      actionDigest: "sha256:action-1",
    });
    const recorded = installProjectQueue(
      [treeDto.nodes[0] as Record<string, unknown>],
      () => [
        {
          entryKey: "cap:cap_deadbeef:0",
          kind: "Governance",
          summary: "Control route remains separate",
          watermark: 10,
        },
        executableEntry,
      ],
      () => ({}),
    );
    renderQueue();
    const executableButton = await screen.findByRole(
      "button",
      {
        name: /shell · 修订版本 0/,
      },
      { timeout: 5000 },
    );
    fireEvent.click(executableButton);
    expect(screen.getByLabelText("已验证参数预览").textContent).toContain(
      "P38-UI-MARKER",
    );
    expect(screen.getByText("非幂等操作")).toBeTruthy();
    expect(screen.getByText("非幂等操作")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准并继续" }));
    await waitFor(() =>
      expect(recorded.urls.some((url) => url === "/commands")).toBe(true),
    );
    const body = recorded.bodies[recorded.urls.indexOf("/commands")] as Record<
      string,
      unknown
    >;
    expect(body.commandType).toBe("ResolveExecutableApproval");
    expect(body.payload).toEqual({
      approvalId,
      expectedRevision: 0,
      decision: "Approve",
      reason: null,
    });
  });

  it("keeps approval separate from fulfillment and links to the exact workspace", async () => {
    const approvalId =
      "eap:prj_1:exe_approved:0:0:0:la_approved:call_approved:tinv_approved";
    const executionId = "exe_approved";
    const executableEntry = makeExecutableEntry({
      approvalId,
      executionId,
      validatedArgumentsPreview: '{"command":"move proof.txt"}',
      actionDigest: "sha256:approved-action",
    });
    let approved = false;
    const recorded = installProjectQueue(
      [treeDto.nodes[0] as Record<string, unknown>],
      () => (approved ? [] : [executableEntry]),
      () => ({}),
      (body) => {
        expect(body.commandType).toBe("ResolveExecutableApproval");
        approved = true;
        return {
          commandId: "cmd_executable_approval",
          resolution: "Committed",
          result: {
            approvalId,
            executionId,
            state: "Approved",
            revision: 1,
          },
        };
      },
    );
    renderQueue();
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /shell · 修订版本 0/ },
        { timeout: 5000 },
      ),
    );
    expect(
      screen.getByRole("button", { name: "查看工作区策略与当前工作" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准并继续" }));
    await waitFor(() =>
      expect(
        screen.getByText(/审批回执仅表示这个精确工具动作获准继续/u),
      ).toBeTruthy(),
    );
    expect(
      screen.getByText(/不证明动作已执行、产生效果或工作已完成/u),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "查看对应工作区详情" }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(recorded.urls.some((url) => url === "/commands")).toBe(true),
    );
    expect(screen.getByText("没有等你处理的事项")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看对应工作区详情" }));
    await waitFor(() =>
      expect(window.location.pathname).toBe("/p/prj_1/workspace/ws_root"),
    );
  });

  it("hides an approved-action receipt after switching projects", async () => {
    const approvalId =
      "eap:prj_1:exe_project_one:0:0:0:la_project_one:call_project_one:tinv_project_one";
    const executableEntry = makeExecutableEntry({
      approvalId,
      executionId: "exe_project_one",
      validatedArgumentsPreview: '{"command":"move proof.txt"}',
      actionDigest: "sha256:project-one-action",
    });
    let approved = false;
    installProjectQueue(
      (projectId) => [
        {
          ...(treeDto.nodes[0] as Record<string, unknown>),
          workspaceId:
            projectId === "prj_1" ? "ws_project_one" : "ws_project_two",
        },
      ],
      (workspaceId) =>
        workspaceId === "ws_project_one" && !approved ? [executableEntry] : [],
      () => ({}),
      (body) => {
        expect(body.commandType).toBe("ResolveExecutableApproval");
        approved = true;
        return {
          commandId: "cmd_project_one_approval",
          resolution: "Committed",
          result: {
            approvalId,
            executionId: "exe_project_one",
            state: "Approved",
            revision: 1,
          },
        };
      },
    );
    const { rerenderProject } = renderQueue();
    fireEvent.click(
      await screen.findByRole("button", { name: /shell · 修订版本 0/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "批准并继续" }));
    expect(
      await screen.findByText(/审批回执仅表示这个精确工具动作获准继续/u),
    ).toBeTruthy();

    rerenderProject("prj_2");
    await screen.findByText("没有等你处理的事项");
    expect(screen.queryByText("工具动作审批已通过")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "查看对应工作区详情" }),
    ).toBeNull();
  });

  it("shows an expired Executable approval without decision controls", async () => {
    const approvalId = "eap:prj_1:exe_expired:1:0:0:la_2:call_2:tinv_2";
    installProjectQueue(
      [treeDto.nodes[0] as Record<string, unknown>],
      () => [
        makeExecutableEntry({
          approvalId,
          executionId: "exe_expired",
          summary: "expired tool action",
          watermark: 12,
          validatedArgumentsPreview: '{"command":"echo expired"}',
          targetResourceSpaceIds: [],
          expiresAt: "2000-01-01T00:00:00.000Z",
          actionDigest: "sha256:expired",
        }),
      ],
      () => ({}),
    );
    renderQueue();
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /shell · 修订版本 0/ },
        { timeout: 5000 },
      ),
    );
    expect(
      screen.getByText("此工具动作审批已过期，无法继续批准，可直接清除。"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "批准并继续" })).toBeNull();
    expect(screen.queryByRole("button", { name: "直接拒绝" })).toBeNull();
    expect(screen.getByRole("button", { name: "清除已过期审批" })).toBeTruthy();
  });

  it("submits an Executable rejection with its optional reason", async () => {
    const approvalId = "eap:prj_1:exe_reject:1:0:0:la_3:call_3:tinv_3";
    const recorded = installProjectQueue(
      [treeDto.nodes[0] as Record<string, unknown>],
      () => [
        makeExecutableEntry({
          approvalId,
          revision: 2,
          executionId: "exe_reject",
          summary: "reject this exact tool action",
          watermark: 13,
          validatedArgumentsPreview: '{"command":"echo reject"}',
          targetResourceSpaceIds: [],
          actionDigest: "sha256:reject",
        }),
      ],
      () => ({}),
    );
    renderQueue();
    fireEvent.click(
      await screen.findByRole("button", { name: "纠正并让 Agent 重做" }),
    );
    fireEvent.change(screen.getByLabelText("修改要求（退回给 Agent 重做）"), {
      target: { value: "Reviewed target; action is not required." },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "退回并让 Agent 重做" }),
    );
    await waitFor(() =>
      expect(recorded.urls.some((url) => url === "/commands")).toBe(true),
    );
    const body = recorded.bodies[recorded.urls.indexOf("/commands")] as Record<
      string,
      unknown
    >;
    expect(body.commandType).toBe("ResolveExecutableApproval");
    expect(body.payload).toEqual({
      approvalId,
      expectedRevision: 2,
      decision: "Reject",
      reason: "Reviewed target; action is not required.",
    });
  });

  it("renders direct actionable card in /queue for ActionRequired provider-blocked Attention rows instead of empty state", async () => {
    window.history.replaceState(null, "", "/p/prj_1/queue");
    install({
      "responsibility-tree": () => ({
        nodes: [
          {
            workspaceId: "ws_root",
            parentWorkspaceId: null,
            name: "root",
            status: "blocked",
            currentWork: {
              workId: "wrk_blocked_1",
              objective: "修复 clamp 边界",
              status: "Open",
              revision: 4,
            },
            subtreeAttention: { attention: 0, actionRequired: 1 },
          },
        ],
      }),
      "inbox-view": () => inboxDto([]),
      verification: () => ({ criteriaResults: [], evidenceRefs: [] }),
      attention: () => ({
        rows: [
          {
            source: "TerminalProviderFailure",
            severity: "ActionRequired",
            targetWorkspaceId: "ws_root",
            dedupKey: "provider:wrk_blocked_1:4",
            summaryRef: "Upstream model provider timed out (readmission hold)",
            occurredAt: "2026-12-02T05:10:00.000Z",
            terminalProviderFailure: {
              kind: "TerminalProviderFailure",
              workId: "wrk_blocked_1",
              workRevision: 4,
              occurredAt: "2026-12-02T05:10:00.000Z",
              failureCode: "ProviderUnavailable",
            },
          },
          {
            source: "VacantProducer",
            severity: "Attention",
            targetWorkspaceId: "ws_root",
            dedupKey: "vacant:1",
            summaryRef: "Non-blocking attention row",
            occurredAt: "2026-12-02T05:11:00.000Z",
          },
        ],
      }),
    });

    renderQueue();

    await waitFor(() => expect(screen.getByText("阻断恢复")).toBeTruthy(), {
      timeout: 5000,
    });
    expect(screen.queryByText("没有等你处理的事项")).toBeNull();
    expect(screen.queryByText(/Non-blocking attention row/)).toBeNull();
    expect(
      screen.getAllByText(/Upstream model provider timed out/).length,
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "打开工作区" }));
    expect(window.location.pathname).toBe("/p/prj_1");
    expect(window.location.search).toBe(
      "?stream=ws_root&inspect=ws_root&inspector=1",
    );

    fireEvent.click(screen.getByRole("button", { name: "查看全部关注事项" }));
    expect(window.location.pathname).toBe("/p/prj_1/attention");
  });
});
