import type { InboxViewRes } from "@arbor/api-contracts";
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
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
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

const domainInboxFixture = (overrides?: {
  readonly initiator?: "sandbox-proxy" | "fetch";
  readonly expiresAt?: string;
  readonly entryKey?: string;
}): InboxViewRes => ({
  unconsumed: [
    {
      entryKey: overrides?.entryKey ?? "dap:dap_123:0",
      kind: "Governance",
      summary: "Outbound HTTPS access to api.partner.example:443",
      watermark: 7,
      target: {
        kind: "DomainApproval",
        approvalId: "dap_123",
        revision: 0,
        executionId: "exe_1",
        targetDomain: "api.partner.example",
        port: 443,
        initiator: overrides?.initiator ?? "sandbox-proxy",
        expiresAt: overrides?.expiresAt ?? "2099-12-20T12:05:00.000Z",
      },
    },
  ],
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe("DomainApprovalItemCard inside InlineApprovalCard (#425)", () => {
  const setupFetch = (inbox: InboxViewRes) => {
    const submitted: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/commands" || url.includes("/commands")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        submitted.push(body);
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              commandId: body.commandId,
              resolution: "Committed",
              rejection: null,
              rejectionReason: null,
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          body: { value: inbox, watermark: 7 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });
    return submitted;
  };

  it("renders target domain and submits ResolveApproval(ApproveOnce)", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const submitted = setupFetch(domainInboxFixture({ initiator: "fetch" }));

    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );

    await screen.findByText("api.partner.example:443");
    expect(screen.getByText("fetch tool")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve Once" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "ResolveApproval",
      projectId: "prj_1",
      actor: "user:local",
      payload: {
        approvalId: "dap_123",
        expectedRevision: 0,
        decision: "ApproveOnce",
        reason: null,
      },
    });
  });

  it("submits ResolveApproval(ApproveAndRemember) with duration selector", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const submitted = setupFetch(domainInboxFixture());

    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );

    await screen.findByText("api.partner.example:443");
    const select = screen.getByLabelText("Remember duration");
    fireEvent.change(select, { target: { value: "8h" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve & Remember" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    const payload = submitted[0]?.payload as Record<string, unknown>;
    expect(payload).toMatchObject({
      approvalId: "dap_123",
      expectedRevision: 0,
      decision: "ApproveAndRemember",
      reason: null,
      rememberPatternMode: "Exact",
    });
    expect(typeof payload.rememberExpiresAt).toBe("string");
    const deltaMs = Date.parse(String(payload.rememberExpiresAt)) - Date.now();
    expect(deltaMs).toBeGreaterThan(7.5 * 3_600_000);
    expect(deltaMs).toBeLessThan(8.5 * 3_600_000);
  });

  it("submits ResolveApproval(RejectWithFeedback) with optional feedback", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const submitted = setupFetch(domainInboxFixture());

    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );

    await screen.findByText("api.partner.example:443");
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    const input = screen.getByLabelText("Reason (optional)");
    fireEvent.change(input, { target: { value: "Unknown vendor host" } });
    fireEvent.click(screen.getByRole("button", { name: "Reject Directly" }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      commandType: "ResolveApproval",
      payload: {
        approvalId: "dap_123",
        expectedRevision: 0,
        decision: "RejectWithFeedback",
        reason: "Unknown vendor host",
      },
    });
  });

  it("shows expired notice and fails closed on mismatched dap: entry keys", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    setupFetch(domainInboxFixture({ expiresAt: "2020-01-01T00:00:00.000Z" }));

    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );
    await screen.findByRole("status");
    expect(screen.queryByRole("button", { name: "Approve Once" })).toBeNull();

    cleanup();
    setupFetch(domainInboxFixture({ entryKey: "dap:dap_other:0" }));
    const { container } = render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );
    await waitFor(() => {
      expect(container.textContent).toBe("");
    });
  });

  it("displays target repository clearly for proxy-layer GitReceivePack Command approvals (#430)", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    setupFetch({
      unconsumed: [
        {
          entryKey: "cap:cap_gitpush_430:0",
          kind: "Governance",
          summary: JSON.stringify({
            action: "GitReceivePack",
            targetRepo: "https://github.com/org/app.git",
            host: "github.com",
            repoPath: "/org/app.git",
            command: "git push https://github.com/org/app.git",
          }),
          watermark: 8,
        },
      ],
    });

    render(
      wrapProviders(
        <InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />,
      ),
    );
    await screen.findByText(
      /Git Push Approval · https:\/\/github\.com\/org\/app\.git/u,
    );
  });
});
