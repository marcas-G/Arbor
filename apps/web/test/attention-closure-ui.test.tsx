/**
 * Global Inbox & Attention UI Closure Tests — verifies every Attention source,
 * expired approval, clarification card, and conversation failure exposes a real
 * terminal closure path instead of a dead-end or silent no-op.
 */
import type {
  AttentionRow,
  ClarificationRequestDto,
} from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionResolutionActions } from "../src/components/AttentionResolutionActions.js";
import { ClarificationCard } from "../src/conversation/ClarificationCard.js";
import { InlineApprovalCard } from "../src/conversation/InlineApprovalCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { ResponseStatusPanel } from "../src/pages/workspace/ConversationMessageRow.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const PROJECT_ID = "prj_018f2b3c-4d5e-7abc-8def-069c27ddf400";
const ROOT_WS = "ws_018f2b3c-4d5e-7abc-8def-069c27ddf401";
const WORK_ID = "wrk_018f2b3c-4d5e-7abc-8def-069c27ddf402";
const EXEC_ID = "exe_018f2b3c-4d5e-7abc-8def-069c27ddf403";
const VER_ID = "ver_018f2b3c-4d5e-7abc-8def-069c27ddf404";

function wrap(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <ThemeProvider>
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider
            value={{
              token: "tok-test",
              actor: "user:local",
              projectId: PROJECT_ID,
              unauthenticatedProblem: null,
              setSession: vi.fn(),
              clearSession: vi.fn(),
              setProjectId: vi.fn(),
              reportUnauthenticated: vi.fn(),
            }}
          >
            {ui}
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Global Inbox & Attention UI Closures", () => {
  it("submits canonical ResolveOutcomeUnknownAction for Open Work RecoveryEscalation and fallback endpoint for Work-less escalation", async () => {
    const requests: Array<{
      readonly url: string;
      readonly body: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        requests.push({ url, body });
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body:
              url === "/commands"
                ? { commandId: body.commandId, resolution: "Committed" }
                : { resolved: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const openWorkRow: AttentionRow = {
      source: "RecoveryEscalation",
      severity: "ActionRequired",
      targetWorkspaceId: ROOT_WS as never,
      dedupKey: `reconciliation-escalated:${EXEC_ID}`,
      summaryRef: `unreconcilable side effect: execution ${EXEC_ID} escalated`,
      occurredAt: "2026-12-18T00:00:00.000Z",
      workId: WORK_ID as never,
      targetWorkRevision: 3,
      executionId: EXEC_ID as never,
      outcomeUnknown: {
        executionId: EXEC_ID as never,
        workId: WORK_ID as never,
        workLifecycle: "Open",
        actionId: "tinv_1",
        invocationRefs: ["tinv_1"],
        actionSummary: "shell: git push",
        canUseCanonicalCommand: true,
      },
    };
    const onResolved = vi.fn();
    const { unmount } = wrap(
      <AttentionResolutionActions
        embedded
        projectId={PROJECT_ID}
        row={openWorkRow}
        actor="user:local"
        token="tok-test"
        workBinding={{
          workId: WORK_ID,
          objective: "deliver",
          expectedWorkRevision: 3,
        }}
        onResolved={onResolved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "提交对账决定" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.url).toBe("/commands");
    expect(requests[0]?.body).toMatchObject({
      commandType: "ResolveOutcomeUnknownAction",
      payload: {
        workId: WORK_ID,
        executionId: EXEC_ID,
        actionId: "tinv_1",
        disposition: "MarkCompleted",
      },
    });
    unmount();

    // Work-less escalation falls back to /outcome-unknown/resolve-fallback
    const worklessRow: AttentionRow = {
      source: "RecoveryEscalation",
      severity: "ActionRequired",
      targetWorkspaceId: ROOT_WS as never,
      dedupKey: `reconciliation-escalated:${EXEC_ID}`,
      summaryRef: `unreconcilable side effect: execution ${EXEC_ID} escalated`,
      occurredAt: "2026-12-18T00:00:00.000Z",
      executionId: EXEC_ID as never,
      outcomeUnknown: {
        executionId: EXEC_ID as never,
        actionId: "tinv_workless",
        invocationRefs: ["tinv_workless"],
        canUseCanonicalCommand: false,
      },
    };
    wrap(
      <AttentionResolutionActions
        embedded
        projectId={PROJECT_ID}
        row={worklessRow}
        actor="user:local"
        token="tok-test"
        onResolved={onResolved}
      />,
    );
    expect(screen.getByText(/非活动或无绑定工作/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /放弃该未决动作/ }));
    fireEvent.click(screen.getByRole("button", { name: "提交对账决定" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.url).toBe(
      `/api/v1/projects/${PROJECT_ID}/outcome-unknown/resolve-fallback`,
    );
    expect(requests[1]?.body).toMatchObject({
      executionId: EXEC_ID,
      actionId: "tinv_workless",
      disposition: "Abandon",
    });
  });

  it("exposes RetryWorkExecution and CancelWork on TerminalProviderFailure, Abandon on VerifierOrphan, and Acknowledge on Deadlock", async () => {
    const calls: Array<{
      readonly url: string;
      readonly body: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        calls.push({ url, body });
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body:
              url === "/commands"
                ? { commandId: body.commandId, resolution: "Committed" }
                : { acknowledged: true, abandoned: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const providerRow: AttentionRow = {
      source: "TerminalProviderFailure",
      severity: "ActionRequired",
      targetWorkspaceId: ROOT_WS as never,
      dedupKey: `tpf:${WORK_ID}:2`,
      summaryRef: "The model provider could not complete this Work execution.",
      occurredAt: "2026-12-18T00:00:00.000Z",
      workId: WORK_ID as never,
      targetWorkRevision: 2,
      terminalProviderFailure: {
        kind: "TerminalProviderFailure",
        workId: WORK_ID as never,
        workRevision: 2 as never,
        occurredAt: "2026-12-18T00:00:00.000Z",
        failureCode: "ProviderUnavailable",
      },
    };
    const r1 = wrap(
      <AttentionResolutionActions
        embedded
        projectId={PROJECT_ID}
        row={providerRow}
        actor="user:local"
        token="tok-test"
        workBinding={{
          workId: WORK_ID,
          objective: "build",
          expectedWorkRevision: 2,
        }}
        onResolved={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重试当前任务" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toMatchObject({
      commandType: "RetryWorkExecution",
      payload: {
        workId: WORK_ID,
        workspaceId: ROOT_WS,
        expectedWorkRevision: 2,
      },
    });
    expect(screen.getByRole("button", { name: "取消此任务" })).toBeTruthy();
    r1.unmount();

    // VerifierOrphan without RetryVerification still offers Abandon
    const orphanRow: AttentionRow = {
      source: "VerifierOrphan",
      severity: "Attention",
      targetWorkspaceId: ROOT_WS as never,
      dedupKey: `verifier-orphan:${VER_ID}`,
      summaryRef: `open verification ${VER_ID} has no active verifier execution`,
      occurredAt: "2026-12-18T00:00:00.000Z",
      workId: WORK_ID as never,
      verificationId: VER_ID as never,
      targetWorkRevision: 2,
    };
    const r2 = wrap(
      <AttentionResolutionActions
        embedded
        projectId={PROJECT_ID}
        row={orphanRow}
        actor="user:local"
        token="tok-test"
        onResolved={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "放弃此次验证" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]?.url).toBe(
      `/api/v1/projects/${PROJECT_ID}/verifications/${VER_ID}/abandon`,
    );
    r2.unmount();

    // Deadlock offers Acknowledge
    const deadlockRow: AttentionRow = {
      source: "Deadlock",
      severity: "ActionRequired",
      targetWorkspaceId: ROOT_WS as never,
      dedupKey: "deadlock:1",
      summaryRef: "deadlock cycle [wrk_1] awaits governance",
      occurredAt: "2026-12-18T00:00:00.000Z",
    };
    wrap(
      <AttentionResolutionActions
        embedded
        projectId={PROJECT_ID}
        row={deadlockRow}
        actor="user:local"
        token="tok-test"
        onResolved={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "确认已知并清除" }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]?.url).toBe(
      `/api/v1/projects/${PROJECT_ID}/attention/acknowledge`,
    );
    expect(calls[2]?.body).toMatchObject({
      dedupKey: "deadlock:1",
      occurredAt: "2026-12-18T00:00:00.000Z",
      workspaceId: ROOT_WS,
    });
  });

  it("supports dismissing clarifications, clearing expired inline approvals, and cancelling NeedsAttention responses", async () => {
    const calls: Array<{
      readonly url: string;
      readonly body: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        calls.push({ url, body });
        if (url.includes("/views/inbox-view")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                watermark: 1,
                value: {
                  workspaceId: ROOT_WS,
                  unconsumed: [
                    {
                      entryKey: "eap:eap:prj:exe:1:0:0:a:c:i:0",
                      kind: "Governance",
                      summary: "expired shell approval",
                      watermark: 1,
                      target: {
                        kind: "ExecutableApproval",
                        approvalId: "eap:prj:exe:1:0:0:a:c:i",
                        revision: 0,
                        executionId: EXEC_ID,
                        toolName: "shell",
                        toolVersion: "1.0.0",
                        validatedArgumentsPreview: '{"command":"ls"}',
                        targetResourceSpaceIds: [],
                        capabilities: ["shell.exec"],
                        sideEffectSemantics: "NonIdempotent",
                        expiresAt: "2000-01-01T00:00:00.000Z",
                        actionDigest: "sha256:abc",
                      },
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
            body:
              url === "/commands"
                ? { commandId: body.commandId, resolution: "Committed" }
                : {
                    requestId: "clr_1",
                    workspaceId: ROOT_WS,
                    status: "Dismissed",
                    questions: [],
                    createdAt: "2026-12-18T00:00:00.000Z",
                    dismissedAt: "2026-12-18T00:01:00.000Z",
                  },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const onDismissed = vi.fn();
    const clarification: ClarificationRequestDto = {
      requestId: "clr_1",
      workspaceId: ROOT_WS,
      status: "Pending",
      createdAt: "2026-12-18T00:00:00.000Z",
      questions: [
        {
          id: "q1",
          question: "Use Redis or SQLite?",
          multiSelect: false,
          options: [{ label: "SQLite" }],
        },
      ],
    };
    const r1 = wrap(
      <ClarificationCard
        embedded
        request={clarification}
        projectId={PROJECT_ID}
        actor="user:local"
        token="tok-test"
        onAnswered={vi.fn()}
        onDismissed={onDismissed}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "跳过并关闭" }));
    await waitFor(() => expect(onDismissed).toHaveBeenCalledTimes(1));
    expect(
      calls.some((c) =>
        c.url.endsWith(`/workspaces/${ROOT_WS}/clarifications/clr_1/dismiss`),
      ),
    ).toBe(true);
    r1.unmount();

    // Expired InlineApprovalCard exposes clear button
    const r2 = wrap(
      <InlineApprovalCard
        projectId={PROJECT_ID}
        workspaceId={ROOT_WS}
        enabled
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "清除已过期审批" }),
    );
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.url === "/commands" &&
            c.body.commandType === "ResolveExecutableApproval",
        ),
      ).toBe(true),
    );
    r2.unmount();

    // ResponseStatusPanel exposes inline CancelConversationResponse
    wrap(
      <ResponseStatusPanel
        message={{
          key: "m1",
          messageId: "msg_fail_1",
          role: "human",
          body: "hello",
          occurredAt: "2026-12-18T00:00:00.000Z",
          responseStatus: {
            state: "NeedsAttention",
            revision: 1,
            reason: "ProviderError",
            canResume: true,
          },
        }}
        projectId={PROJECT_ID}
        isRoot
        actor="user:local"
        token="tok-test"
        onResumed={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "取消回复" }));
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.url === "/commands" &&
            c.body.commandType === "CancelConversationResponse",
        ),
      ).toBe(true),
    );
  });
});
