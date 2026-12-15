import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { forwardRef, type ReactNode, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractTransparentApprovalDetails,
  InlineApprovalCard,
} from "../src/conversation/InlineApprovalCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const scrollToIndexSpy = vi.fn();
let latestAtBottomChange: ((atBottom: boolean) => void) | undefined;

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      readonly data: ReadonlyArray<unknown>;
      readonly computeItemKey: (index: number, item: unknown) => string;
      readonly itemContent: (index: number, item: unknown) => ReactNode;
      readonly atBottomStateChange?: (atBottom: boolean) => void;
    },
    ref,
  ) {
    latestAtBottomChange = props.atBottomStateChange;
    useImperativeHandle(ref, () => ({
      scrollToIndex: scrollToIndexSpy,
    }));
    return (
      <div data-testid="virtuoso-flat">
        {props.data.map((item, index) => (
          <div key={props.computeItemKey(index, item)}>
            {props.itemContent(index, item)}
          </div>
        ))}
      </div>
    );
  }),
}));

const sessionValue: SessionContextValue = {
  token: "local",
  actor: "user:local",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const wrap = (
  ui: ReactNode,
  options?: {
    readonly client?: QueryClient;
    readonly locale?: "zh-CN" | "en";
  },
) => {
  if (options?.locale !== undefined) {
    localStorage.setItem("arbor.locale.v1", options.locale);
  }
  const client =
    options?.client ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
  return (
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <I18nProvider>
          <SessionContext.Provider value={sessionValue}>
            <StudioProvider projectScopeKey="prj_1">{ui}</StudioProvider>
          </SessionContext.Provider>
        </I18nProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
};

beforeEach(() => {
  localStorage.clear();
  scrollToIndexSpy.mockReset();
  latestAtBottomChange = undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Live dogfooding UX fixes", () => {
  it("extracts nested target.path and formats multiline edit arguments cleanly in InlineApprovalCard", async () => {
    const details = extractTransparentApprovalDetails({
      kind: "ExecutableApproval",
      approvalId: "eap_edit_1",
      revision: 0,
      executionId: "exe_edit_1",
      toolName: "edit",
      toolVersion: "2",
      validatedArgumentsPreview: JSON.stringify({
        target: { mount: "workspace", path: "src/lease.mjs" },
        oldString: "  verify(g, w) {\n    return false;\n  }",
        newString: "  release(w) {\n    return true;\n  }",
      }),
      targetResourceSpaceIds: ["filesystem"],
      capabilities: ["fs:write"],
      sideEffectSemantics: "Idempotent",
      expiresAt: "2099-01-01T00:00:00.000Z",
      actionDigest: "abc123",
    });

    expect(details.targets).toContain("src/lease.mjs");
    expect(details.command).toContain("\n");
    expect(details.command).toContain("src/lease.mjs");

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  unconsumed: [
                    {
                      entryKey: "eap:eap_edit_1:0",
                      kind: "Governance",
                      summary: "Confirm edit",
                      watermark: 1,
                      target: {
                        kind: "ExecutableApproval",
                        approvalId: "eap_edit_1",
                        revision: 0,
                        executionId: "exe_edit_1",
                        toolName: "edit",
                        toolVersion: "2",
                        validatedArgumentsPreview: JSON.stringify({
                          target: { mount: "workspace", path: "src/lease.mjs" },
                          oldString: "a\nb\nc\nd\ne\nf\ng",
                          newString: "1\n2\n3\n4\n5\n6\n7",
                        }),
                        targetResourceSpaceIds: ["filesystem"],
                        capabilities: ["fs:write"],
                        sideEffectSemantics: "Idempotent",
                        expiresAt: "2099-01-01T00:00:00.000Z",
                        actionDigest: "abc123",
                      },
                    },
                  ],
                },
                watermark: 1,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const { container } = render(
      wrap(<InlineApprovalCard projectId="prj_1" workspaceId="ws_1" />, {
        locale: "en",
      }),
    );

    const approveBtn = await screen.findByRole("button", {
      name: /Approve once/i,
    });
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    // Pre block must bound height with vertical scroll so long edit diffs never clip action buttons
    expect(pre?.className).toMatch(/max-h-/);
    expect(pre?.className).toContain("overflow-y-auto");
    // Action button bar must stay pinned inside a sticky footer bar
    const actionBar = approveBtn.parentElement;
    expect(actionBar?.className).toContain("sticky");
    expect(actionBar?.className).toContain("bottom-0");
  });

  it("keeps SideRail Settings label untruncated in English when token usage is displayed", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_1" }],
      {
        nodes: [
          {
            workspaceId: "ws_root",
            name: "Root Workspace",
            parentWorkspaceId: null,
            status: "ready",
            revision: 0,
            subtreeAttention: { actionRequired: 0, attention: 0, total: 0 },
            usageSummary: {
              tokens: 62500,
            },
          },
        ],
      },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, status: 200, body: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    render(
      wrap(
        <SideRail
          route={{ name: "workbench", projectId: "prj_1" }}
          onOpenProjects={vi.fn()}
        />,
        { client, locale: "en" },
      ),
    );

    const settingsBtn = screen.getByRole("button", { name: /^Settings$/i });
    expect(settingsBtn).toBeTruthy();
    // Token usage must be displayed cleanly without sharing the Settings button width
    expect(screen.getByText(/62\.5k used/i)).toBeTruthy();
    expect(settingsBtn.textContent).not.toContain("62.5k");
  });

  it("scrolls ConversationTab to bottom on message submit even if scrolled up, and centers mobile scroll button", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_1" }],
      {
        nodes: [
          {
            workspaceId: "ws_root",
            name: "Root Workspace",
            parentWorkspaceId: null,
            status: "ready",
            revision: 0,
            subtreeAttention: { actionRequired: 0, total: 0 },
          },
        ],
      },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/commands") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: "cmd_1", resolution: "Committed" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/views/responsibility-tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  nodes: [
                    {
                      workspaceId: "ws_root",
                      name: "Root Workspace",
                      parentWorkspaceId: null,
                      status: "ready",
                      revision: 0,
                      subtreeAttention: {
                        actionRequired: 0,
                        attention: 0,
                        total: 0,
                      },
                    },
                  ],
                },
                watermark: 2,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/views/transcript")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                value: {
                  entries: [
                    {
                      kind: "HumanConversationTurn",
                      messageId: "msg_1",
                      body: "first question",
                      occurredAt: "2026-12-15T10:00:00.000Z",
                    },
                    {
                      kind: "AssistantConversationTurn",
                      executionId: "exe_1",
                      messageId: "msg_1",
                      body: "first answer",
                      occurredAt: "2026-12-15T10:00:05.000Z",
                    },
                  ],
                },
                watermark: 2,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: { unconsumed: [] }, watermark: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrap(<ConversationTab projectId="prj_1" workspaceId="ws_root" />, {
        client,
        locale: "en",
      }),
    );

    await screen.findByText("first answer");

    // Simulate user scrolled up
    act(() => {
      latestAtBottomChange?.(false);
    });

    const scrollBtn = await screen.findByRole("button", {
      name: /scroll to bottom/i,
    });
    expect(scrollBtn.parentElement?.className).toContain("justify-center");

    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "new user prompt" } });
    fireEvent.submit(textarea.closest("form") as HTMLFormElement);

    await waitFor(() => {
      expect(scrollToIndexSpy).toHaveBeenCalled();
    });
  });
});
