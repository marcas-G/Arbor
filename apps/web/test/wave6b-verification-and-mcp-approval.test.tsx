import type { VerificationRes } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineApprovalCard } from "../src/conversation/InlineApprovalCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { VerificationView } from "../src/views/VerificationView.js";

const sessionValue: SessionContextValue = {
  token: "tok_wave6b",
  actor: "user:local",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const wrapProviders = (node: React.ReactNode) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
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
  document.documentElement.lang = "zh";
});

describe("Wave 6B VerificationView failure details & MCP inline approval", () => {
  it("renders summary and auto-expanded failure evidence logs on Fail verdicts", () => {
    const failedView: VerificationRes = {
      verificationId: "ver_1" as never,
      targetWorkRevision: 1 as never,
      verdict: "Fail",
      summary: "Unit tests failed in parser module.",
      criteriaResults: [
        {
          criterionId: "tests",
          requirement: "pnpm test exits 0",
          required: true,
          verdict: "Fail",
        },
      ],
      evidenceRefs: ["evd_1" as never],
      evidenceDetails: [
        {
          evidenceId: "evd_1" as never,
          criterionId: "tests",
          kind: "ToolObservation",
          recordedAt: "2026-12-09T01:00:00.000Z",
          toolName: "shell",
          status: "Failed",
          commandPreview: "pnpm test",
          excerpt: "FAIL parser.test.ts > expected true got false",
          truncated: false,
        },
      ],
    };

    const { container } = render(
      wrapProviders(<VerificationView view={failedView} />),
    );
    expect(
      screen.getByText("Unit tests failed in parser module."),
    ).toBeTruthy();
    expect(screen.getByText("pnpm test")).toBeTruthy();
    expect(
      screen.getByText("FAIL parser.test.ts > expected true got false"),
    ).toBeTruthy();
    const detailsEl = container.querySelector("details");
    expect(detailsEl?.hasAttribute("open")).toBe(true);
  });

  it("allows Always Allow for mcp__* executable approvals without emitting GrantPermission", async () => {
    const commandCalls: Array<Record<string, unknown>> = [];
    const approvalId = "eap_018f6a2e-0000-7000-8000-000000000777";
    const mcpEntry = {
      entryKey: `eap:${approvalId}:0`,
      kind: "Governance",
      summary: "mcp__github__create_issue awaits approval",
      watermark: 5,
      target: {
        kind: "ExecutableApproval",
        approvalId,
        revision: 0,
        executionId: "exe_1",
        toolName: "mcp__github__create_issue",
        toolVersion: "1",
        validatedArgumentsPreview: '{"title":"Wave 6B issue"}',
        targetResourceSpaceIds: ["ws:ws_1"],
        capabilities: ["mcp:write"],
        sideEffectSemantics: "Reconcilable",
        expiresAt: "2099-01-01T00:00:00.000Z",
        actionDigest: "ad_mcp_1",
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "/commands") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          commandCalls.push(parsed);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                commandId: parsed.commandId,
                resolution: "Committed",
                result: {
                  approvalId,
                  executionId: "exe_1",
                  state: "Approved",
                  revision: 1,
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
            body: {
              value: {
                workspaceId: "ws_1",
                watermark: 5,
                unconsumed: [mcpEntry],
                consumed: [],
              },
              watermark: 5,
            },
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

    const alwaysBtn = await screen.findByRole("button", {
      name: "本工作区记住此类操作",
    });
    fireEvent.click(alwaysBtn);

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "ResolveExecutableApproval",
      payload: {
        approvalId,
        expectedRevision: 0,
        decision: "Approve",
        rememberForWorkspace: true,
      },
    });
  });
});
