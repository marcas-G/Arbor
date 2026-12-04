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

function wrapProviders(node: React.ReactNode) {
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
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("InlineApprovalCard — formation proposal decision", () => {
  it("renders pending child workspace formation proposals (gov:fpr_...) inline above composer and submits RecordDecision", async () => {
    const proposalEntry = {
      entryKey: "gov:fpr_47fb22a7-e1ab-747f-8b22-a7e1abdf8cc6:1",
      kind: "Governance",
      summary:
        'formation proposal "backend-dev" revision 1 awaiting human decision',
      watermark: 20,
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
            body: { value: { unconsumed: [proposalEntry] }, watermark: 20 },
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

    expect(
      await screen.findByTestId("inline-proposal-decision-card"),
    ).toBeTruthy();
    expect(screen.getByText(/backend-dev/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "批准创建" }));
    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "RecordDecision",
      payload: {
        proposalId: "fpr_47fb22a7-e1ab-747f-8b22-a7e1abdf8cc6",
        expectedProposalRevision: 1,
        outcome: { _tag: "Approve" },
      },
    });
  });
});
