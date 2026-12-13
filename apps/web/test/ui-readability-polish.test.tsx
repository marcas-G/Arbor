import type {
  ClarificationRequestDto,
  ToolProposalDetails,
  TranscriptRes,
  TreeViewNode,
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProposalFollowUpThread } from "../src/conversation/ProposalFollowUpThread.js";
import { ProposalDetailsBody } from "../src/conversation/ToolCallDetailView.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import { HumanTurnCard } from "../src/pages/workspace/HumanTurnCard.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly computeItemKey: (index: number, item: unknown) => string;
    readonly itemContent: (index: number, item: unknown) => ReactNode;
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

const SESSION: SessionContextValue = {
  token: "tok_polish",
  actor: "human:tester",
  projectId: "prj_polish",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function makeWrapper() {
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

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UI readability polish — Markdown surfaces & flattened triage layout", () => {
  it("renders Markdown bold, list, and inline code for Agent replies in ProposalFollowUpThread", () => {
    const transcript: TranscriptRes = {
      entries: [
        {
          kind: "HumanConversationTurn",
          messageId: "msg_md_q1",
          body: "[待办提案追问 · fpr_md_1] 关于提案「web-ui」(v1)：\n为什么要单独拆分？",
          occurredAt: "2026-12-12T10:00:00Z",
        },
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_md_1",
          messageId: "msg_md_q1",
          body: "主要原因：\n\n- 保留 **独立前端边界**\n- 修改集中在 `apps/web/**`",
          occurredAt: "2026-12-12T10:00:05Z",
        },
      ],
    };

    const { Wrapper } = makeWrapper();
    const { container } = render(
      <ProposalFollowUpThread
        projectId="prj_polish"
        workspaceId="ws_root"
        proposalId="fpr_md_1"
        proposalRevision={1}
        proposalName="web-ui"
        actor="human:tester"
        token="tok_polish"
        transcript={transcript}
      />,
      { wrapper: Wrapper },
    );

    const turns = screen.getByTestId("proposal-followup-turns");
    expect(turns.querySelector("strong")?.textContent).toBe("独立前端边界");
    expect(turns.querySelector("ul")?.querySelectorAll("li")).toHaveLength(2);
    expect(turns.querySelector("code")?.textContent).toBe("apps/web/**");
    expect(container.querySelector(".wrap-anywhere")).toBeNull();
  });

  it("flattens nested cards and omits duplicate headers in StudioTriageInbox", async () => {
    const rootNode: TreeViewNode = {
      workspaceId: "ws_root" as never,
      parentWorkspaceId: null,
      name: "Arbor Root",
      status: "idle",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    };

    const clarification: ClarificationRequestDto = {
      requestId: "clr_flat_1",
      workspaceId: "ws_root",
      status: "Pending",
      createdAt: "2026-12-12T10:00:00Z",
      questions: [
        {
          id: "q1",
          question: "选择目标输出格式？",
          multiSelect: false,
          options: [{ label: "Markdown", recommended: true }],
        },
      ],
    };

    const proposalDetails: ToolProposalDetails = {
      proposalId: "fpr_flat_1",
      workspaceName: "web-polish",
      purpose: "Polish layout whitespace and typography",
      includes: ["apps/web/**"],
      excludes: ["packages/**"],
      initialPrompt: "### Steps\n\n- Update **tokens**\n- Check `reset.css`",
      rationale: "Keep web changes isolated",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/clarifications")) {
          return jsonRes({
            ok: true,
            status: 200,
            body: { requests: [clarification] },
          });
        }
        if (url === "/views/inbox-view") {
          return jsonRes({
            ok: true,
            status: 200,
            body: {
              watermark: 2,
              value: {
                unconsumed: [
                  {
                    entryKey: "gov:fpr_flat_1:1",
                    kind: "Governance",
                    summary:
                      'formation proposal "web-polish" revision 1 awaiting human decision',
                    watermark: 2,
                  },
                ],
              },
            },
          });
        }
        if (url === "/views/transcript") {
          return jsonRes({
            ok: true,
            status: 200,
            body: {
              watermark: 2,
              value: {
                entries: [
                  {
                    kind: "AssistantConversationTurn",
                    executionId: "exe_flat_1",
                    body: "Created proposal",
                    occurredAt: "2026-12-12T10:01:00Z",
                    trace: {
                      hasReasoning: false,
                      toolCalls: [
                        {
                          callId: "call_1",
                          toolName: "propose_workspace",
                          status: "done",
                          proposalDetails,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { watermark: 1, value: { rows: [] } },
        });
      }),
    );

    const { Wrapper } = makeWrapper();
    const { container } = render(
      <StudioTriageInbox
        projectId="prj_polish"
        workspaces={[rootNode]}
        onDiveWorkspace={vi.fn()}
      />,
      { wrapper: Wrapper },
    );

    expect(
      await screen.findByText("Polish layout whitespace and typography"),
    ).toBeTruthy();

    // No nested Card wrapper ("处理待决事项") inside embedded QueueDetail/RecordDecisionForm
    expect(container.querySelector(".arbor-card")).toBeNull();
    expect(screen.queryByText("处理待决事项")).toBeNull();

    // No duplicate ClarificationCard header ("需要确认以下细节" only appears once in outer badge)
    expect(screen.getAllByText("需要确认以下细节")).toHaveLength(1);

    // No duplicate QueueDetail topline badge or workspace name inside the detail section
    const detailSection = screen.getByLabelText("待处理详情");
    expect(detailSection.querySelector("h2")?.textContent).toContain(
      "web-polish",
    );
    expect(screen.getAllByText("待决策")).toHaveLength(1);
    expect(detailSection.querySelector('[data-slot="badge"]')).toBeNull();
    expect(detailSection.textContent).not.toContain("Arbor Root");

    // Initial prompt renders Markdown cleanly inside proposal details
    const structured = screen.getByTestId("proposal-structured-details");
    expect(structured.querySelector("h3")?.textContent).toBe("Steps");
    expect(structured.querySelector("strong")?.textContent).toBe("tokens");
    expect(structured.querySelector("code")?.textContent).toBe("reset.css");
  });

  it("renders ProposalDetailsBody initialPrompt as Markdown instead of a raw pre block", () => {
    const { Wrapper } = makeWrapper();
    render(
      <ProposalDetailsBody
        details={{
          workspaceName: "docs-site",
          purpose: "Improve typography",
          rationale: "Better CJK readability",
          initialPrompt: "**Priority**: verify `overflow-wrap` in tables",
        }}
      />,
      { wrapper: Wrapper },
    );

    const card = screen.getByTestId("structured-proposal-card");
    expect(card.querySelector("pre")).toBeNull();
    expect(card.querySelector("p strong")?.textContent).toBe("Priority");
    expect(card.querySelector("p code")?.textContent).toBe("overflow-wrap");
  });

  it("renders Markdown for ParentWorkspace handoff briefs in HumanTurnCard while preserving collapse toggle", () => {
    const longBrief = [
      "## Handoff Brief",
      "",
      "- Item **one** with `code_a`",
      ...Array.from({ length: 12 }, (_, idx) => `- Step ${String(idx + 2)}`),
    ].join("\n");

    const { Wrapper } = makeWrapper();
    const { container, rerender } = render(
      <HumanTurnCard
        workspaceId="ws_child"
        canInteract
        copied={false}
        onCopy={vi.fn()}
        message={{
          key: "turn_parent_1",
          occurredAt: "2026-12-12T10:00:00Z",
          role: "human",
          senderKind: "ParentWorkspace",
          senderLabel: "root",
          body: longBrief,
        }}
      />,
      { wrapper: Wrapper },
    );

    expect(container.querySelector("h2")?.textContent).toBe("Handoff Brief");
    expect(container.querySelector("strong")?.textContent).toBe("one");
    expect(container.querySelector("code")?.textContent).toBe("code_a");
    expect(container.querySelector(".max-h-56.overflow-hidden")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开全文" }));
    expect(container.querySelector(".max-h-56.overflow-hidden")).toBeNull();
    expect(screen.getByRole("button", { name: "收起" })).toBeTruthy();

    // Regular human prompt stays plain whitespace-pre-wrap text (no Markdown heading parsing)
    rerender(
      <HumanTurnCard
        workspaceId="ws_child"
        canInteract
        copied={false}
        onCopy={vi.fn()}
        message={{
          key: "turn_human_1",
          occurredAt: "2026-12-12T10:01:00Z",
          role: "human",
          senderKind: "Human",
          body: "# Literal heading text",
        }}
      />,
    );
    expect(container.querySelector("h1")).toBeNull();
    expect(screen.getByText("# Literal heading text")).toBeTruthy();
  });

  it("defaults ConversationTab pending drawer to expanded and toggles collapse/expand cleanly", async () => {
    const clarification: ClarificationRequestDto = {
      requestId: "clr_conv_1",
      workspaceId: "ws_1",
      status: "Pending",
      createdAt: "2026-12-12T10:00:00Z",
      questions: [
        {
          id: "q1",
          question: "确认是否启用深色模式？",
          multiSelect: false,
          options: [{ label: "保持默认", recommended: true }],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/views/responsibility-tree") {
          return jsonRes({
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
        if (url === "/views/inbox-view") {
          return jsonRes({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                unconsumed: [
                  {
                    entryKey: "cap:cap_conv_1:0",
                    kind: "Governance",
                    summary: "Approve workspace control action",
                    watermark: 1,
                  },
                ],
              },
            },
          });
        }
        if (url.includes("/clarifications")) {
          return jsonRes({
            ok: true,
            status: 200,
            body: { requests: [clarification] },
          });
        }
        if (url === "/views/transcript") {
          return jsonRes({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                entries: [
                  {
                    kind: "HumanConversationTurn",
                    messageId: "msg_1",
                    body: "你好",
                    occurredAt: "2026-12-12T10:00:00Z",
                  },
                ],
              },
            },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { value: null, watermark: 1 },
        });
      }),
    );

    const { Wrapper } = makeWrapper();
    render(<ConversationTab projectId="prj_polish" workspaceId="ws_1" />, {
      wrapper: Wrapper,
    });

    const toggle = await screen.findByTestId("conversation-pending-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("待处理事项 (2)")).toBeTruthy();
    expect(screen.getByText(/确认是否启用深色模式？/)).toBeTruthy();
    expect(
      screen.getAllByText("Approve workspace control action").length,
    ).toBeGreaterThan(0);

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-expanded")).toBe("false"),
    );
    expect(screen.queryByText(/确认是否启用深色模式？/)).toBeNull();
    expect(screen.queryAllByText("Approve workspace control action")).toEqual(
      [],
    );

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(screen.getByText(/确认是否启用深色模式？/)).toBeTruthy();
    expect(
      screen.getAllByText("Approve workspace control action").length,
    ).toBeGreaterThan(0);
    expect(screen.getByTestId("clarification-collapse-toggle")).toBeTruthy();
  });

  it("defaults clarification-only ConversationTab with messages to a compact collapsible banner and preserves answers across toggle", async () => {
    const clarification: ClarificationRequestDto = {
      requestId: "clr_only_1",
      workspaceId: "ws_1",
      status: "Pending",
      createdAt: "2026-12-12T10:00:00Z",
      questions: [
        {
          id: "q1",
          question: "确认默认主题模式？",
          multiSelect: false,
          options: [{ label: "浅色", recommended: true }, { label: "深色" }],
        },
        {
          id: "q2",
          question: "需要自动保存草稿吗？",
          multiSelect: false,
          options: [{ label: "开启" }, { label: "关闭" }],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/views/responsibility-tree") {
          return jsonRes({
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
        if (url === "/views/inbox-view") {
          return jsonRes({
            ok: true,
            status: 200,
            body: { watermark: 1, value: { unconsumed: [] } },
          });
        }
        if (url.includes("/clarifications")) {
          return jsonRes({
            ok: true,
            status: 200,
            body: { requests: [clarification] },
          });
        }
        if (url === "/views/transcript") {
          return jsonRes({
            ok: true,
            status: 200,
            body: {
              watermark: 1,
              value: {
                entries: [
                  {
                    kind: "HumanConversationTurn",
                    messageId: "msg_1",
                    body: "请梳理配置方案",
                    occurredAt: "2026-12-12T10:00:00Z",
                  },
                  {
                    kind: "AssistantConversationTurn",
                    executionId: "exe_1",
                    messageId: "msg_1",
                    body: "以下是详细方案说明，请确认两个细节。",
                    occurredAt: "2026-12-12T10:00:05Z",
                  },
                ],
              },
            },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { value: null, watermark: 1 },
        });
      }),
    );

    const { Wrapper } = makeWrapper();
    render(<ConversationTab projectId="prj_polish" workspaceId="ws_1" />, {
      wrapper: Wrapper,
    });

    const toggle = await screen.findByTestId("conversation-pending-toggle");
    await waitFor(() =>
      expect(toggle.getAttribute("aria-expanded")).toBe("false"),
    );

    // No duplicate outer "待处理事项" bar for single clarification
    expect(screen.queryByText(/待处理事项/)).toBeNull();
    expect(screen.getByText("需要确认以下细节")).toBeTruthy();
    expect(screen.getByText("2 题")).toBeTruthy();
    expect(screen.getByText("展开回答")).toBeTruthy();
    expect(screen.getAllByText(/确认默认主题模式？/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "深色" })).toBeNull();

    // Expand to answer
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(screen.getByText("收起")).toBeTruthy();
    expect(screen.getAllByText(/确认默认主题模式？/)).toHaveLength(1);

    // Select an option and type custom text
    const darkBtn = screen.getByRole("button", { name: "深色" });
    fireEvent.click(darkBtn);
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true");
    const otherInputs = screen.getAllByPlaceholderText("其他补充说明...");
    fireEvent.change(otherInputs[0] as HTMLInputElement, {
      target: { value: "按项目覆盖" },
    });

    // Collapse to re-read conversation — answered progress shown, body hidden
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-expanded")).toBe("false"),
    );
    expect(
      screen.getByTestId("clarification-answered-progress").textContent,
    ).toBe("已选 1/2");
    expect(screen.getAllByText(/确认默认主题模式？/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "深色" })).toBeNull();

    // Re-expand — selected option & custom text are 100% preserved
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(
      screen.getByRole("button", { name: "深色" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      (screen.getAllByPlaceholderText("其他补充说明...")[0] as HTMLInputElement)
        .value,
    ).toBe("按项目覆盖");
  });
});
