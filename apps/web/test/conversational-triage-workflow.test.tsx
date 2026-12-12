import type {
  ClarificationRequestDto,
  ToolProposalDetails,
  TranscriptRes,
} from "@arbor/api-contracts";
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
import { RecordDecisionForm } from "../src/commands/forms/RecordDecisionForm.js";
import { ResolveControlApprovalForm } from "../src/commands/forms/ResolveControlApprovalForm.js";
import { ResolveExecutableApprovalForm } from "../src/commands/forms/ResolveExecutableApprovalForm.js";
import { BatchProposalActionBar } from "../src/conversation/BatchProposalActionBar.js";
import {
  ClarificationCard,
  formatClarificationFollowUpMessage,
} from "../src/conversation/ClarificationCard.js";
import { ProposalDecisionItemCard } from "../src/conversation/ProposalDecisionItemCard.js";
import {
  extractProposalFollowUpTurns,
  formatBatchProposalFollowUpMessage,
  formatProposalFollowUpMessage,
  ProposalFollowUpThread,
} from "../src/conversation/ProposalFollowUpThread.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const SESSION: SessionContextValue = {
  token: "tok_triage",
  actor: "human:tester",
  projectId: "prj_triage",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function makeHarness() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return {
    queryClient,
    Wrapper: ({ children }: { readonly children: ReactNode }) => (
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={queryClient}>
            <SessionContext.Provider value={SESSION}>
              {children}
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>
    ),
  };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const stubCommandsFetch = (
  submitted: Array<Record<string, unknown>>,
  transcript: TranscriptRes = { entries: [] },
) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "/commands") {
        const envelope = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        submitted.push(envelope);
        return jsonRes({
          ok: true,
          status: 200,
          body: { commandId: envelope.commandId, resolution: "Committed" },
        });
      }
      if (url === "/views/transcript") {
        return jsonRes({
          ok: true,
          status: 200,
          body: { value: transcript, watermark: 1 },
        });
      }
      return jsonRes({
        ok: true,
        status: 200,
        body: { value: { unconsumed: [] }, watermark: 1 },
      });
    }),
  );

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ProposalFollowUpThread pure formatting & extraction helpers", () => {
  it("formats single and batch proposal follow-up messages cleanly", () => {
    expect(
      formatProposalFollowUpMessage({
        proposalId: "fpr_auth_1",
        proposalName: "auth-domain",
        proposalRevision: 2,
        message: "  为什么要拆这个？\n把 packages/ports 移出去重提  ",
      }),
    ).toBe(
      "[待办提案追问 · fpr_auth_1] 关于提案「auth-domain」(v2)：\n为什么要拆这个？\n把 packages/ports 移出去重提",
    );

    expect(
      formatBatchProposalFollowUpMessage({
        proposals: [
          { proposalId: "fpr_1", label: "domain-a" },
          { proposalId: "fpr_2", label: "domain-b" },
        ],
        message: "  合并成一个核心域  ",
      }),
    ).toBe(
      "[待办提案批量调整 · fpr_1,fpr_2] 针对当前 2 条待审批提案（domain-a:fpr_1、domain-b:fpr_2）：\n合并成一个核心域",
    );
  });

  it("extracts matching single & batch proposal turns chronologically, strips prefixes, and avoids ID prefix collisions", () => {
    const transcript: TranscriptRes = {
      entries: [
        {
          kind: "HumanConversationTurn",
          messageId: "msg_other",
          body: formatProposalFollowUpMessage({
            proposalId: "fpr_10",
            proposalName: "other",
            proposalRevision: 1,
            message: "不应匹配 fpr_1",
          }),
          occurredAt: "2026-12-12T00:00:00Z",
        },
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_other",
          messageId: "msg_other",
          body: "reply to fpr_10",
          occurredAt: "2026-12-12T00:00:02Z",
        },
        {
          kind: "HumanConversationTurn",
          messageId: "msg_q1",
          body: formatProposalFollowUpMessage({
            proposalId: "fpr_1",
            proposalName: "auth",
            proposalRevision: 1,
            message: "为什么要把 auth 单独拆出来？",
          }),
          occurredAt: "2026-12-12T00:01:00Z",
        },
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_1",
          body: "因为鉴权边界独立且变动频繁。",
          occurredAt: "2026-12-12T00:01:05Z",
        },
        {
          kind: "HumanConversationTurn",
          messageId: "msg_batch",
          body: formatBatchProposalFollowUpMessage({
            proposals: [
              { proposalId: "fpr_1", label: "auth" },
              { proposalId: "fpr_2", label: "session" },
            ],
            message: "请把 auth 和 session 合并",
          }),
          occurredAt: "2026-12-12T00:02:00Z",
        },
      ],
    };

    const turns = extractProposalFollowUpTurns(transcript, "fpr_1");
    expect(turns).toEqual([
      {
        humanMessageId: "msg_q1",
        questionText: "为什么要把 auth 单独拆出来？",
        sentAt: "2026-12-12T00:01:00Z",
        replyText: "因为鉴权边界独立且变动频繁。",
        repliedAt: "2026-12-12T00:01:05Z",
      },
      {
        humanMessageId: "msg_batch",
        questionText: "请把 auth 和 session 合并",
        sentAt: "2026-12-12T00:02:00Z",
        replyText: null,
        repliedAt: null,
      },
    ]);
    expect(extractProposalFollowUpTurns(undefined, "fpr_1")).toEqual([]);
  });
});

describe("RecordDecisionForm conversational triage & manual edit", () => {
  const details: ToolProposalDetails = {
    proposalId: "fpr_core_1",
    workspaceName: "core-domain",
    purpose: "Own core state transitions",
    includes: ["packages/domain/**"],
    excludes: ["apps/web/**"],
    rationale: "Keep domain isolated",
    initialPrompt: "Inspect domain tests",
  };

  it("supports direct Approve, direct Reject, inline follow-up via SubmitHumanMessage without closing proposal, inline Agent reply, and collapsible manual Modify", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    stubCommandsFetch(submitted);
    const onSubmitted = vi.fn();
    const onOpenConversation = vi.fn();

    const transcript: TranscriptRes = {
      entries: [
        {
          kind: "HumanConversationTurn",
          messageId: "msg_hist_1",
          body: formatProposalFollowUpMessage({
            proposalId: "fpr_core_1",
            proposalName: "core-domain",
            proposalRevision: 2,
            message: "为什么要排除 apps/web？",
          }),
          occurredAt: "2026-12-12T01:00:00Z",
        },
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_hist_1",
          messageId: "msg_hist_1",
          body: "因为前端由独立子工作区维护。",
          occurredAt: "2026-12-12T01:00:04Z",
        },
      ],
    };

    const { Wrapper } = makeHarness();
    render(
      <RecordDecisionForm
        actor="human:tester"
        projectId="prj_triage"
        workspaceId="ws_root"
        target={{
          proposalId: "fpr_core_1",
          proposalRevision: 2,
          summary: "创建工作区“core-domain”需要你的决定",
          proposalName: "core-domain",
          proposalDetails: details,
        }}
        token="tok_triage"
        transcript={transcript}
        onOpenConversation={onOpenConversation}
        onSubmitted={onSubmitted}
      />,
      { wrapper: Wrapper },
    );

    // Renders matched Q&A inline with stripped prefix + open conversation link
    expect(screen.getByText("为什么要排除 apps/web？")).toBeTruthy();
    expect(screen.getByText("因为前端由独立子工作区维护。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "去对话查看完整回复" }));
    expect(onOpenConversation).toHaveBeenCalledTimes(1);

    // Send a new follow-up without closing or rejecting the proposal
    const followUpInput = screen.getByLabelText("向 Agent 追问或提修改意见");
    fireEvent.change(followUpInput, {
      target: { value: "把 packages/ports 移出去重提" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "SubmitHumanMessage",
      projectId: "prj_triage",
      actor: "human:tester",
      payload: {
        targetWorkspaceId: "ws_root",
        bodyRef:
          "[待办提案追问 · fpr_core_1] 关于提案「core-domain」(v2)：\n把 packages/ports 移出去重提",
      },
    });
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(screen.getByText("把 packages/ports 移出去重提")).toBeTruthy();
    expect(screen.getByTestId("proposal-followup-waiting")).toBeTruthy();

    // Expand collapsible manual-edit Modify form and submit
    const manualDetails = screen.getByTestId(
      "record-decision-manual-edit",
    ) as HTMLDetailsElement;
    expect(manualDetails.open).toBe(false);
    fireEvent.click(screen.getByText("高级：手动编辑提案字段"));
    fireEvent.change(await screen.findByLabelText("包含范围"), {
      target: { value: "packages/domain/**\npackages/application/**" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交手动修改" }));

    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1]).toMatchObject({
      commandType: "RecordDecision",
      payload: {
        proposalId: "fpr_core_1",
        expectedProposalRevision: 2,
        outcome: {
          _tag: "Modify",
          proposal: {
            name: "core-domain",
            resourceBoundaryDraft: {
              addresses: [
                { _tag: "FileTree", path: "packages/domain" },
                { _tag: "FileTree", path: "packages/application" },
              ],
            },
          },
        },
      },
    });
    expect(onSubmitted).toHaveBeenCalledTimes(1);

    // Direct Approve and Direct Reject buttons
    fireEvent.click(screen.getByRole("button", { name: "批准创建" }));
    await waitFor(() => expect(submitted).toHaveLength(3));
    expect(submitted[2]).toMatchObject({
      commandType: "RecordDecision",
      payload: {
        proposalId: "fpr_core_1",
        expectedProposalRevision: 2,
        outcome: { _tag: "Approve" },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await waitFor(() => expect(submitted).toHaveLength(4));
    expect(submitted[3]).toMatchObject({
      commandType: "RecordDecision",
      payload: {
        proposalId: "fpr_core_1",
        expectedProposalRevision: 2,
        outcome: { _tag: "Reject" },
      },
    });
  });

  it("polls transcript and inbox-view while awaiting Agent reply and stops once reply arrives", async () => {
    vi.useFakeTimers();
    const { queryClient, Wrapper } = makeHarness();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const awaitingTranscript: TranscriptRes = {
      entries: [
        {
          kind: "HumanConversationTurn",
          messageId: "msg_poll_1",
          body: formatProposalFollowUpMessage({
            proposalId: "fpr_poll",
            proposalName: "poll-ws",
            proposalRevision: 1,
            message: "为什么要拆这个？",
          }),
          occurredAt: "2026-12-12T02:00:00Z",
        },
      ],
    };

    const { rerender } = render(
      <ProposalFollowUpThread
        projectId="prj_triage"
        workspaceId="ws_root"
        proposalId="fpr_poll"
        proposalRevision={1}
        proposalName="poll-ws"
        actor="human:tester"
        token="tok_triage"
        transcript={awaitingTranscript}
      />,
      { wrapper: Wrapper },
    );

    expect(screen.getByTestId("proposal-followup-waiting")).toBeTruthy();
    vi.advanceTimersByTime(2500);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["view", "transcript"],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["view", "inbox-view"],
    });

    const repliedTranscript: TranscriptRes = {
      entries: [
        ...awaitingTranscript.entries,
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_poll_1",
          messageId: "msg_poll_1",
          body: "已重新整理提案。",
          occurredAt: "2026-12-12T02:00:05Z",
        },
      ],
    };
    invalidateSpy.mockClear();
    rerender(
      <ProposalFollowUpThread
        projectId="prj_triage"
        workspaceId="ws_root"
        proposalId="fpr_poll"
        proposalRevision={1}
        proposalName="poll-ws"
        actor="human:tester"
        token="tok_triage"
        transcript={repliedTranscript}
      />,
    );

    expect(screen.queryByTestId("proposal-followup-waiting")).toBeNull();
    expect(screen.getByText("已重新整理提案。")).toBeTruthy();
    vi.advanceTimersByTime(5000);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

describe("ProposalDecisionItemCard & BatchProposalActionBar conversational revision", () => {
  it("sends SubmitHumanMessage from ProposalDecisionItemCard instead of RecordDecision(Modify)", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    stubCommandsFetch(submitted);
    const onSettled = vi.fn();
    const { Wrapper } = makeHarness();

    render(
      <ProposalDecisionItemCard
        item={{
          kind: "decision",
          entryKey: "gov:fpr_inline_1:1",
          summary:
            'formation proposal "api-layer" revision 1 awaiting human decision',
          target: { proposalId: "fpr_inline_1", proposalRevision: 1 },
        }}
        projectId="prj_triage"
        workspaceId="ws_root"
        actor="human:tester"
        token="tok_triage"
        onSettled={onSettled}
      />,
      { wrapper: Wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "追问 / 提意见" }));
    fireEvent.change(screen.getByLabelText("向 Agent 追问或提修改意见"), {
      target: { value: "把 scripts/** 移出写入范围后重新提" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]?.commandType).toBe("SubmitHumanMessage");
    expect(submitted[0]?.payload).toMatchObject({
      targetWorkspaceId: "ws_root",
      bodyRef:
        "[待办提案追问 · fpr_inline_1] 关于提案「api-layer」(v1)：\n把 scripts/** 移出写入范围后重新提",
    });
    // Must not settle/close the pending proposal
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("submits batch revision feedback via SubmitHumanMessage from BatchProposalActionBar", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    stubCommandsFetch(submitted);
    const onCompleted = vi.fn();
    const { Wrapper } = makeHarness();

    render(
      <BatchProposalActionBar
        proposals={[
          {
            id: "1",
            proposalId: "fpr_a",
            proposalRevision: 1,
            label: "alpha",
          },
          {
            id: "2",
            proposalId: "fpr_b",
            proposalRevision: 1,
            label: "beta",
          },
        ]}
        projectId="prj_triage"
        workspaceId="ws_root"
        actor="human:tester"
        token="tok_triage"
        onCompleted={onCompleted}
      />,
      { wrapper: Wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "整体提意见" }));
    fireEvent.change(screen.getByLabelText("整体修改意见"), {
      target: { value: "合并 alpha 和 beta 为一个后端工作区" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "SubmitHumanMessage",
      projectId: "prj_triage",
      payload: {
        targetWorkspaceId: "ws_root",
        bodyRef:
          "[待办提案批量调整 · fpr_a,fpr_b] 针对当前 2 条待审批提案（alpha:fpr_a、beta:fpr_b）：\n合并 alpha 和 beta 为一个后端工作区",
      },
    });
    expect(screen.getByTestId("batch-proposal-revise-sent")).toBeTruthy();
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });
});

describe("ResolveExecutableApprovalForm & ResolveControlApprovalForm redo with correction", () => {
  it("supports Approve, Redo with required non-empty correction, and Direct Reject on ResolveExecutableApprovalForm", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    stubCommandsFetch(submitted);
    const onSubmitted = vi.fn();
    const { Wrapper } = makeHarness();

    render(
      <ResolveExecutableApprovalForm
        actor="human:tester"
        projectId="prj_triage"
        approvalId="eap_1"
        approvalRevision={2}
        summary="Run pnpm test"
        token="tok_triage"
        onSubmitted={onSubmitted}
      />,
      { wrapper: Wrapper },
    );

    // Open correction box and verify empty submission is blocked with error
    fireEvent.click(
      screen.getByRole("button", { name: "纠正并让 Agent 重做" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "退回并让 Agent 重做" }),
    );
    expect(screen.getByText("请先填写修改要求后再提交")).toBeTruthy();
    expect(submitted).toHaveLength(0);

    // Fill correction and submit -> Reject with reason
    fireEvent.change(screen.getByLabelText("修改要求（退回给 Agent 重做）"), {
      target: { value: "只跑 packages/domain 单测，不要跑全量" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "退回并让 Agent 重做" }),
    );

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId: "eap_1",
        expectedRevision: 2,
        decision: "Reject",
        reason: "只跑 packages/domain 单测，不要跑全量",
      },
    });

    // Direct Approve
    fireEvent.click(screen.getByRole("button", { name: "批准并继续" }));
    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId: "eap_1",
        expectedRevision: 2,
        decision: "Approve",
        reason: null,
      },
    });

    // Direct Reject
    fireEvent.click(screen.getByRole("button", { name: "直接拒绝" }));
    await waitFor(() => expect(submitted).toHaveLength(3));
    expect(submitted[2]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId: "eap_1",
        expectedRevision: 2,
        decision: "Reject",
        reason: null,
      },
    });
  });

  it("supports Approve, Redo with correction, and Direct Reject on ResolveControlApprovalForm in en locale", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const submitted: Array<Record<string, unknown>> = [];
    stubCommandsFetch(submitted);
    const { Wrapper } = makeHarness();

    render(
      <ResolveControlApprovalForm
        actor="human:tester"
        projectId="prj_triage"
        approvalId="cap_1"
        approvalRevision={1}
        summary="Assign work to child"
        token="tok_triage"
        onSubmitted={vi.fn()}
      />,
      { wrapper: Wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve & Continue" }));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "ResolveControlApproval",
      payload: {
        approvalId: "cap_1",
        expectedRevision: 1,
        decision: "Approve",
        reason: null,
      },
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Correct & Ask Agent to Redo" }),
    );
    fireEvent.change(
      screen.getByLabelText("Correction instructions (sent to Agent to redo)"),
      {
        target: { value: "Narrow scope to parser only" },
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Send Correction & Redo" }),
    );
    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1]).toMatchObject({
      commandType: "ResolveControlApproval",
      payload: {
        approvalId: "cap_1",
        expectedRevision: 1,
        decision: "Reject",
        reason: "Narrow scope to parser only",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Reject Directly" }));
    await waitFor(() => expect(submitted).toHaveLength(3));
    expect(submitted[2]).toMatchObject({
      commandType: "ResolveControlApproval",
      payload: {
        approvalId: "cap_1",
        expectedRevision: 1,
        decision: "Reject",
        reason: null,
      },
    });
  });
});

describe("ClarificationCard conversational follow-up", () => {
  it("allows asking a follow-up via SubmitHumanMessage without selecting any option and keeps card open", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    stubCommandsFetch(submitted);
    const onAnswered = vi.fn();
    const request: ClarificationRequestDto = {
      requestId: "clr_42",
      workspaceId: "ws_root",
      status: "Pending",
      createdAt: "2026-12-12T00:00:00.000Z",
      questions: [
        {
          id: "q1",
          question: "Which caching strategy should we adopt?",
          multiSelect: false,
          options: [
            { label: "In-memory LRU", recommended: true },
            { label: "SQLite persisted" },
          ],
        },
      ],
    };

    const { Wrapper } = makeHarness();
    render(
      <ClarificationCard
        request={request}
        projectId="prj_triage"
        actor="human:tester"
        token="tok_triage"
        onAnswered={onAnswered}
      />,
      { wrapper: Wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "先追问一句" }));
    fireEvent.change(screen.getByLabelText("向 Agent 追问（无需先选定答案）"), {
      target: { value: "SQLite 持久化会增加多少写入延迟？" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送追问" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "SubmitHumanMessage",
      projectId: "prj_triage",
      actor: "human:tester",
      payload: {
        targetWorkspaceId: "ws_root",
        bodyRef: formatClarificationFollowUpMessage(
          "clr_42",
          "SQLite 持久化会增加多少写入延迟？",
        ),
      },
    });
    expect(screen.getByTestId("clarification-followup-sent").textContent).toBe(
      "已发送追问给 Agent，当前问题保持开启",
    );
    expect(onAnswered).not.toHaveBeenCalled();
    // Clarification options are still visible and open
    expect(screen.getByText("In-memory LRU")).toBeTruthy();
  });
});
