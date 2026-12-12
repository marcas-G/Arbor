import type {
  ToolProposalDetails,
  TranscriptRes,
  TreeViewNode,
  WorkspaceDetailRes,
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
import { InlineApprovalCard } from "../src/conversation/InlineApprovalCard.js";
import { InlineToolActivityCard } from "../src/conversation/InlineToolActivityCard.js";
import { ProposalDecisionItemCard } from "../src/conversation/ProposalDecisionItemCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import {
  findProposalDetailsInTranscript,
  QueueDetail,
} from "../src/pages/queue/QueueDetail.js";
import {
  deriveModifiedBoundaryAddresses,
  globToCleanFileTreePath,
} from "../src/queue/proposalBoundary.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioTriageInbox } from "../src/studio/StudioTriageInbox.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const SESSION: SessionContextValue = {
  token: "tok_wave_c",
  actor: "human:tester",
  projectId: "prj_wave_c",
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

const makeTreeNode = (
  id: string,
  name: string,
  parentId: string | null,
): TreeViewNode => ({
  workspaceId: id as never,
  parentWorkspaceId: parentId as never,
  name,
  status: "idle",
  responsibilitySummary: `${name} domain`,
  subtreeAttention: { attention: 0, actionRequired: 0 },
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Wave C — Deliverable 1: QueueDetail AssistantConversationTurn lookup & Modify clean addresses", () => {
  it("finds structured proposalDetails on AssistantConversationTurn and renders hierarchical fields in QueueDetail", async () => {
    const transcript: TranscriptRes = {
      entries: [
        {
          kind: "HumanConversationTurn",
          messageId: "msg_1",
          body: "Split the repo into domains",
          occurredAt: "2026-12-12T00:00:00.000Z",
        },
        {
          kind: "AssistantConversationTurn",
          executionId: "exe_1",
          body: "Proposed infra-adapters",
          occurredAt: "2026-12-12T00:00:05.000Z",
          trace: {
            hasReasoning: false,
            toolCalls: [
              {
                callId: "call_1",
                toolName: "propose_workspace",
                status: "done",
                proposalDetails: {
                  proposalId: "fpr_infra_1",
                  workspaceName: "infra-adapters",
                  purpose: "Own database and sandbox adapters",
                  includes: ["adapters/**"],
                  excludes: ["apps/web/**"],
                  rationale: "Isolate infrastructure boundary",
                  initialPrompt: "Inspect adapters and plan L2 split",
                  formationDepthHint: "Recursive",
                  plannedSubdivisions: [
                    "persistence-sqlite",
                    "sandbox-native-posix",
                  ],
                },
              },
            ],
          },
        },
      ],
    };

    const byId = findProposalDetailsInTranscript(
      transcript,
      "fpr_infra_1",
      'formation proposal "infra-adapters" revision 1 awaiting human decision',
    );
    expect(byId?.workspaceName).toBe("infra-adapters");
    expect(byId?.formationDepthHint).toBe("Recursive");
    expect(byId?.plannedSubdivisions).toEqual([
      "persistence-sqlite",
      "sandbox-native-posix",
    ]);

    const byNameFallback = findProposalDetailsInTranscript(
      transcript,
      "fpr_other",
      'formation proposal "infra-adapters" revision 1 awaiting human decision',
    );
    expect(byNameFallback?.purpose).toBe("Own database and sandbox adapters");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/views/transcript") {
          return jsonRes({
            ok: true,
            status: 200,
            body: { value: transcript, watermark: 2 },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { value: {}, watermark: 1 },
        });
      }),
    );

    const { Wrapper } = makeHarness();
    render(
      <QueueDetail
        item={{
          type: "decision",
          id: "decision:ws_l0:gov:fpr_infra_1:1",
          workspaceId: "ws_l0",
          workspaceName: "Arbor",
          entryKey: "gov:fpr_infra_1:1",
          summary:
            'formation proposal "infra-adapters" revision 1 awaiting human decision',
          watermark: 2,
          target: { proposalId: "fpr_infra_1", proposalRevision: 1 },
        }}
        workspaceNames={new Map([["ws_l0", "Arbor"]])}
        projectId="prj_wave_c"
        actor="human:tester"
        token="tok_wave_c"
        acceptanceOpen={false}
        lastReceipt={null}
        onOpenAcceptance={vi.fn()}
        onSubmitted={vi.fn()}
      />,
      { wrapper: Wrapper },
    );

    expect(
      await screen.findByText("Own database and sandbox adapters"),
    ).toBeTruthy();
    expect(screen.getByText("可继续细分域")).toBeTruthy();
    expect(screen.getByText("预计二级子域")).toBeTruthy();
    expect(screen.getByText("persistence-sqlite")).toBeTruthy();
    expect(screen.getByText("sandbox-native-posix")).toBeTruthy();
  });

  it("derives clean non-empty FileTree addresses from globs and never submits empty or glob paths on Modify", async () => {
    expect(globToCleanFileTreePath("packages/auth/**")).toBe("packages/auth");
    expect(globToCleanFileTreePath("packages/auth/*")).toBe("packages/auth");
    expect(globToCleanFileTreePath("./src/api/**/*.ts")).toBe("src/api");
    expect(globToCleanFileTreePath("src/{a,b}/**")).toBe("src");
    expect(globToCleanFileTreePath("**")).toBe(".");
    expect(globToCleanFileTreePath("../outside/**")).toBeNull();

    expect(
      deriveModifiedBoundaryAddresses({
        includes: ["packages/auth/**", "packages/auth/*", "packages/core/**"],
      }),
    ).toEqual([
      { _tag: "FileTree", path: "packages/auth" },
      { _tag: "FileTree", path: "packages/core" },
    ]);
    expect(deriveModifiedBoundaryAddresses({ includes: [] })).toEqual([
      { _tag: "FileTree", path: "." },
    ]);

    const parentDetail = {
      boundary: {
        basisResponsibilityRevision: 3,
        addresses: [{ _tag: "FileTree", path: "/repo/arbor" }],
      },
    } as unknown as WorkspaceDetailRes;
    expect(
      deriveModifiedBoundaryAddresses({ includes: [], parentDetail }),
    ).toEqual([{ _tag: "FileTree", path: "/repo/arbor" }]);

    const submitted: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/views/transcript") {
          return jsonRes({
            ok: true,
            status: 200,
            body: { value: { entries: [] }, watermark: 1 },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (url === "/commands") {
          submitted.push(body);
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { commandId: body.commandId, resolution: "Committed" },
        });
      }),
    );

    const details: ToolProposalDetails = {
      proposalId: "fpr_auth_1",
      workspaceName: "auth-domain",
      purpose: "Authentication module",
      includes: ["packages/auth/**"],
      excludes: ["apps/**"],
      rationale: "Separate auth",
      formationDepthHint: "Recursive",
      plannedSubdivisions: ["oauth", "jwt"],
    };

    const { Wrapper } = makeHarness();
    render(
      <ProposalDecisionItemCard
        item={{
          kind: "decision",
          entryKey: "gov:fpr_auth_1:1",
          summary:
            'formation proposal "auth-domain" revision 1 awaiting human decision',
          target: { proposalId: "fpr_auth_1", proposalRevision: 1 },
        }}
        projectId="prj_wave_c"
        workspaceId="ws_l0"
        proposalDetails={details}
        actor="human:tester"
        token="tok_wave_c"
        onSettled={vi.fn()}
      />,
      { wrapper: Wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "追问 / 提意见" }));
    fireEvent.change(screen.getByLabelText("向 Agent 追问或提修改意见"), {
      target: { value: "Tighten session expiry rules" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "SubmitHumanMessage",
      payload: {
        targetWorkspaceId: "ws_l0",
        bodyRef:
          "[待办提案追问 · fpr_auth_1] 关于提案「auth-domain」(v1)：\nTighten session expiry rules",
      },
    });
    cleanup();

    const { Wrapper: Wrapper2 } = makeHarness();
    render(
      <RecordDecisionForm
        actor="human:tester"
        projectId="prj_wave_c"
        workspaceId="ws_l0"
        target={{
          proposalId: "fpr_auth_1",
          proposalRevision: 1,
          summary: "auth-domain",
          proposalDetails: details,
        }}
        token="tok_wave_c"
        onSubmitted={vi.fn()}
      />,
      { wrapper: Wrapper2 },
    );

    fireEvent.click(screen.getByText("高级：手动编辑提案字段"));
    fireEvent.change(await screen.findByLabelText("包含范围"), {
      target: { value: "packages/auth/**\npackages/session/*" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交手动修改" }));

    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1]).toMatchObject({
      commandType: "RecordDecision",
      payload: {
        outcome: {
          _tag: "Modify",
          proposal: {
            resourceBoundaryDraft: {
              addresses: [
                { _tag: "FileTree", path: "packages/auth" },
                { _tag: "FileTree", path: "packages/session" },
              ],
            },
            formationDepthHint: "Recursive",
            plannedSubdivisions: ["oauth", "jwt"],
          },
        },
      },
    });
  });
});

describe("Wave C — Deliverable 2: Hierarchical badges & auto-created child jump", () => {
  it("renders Recursive/Single depth badges, plannedSubdivisions, and Auto-created jump link in zh-CN and en", () => {
    const onEnterChild = vi.fn();
    const { Wrapper } = makeHarness();
    render(
      <InlineToolActivityCard
        reasoningSummaries={[]}
        toolEvents={[
          {
            callId: "call_auto_l2",
            toolName: "propose_workspace",
            status: "done",
            proposalDetails: {
              workspaceName: "persistence-sqlite",
              purpose: "SQLite storage adapter",
              createdWorkspaceId: "ws_l2_sqlite",
              formationDepthHint: "Single",
              plannedSubdivisions: ["migrations", "query-cache"],
            },
          },
        ]}
        onEnterChildWorkspace={onEnterChild}
      />,
      { wrapper: Wrapper },
    );

    expect(screen.getByText("已自动创建")).toBeTruthy();
    expect(screen.getByText("单层模块")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "进入子工作区 →" }));
    expect(onEnterChild).toHaveBeenCalledWith("ws_l2_sqlite");

    fireEvent.click(
      screen.getByRole("button", { name: /调用 propose_workspace/ }),
    );
    expect(screen.getAllByText("已自动创建")).toHaveLength(1);
    expect(screen.getByText("预计二级子域")).toBeTruthy();
    expect(screen.getByText("migrations")).toBeTruthy();
    expect(screen.getByText("query-cache")).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "进入子工作区 →" }),
    ).toHaveLength(1);
    cleanup();

    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const { Wrapper: EnWrapper } = makeHarness();
    render(
      <InlineToolActivityCard
        reasoningSummaries={[]}
        toolEvents={[
          {
            callId: "call_en_l1",
            toolName: "propose_workspace",
            status: "done",
            proposalDetails: {
              workspaceName: "infra-adapters",
              createdWorkspaceId: "ws_l1_infra",
              formationDepthHint: "Recursive",
              plannedSubdivisions: ["sqlite", "sandbox"],
            },
          },
        ]}
        onEnterChildWorkspace={onEnterChild}
      />,
      { wrapper: EnWrapper },
    );

    expect(screen.getByText("Auto-created")).toBeTruthy();
    expect(screen.getByText("Recursive Domain")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open child →" }));
    expect(onEnterChild).toHaveBeenCalledWith("ws_l1_infra");

    fireEvent.click(
      screen.getByRole("button", { name: /Used propose_workspace/ }),
    );
    expect(screen.getByText("Planned L2 Subdivisions")).toBeTruthy();
  });
});

describe("Wave C — Deliverable 3: Batch Approve all / Reject all proposals", () => {
  it("runs sequential RecordDecision Approve all in InlineApprovalCard, continues after partial failure, and invalidates queries", async () => {
    const commandPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const env = JSON.parse(String(init?.body ?? "{}")) as {
            readonly commandId: string;
            readonly payload: Record<string, unknown>;
          };
          commandPayloads.push(env.payload);
          if (env.payload.proposalId === "fpr_p2") {
            return jsonRes({
              ok: true,
              status: 200,
              body: {
                commandId: env.commandId,
                resolution: "TerminalRejected",
                rejection: "ProposalStale",
                rejectionReason: "Revision conflict",
              },
            });
          }
          return jsonRes({
            ok: true,
            status: 200,
            body: { commandId: env.commandId, resolution: "Committed" },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: {
            watermark: 5,
            value: {
              unconsumed: [
                {
                  entryKey: "gov:fpr_p1:1",
                  kind: "Governance",
                  summary:
                    'formation proposal "alpha" revision 1 awaiting human decision',
                  watermark: 1,
                },
                {
                  entryKey: "gov:fpr_p2:1",
                  kind: "Governance",
                  summary:
                    'formation proposal "beta" revision 1 awaiting human decision',
                  watermark: 2,
                },
                {
                  entryKey: "gov:fpr_p3:2",
                  kind: "Governance",
                  summary:
                    'formation proposal "gamma" revision 2 awaiting human decision',
                  watermark: 3,
                },
              ],
            },
          },
        });
      }),
    );

    const { queryClient, Wrapper } = makeHarness();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    render(<InlineApprovalCard projectId="prj_wave_c" workspaceId="ws_l0" />, {
      wrapper: Wrapper,
    });

    expect(await screen.findByText("共 3 项待审工作区提案")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "全部批准" }));

    await waitFor(() => expect(commandPayloads).toHaveLength(3));
    expect(commandPayloads).toEqual([
      {
        proposalId: "fpr_p1",
        expectedProposalRevision: 1,
        outcome: { _tag: "Approve" },
      },
      {
        proposalId: "fpr_p2",
        expectedProposalRevision: 1,
        outcome: { _tag: "Approve" },
      },
      {
        proposalId: "fpr_p3",
        expectedProposalRevision: 2,
        outcome: { _tag: "Approve" },
      },
    ]);

    const failureAlert = await screen.findByTestId("batch-proposal-failures");
    expect(failureAlert.textContent).toContain("1/3 项提案提交失败");
    expect(failureAlert.textContent).toContain("beta");
    expect(failureAlert.textContent).toContain("Revision conflict");

    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (call) => call[0]?.queryKey,
    );
    expect(invalidatedKeys).toContainEqual(["view", "inbox-view"]);
    expect(invalidatedKeys).toContainEqual(["view", "responsibility-tree"]);
    expect(invalidatedKeys).toContainEqual(["view", "attention"]);
  });

  it("shows batch Reject all in StudioTriageInbox when >= 2 gov proposals exist across workspaces", async () => {
    const commandPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const env = JSON.parse(String(init?.body ?? "{}")) as {
            readonly commandId: string;
            readonly payload: Record<string, unknown>;
          };
          commandPayloads.push(env.payload);
          return jsonRes({
            ok: true,
            status: 200,
            body: { commandId: env.commandId, resolution: "Committed" },
          });
        }
        if (url.includes("/clarifications")) {
          return jsonRes({ ok: true, status: 200, body: { requests: [] } });
        }
        if (url === "/views/inbox-view") {
          const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
            readonly workspaceId?: string;
          };
          const unconsumed =
            reqBody.workspaceId === "ws_l0"
              ? [
                  {
                    entryKey: "gov:fpr_inbox_1:1",
                    kind: "Governance",
                    summary:
                      'formation proposal "domain-a" revision 1 awaiting human decision',
                    watermark: 1,
                  },
                  {
                    entryKey: "gov:fpr_inbox_2:1",
                    kind: "Governance",
                    summary:
                      'formation proposal "domain-b" revision 1 awaiting human decision',
                    watermark: 2,
                  },
                ]
              : [];
          return jsonRes({
            ok: true,
            status: 200,
            body: { value: { unconsumed }, watermark: 2 },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { value: { rows: [], entries: [] }, watermark: 1 },
        });
      }),
    );

    const { Wrapper } = makeHarness();
    render(
      <StudioTriageInbox
        projectId="prj_wave_c"
        workspaces={[
          makeTreeNode("ws_l0", "Arbor", null),
          makeTreeNode("ws_l1_infra", "infra-adapters", "ws_l0"),
        ]}
        onDiveWorkspace={vi.fn()}
      />,
      { wrapper: Wrapper },
    );

    expect(await screen.findByText("共 2 项待审工作区提案")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "全部驳回" }));

    await waitFor(() => expect(commandPayloads).toHaveLength(2));
    expect(commandPayloads).toEqual([
      {
        proposalId: "fpr_inbox_1",
        expectedProposalRevision: 1,
        outcome: { _tag: "Reject" },
      },
      {
        proposalId: "fpr_inbox_2",
        expectedProposalRevision: 1,
        outcome: { _tag: "Reject" },
      },
    ]);
  });
});
