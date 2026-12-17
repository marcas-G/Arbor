import type { WorkspaceVerifyRes } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationMessage } from "../src/conversation/useConversation.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  MessageRow,
  ResponseStatusPanel,
} from "../src/pages/workspace/ConversationMessageRow.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { WorkspaceVerifyPanel } from "../src/studio/WorkspaceVerifyPanel.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const WORKSPACE_ID = "ws_01950000-0000-7000-8000-00000000c001";

const sessionValue: SessionContextValue = {
  token: "tok_verify_ui",
  actor: "user:local",
  projectId: "prj_verify_ui",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const wrap = (node: React.ReactNode) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
    },
  });
  return (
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
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Scheme B Independent Verification UI (WorkspaceVerifyPanel & Delivery Gate Badges)", () => {
  it("renders triggerKind, criteriaResults, history, and 1-click Rework CTA on Fail in WorkspaceVerifyPanel", async () => {
    const failedReport: WorkspaceVerifyRes = {
      workspaceId: WORKSPACE_ID,
      verificationId: "ver_01950000-0000-7000-8000-00000000c010",
      state: "Concluded",
      status: "Fail",
      triggerKind: "DeliveryGate",
      verificationTier: "Standard",
      changesetDigest: "sha256:abc123",
      command: "pnpm test",
      exitCode: 1,
      summaryCode: "Failed",
      mode: "agent",
      summary: "Unit tests failed in auth module.",
      output: "FAIL auth.test.ts\nExpected 200, received 401",
      changedPaths: ["src/auth.ts"],
      checkedAt: "2026-12-17T03:00:00.000Z",
      criteriaResults: [
        {
          criterionId: "auth-tests",
          requirement: "Auth tests pass without regressions",
          required: true,
          verdict: "Fail",
          evidenceRefs: ["evd_01950000-0000-7000-8000-00000000c011"],
        },
      ],
      history: [
        {
          verificationId: "ver_01950000-0000-7000-8000-00000000c010",
          state: "Concluded",
          verdict: "Fail",
          triggerKind: "DeliveryGate",
          verificationTier: "Standard",
          changesetDigest: "sha256:abc123",
          createdAt: "2026-12-17T02:59:00.000Z",
          updatedAt: "2026-12-17T03:00:00.000Z",
        },
        {
          verificationId: "ver_01950000-0000-7000-8000-00000000c009",
          state: "Concluded",
          verdict: "Pass",
          triggerKind: "HumanManual",
          verificationTier: "Fast",
          changesetDigest: "sha256:prev",
          createdAt: "2026-12-17T02:50:00.000Z",
          updatedAt: "2026-12-17T02:51:00.000Z",
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, status: 200, body: failedReport }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    );

    const dispatched: CustomEvent[] = [];
    const onInsert = (event: Event) => {
      dispatched.push(event as CustomEvent);
    };
    window.addEventListener("arbor:composer-prefill", onInsert);

    try {
      render(wrap(<WorkspaceVerifyPanel workspaceId={WORKSPACE_ID} />));

      // Wait for report to load: criteria breakdown, DeliveryGate trigger badge, history, rework CTA
      expect(
        await screen.findByText("Auth tests pass without regressions"),
      ).toBeTruthy();
      expect(
        screen.getAllByText(/交付门禁|Delivery Gate/).length,
      ).toBeGreaterThanOrEqual(2);
      expect(screen.getByText(/验证记录|Verification History/)).toBeTruthy();

      const reworkBtn = screen.getByRole("button", {
        name: /按验证失败项返工修复|Rework from Verification Failures/,
      });
      fireEvent.click(reworkBtn);

      await waitFor(() => {
        expect(dispatched).toHaveLength(1);
      });
      expect(String(dispatched[0]?.detail?.text ?? "")).toContain("auth-tests");
      expect(String(dispatched[0]?.detail?.text ?? "")).toContain(
        "FAIL auth.test.ts",
      );
    } finally {
      window.removeEventListener("arbor:composer-prefill", onInsert);
    }
  });

  it("renders clickable delivery verification badges (Pass/Fail) and live verifying state on ConversationMessageRow", () => {
    const inspectorEvents: CustomEvent[] = [];
    const onTab = (event: Event) => {
      inspectorEvents.push(event as CustomEvent);
    };
    window.addEventListener("arbor:inspector-tab", onTab);

    try {
      const passedMsg: ConversationMessage = {
        key: "a:msg_pass_1",
        role: "assistant",
        messageId: "msg_pass_1",
        body: "Implemented feature X.",
        occurredAt: "2026-12-17T03:01:00.000Z",
        verificationId: "ver_01950000-0000-7000-8000-00000000c020",
        verificationVerdict: "Pass",
      };
      const verifyingMsg: ConversationMessage = {
        key: "h:msg_verifying_1",
        role: "human",
        messageId: "msg_verifying_1",
        body: "Fix auth",
        occurredAt: "2026-12-17T03:02:00.000Z",
        responseStatus: {
          state: "Running",
          revision: 1,
          executionId: "exe_01950000-0000-7000-8000-00000000c099",
          attemptNo: 1,
          verifying: true,
          verificationReworkCount: 1,
        },
      };

      render(
        wrap(
          <div>
            <MessageRow
              message={passedMsg}
              workspaceId={WORKSPACE_ID}
              canInteract={true}
            />
            <ResponseStatusPanel
              message={verifyingMsg}
              projectId="prj_verify_ui"
              isRoot={true}
              actor="user:local"
              token="tok_verify_ui"
              onResumed={() => undefined}
            />
          </div>,
        ),
      );

      const passBadge = screen.getByTestId("delivery-verification-badge");
      fireEvent.click(passBadge);
      expect(inspectorEvents).toHaveLength(1);
      expect(inspectorEvents[0]?.detail).toMatchObject({
        tab: "verify",
        workspaceId: WORKSPACE_ID,
      });

      expect(screen.getByTestId("delivery-verification-running")).toBeTruthy();
    } finally {
      window.removeEventListener("arbor:inspector-tab", onTab);
    }
  });
});
