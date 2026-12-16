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
  approvalTitle,
  formatControlApprovalDescription,
} from "../src/commands/forms/ResolveControlApprovalForm.js";
import MarkdownCodeBlock from "../src/components/MarkdownCodeBlock.js";
import {
  extractTransparentApprovalDetails,
  InlineApprovalCard,
} from "../src/conversation/InlineApprovalCard.js";
import { I18nProvider, useI18n } from "../src/i18n/I18nProvider.js";
import { ConversationTab } from "../src/pages/workspace/ConversationTab.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { formatAttentionRowSummary } from "../src/studio/WorkspaceActivationActionBar.js";
import { WorkspaceVerifyPanel } from "../src/studio/WorkspaceVerifyPanel.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { TOKENS } from "../src/tokens.js";

const scrollToIndexSpy = vi.fn();
const scrollToSpy = vi.fn();
let latestAtBottomChange: ((atBottom: boolean) => void) | undefined;
let latestVirtuosoProps: Record<string, unknown> | undefined;

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      readonly data: ReadonlyArray<unknown>;
      readonly computeItemKey: (index: number, item: unknown) => string;
      readonly itemContent: (index: number, item: unknown) => ReactNode;
      readonly atBottomStateChange?: (atBottom: boolean) => void;
      readonly initialTopMostItemIndex?: unknown;
      readonly atBottomThreshold?: number;
    },
    ref,
  ) {
    latestVirtuosoProps = props as unknown as Record<string, unknown>;
    latestAtBottomChange = props.atBottomStateChange;
    useImperativeHandle(ref, () => ({
      scrollToIndex: scrollToIndexSpy,
      scrollTo: scrollToSpy,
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
  scrollToSpy.mockReset();
  latestAtBottomChange = undefined;
  latestVirtuosoProps = undefined;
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
      expect(scrollToIndexSpy).toHaveBeenCalledWith(
        expect.objectContaining({ index: 1, align: "end" }),
      );
    });
    // Never pass Number.MAX_SAFE_INTEGER to Virtuoso.scrollTo (causes virtual range unmount + SSE storm)
    expect(scrollToSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ top: Number.MAX_SAFE_INTEGER }),
    );
    expect(latestVirtuosoProps?.initialTopMostItemIndex).toEqual({
      index: 1,
      align: "end",
    });
    expect(latestVirtuosoProps?.atBottomThreshold).toBeGreaterThanOrEqual(96);
    expect(typeof latestVirtuosoProps?.scrollerRef).toBe("function");
    expect(typeof latestVirtuosoProps?.totalListHeightChanged).toBe("function");

    // When a real DOM scroller is bound, totalListHeightChanged snaps to exact finite maxTop (scrollHeight - clientHeight) without touching Virtuoso.scrollTo
    const mockScroller = document.createElement("div");
    Object.defineProperty(mockScroller, "scrollHeight", {
      value: 1400,
      configurable: true,
    });
    Object.defineProperty(mockScroller, "clientHeight", {
      value: 600,
      configurable: true,
    });
    mockScroller.scrollTop = 640;
    scrollToSpy.mockClear();
    scrollToIndexSpy.mockClear();
    act(() => {
      (
        latestVirtuosoProps?.scrollerRef as
          | ((el: HTMLElement | null) => void)
          | undefined
      )?.(mockScroller);
    });
    act(() => {
      (
        latestVirtuosoProps?.totalListHeightChanged as
          | ((height: number) => void)
          | undefined
      )?.(1400);
    });
    await waitFor(() => {
      expect(mockScroller.scrollTop).toBe(800);
    });
    expect(scrollToSpy).not.toHaveBeenCalled();

    // Ctrl+Shift+F opens chat search with type="text" (no duplicate native clear button) and renders an empty state on 0 matches
    fireEvent.keyDown(window, { key: "f", ctrlKey: true, shiftKey: true });
    const searchInput = await screen.findByPlaceholderText(/filter messages/i);
    expect((searchInput as HTMLInputElement).type).toBe("text");
    fireEvent.change(searchInput, { target: { value: "no-such-phrase-xyz" } });
    const emptyEl = await screen.findByTestId("conversation-search-empty");
    expect(emptyEl).toBeTruthy();
    // Clicking Close search inside empty state closes the search bar completely
    fireEvent.click(emptyEl.querySelector("button") as HTMLButtonElement);
    expect(screen.queryByPlaceholderText(/filter messages/i)).toBeNull();
  });

  it("formats truncated JSON approval previews, MergeChild control approvals, RuntimeSafetyEnvelope summaries, CJK mono fallback, and split-mode inspector state", () => {
    // 1. Truncated JSON preview still formats path + unescaped newlines
    const truncatedDetails = extractTransparentApprovalDetails({
      kind: "ExecutableApproval",
      approvalId: "eap_trunc_1",
      revision: 0,
      executionId: "exe_trunc_1",
      toolName: "write",
      toolVersion: "2",
      validatedArgumentsPreview:
        '{"target":{"mount":"workspace","path":"src/idempotency.mjs"},"content":"/**\\n * IdempotencyStore\\n */\\nexport class IdempotencyStore { ... [truncated]',
      targetResourceSpaceIds: ["filesystem"],
      capabilities: ["fs:write"],
      sideEffectSemantics: "Idempotent",
      expiresAt: "2099-01-01T00:00:00.000Z",
      actionDigest: "trunc123",
    });
    expect(truncatedDetails.targets).toContain("src/idempotency.mjs");
    expect(truncatedDetails.command).toContain("# src/idempotency.mjs\n/**\n");
    expect(truncatedDetails.command).not.toContain('{"target"');

    // 2. MergeChild control approval never duplicates raw JSON
    const mergePayload = JSON.stringify({
      action: "MergeChild",
      childWorkspaceId: "ws_child_1",
      allowOutOfScope: false,
    });
    const names = new Map([["ws_child_1", "Audit Logger Workspace"]]);
    expect(
      approvalTitle(mergePayload, undefined, {
        locale: "zh-CN",
        workspaceNames: names,
      }),
    ).toBe("合并子工作区改动 · Audit Logger Workspace");
    expect(
      formatControlApprovalDescription(mergePayload, {
        locale: "zh-CN",
        workspaceNames: names,
      }),
    ).toContain("Audit Logger Workspace");
    expect(
      formatControlApprovalDescription(mergePayload, {
        locale: "zh-CN",
        workspaceNames: names,
      }),
    ).not.toContain('{"action"');

    // 3. Monospace token puts CJK webfont ahead of generic ui-monospace to avoid tofu boxes on Linux
    const monoStack = TOKENS["--arbor-font-mono"];
    expect(monoStack.indexOf("Noto Sans SC Variable")).toBeGreaterThan(-1);
    expect(monoStack.indexOf("Noto Sans SC Variable")).toBeLessThan(
      monoStack.indexOf("ui-monospace"),
    );

    // 4. RuntimeSafetyEnvelope summary is localized in zh-CN & StudioProvider closes inspector when entering split mode
    function Harness() {
      const { t } = useI18n();
      const studio = useStudio();
      const summary = formatAttentionRowSummary(
        {
          source: "RuntimeSafetyEnvelope",
          summaryRef:
            "execution exe_123 interrupted by runtime safety envelope (RuntimeSafetyStop)",
          targetWorkspaceId: "ws_1" as never,
        },
        t,
      );
      return (
        <div>
          <span data-testid="safety-summary">{summary}</span>
          <span data-testid="inspector-open">
            {String(studio.inspectorOpen)}
          </span>
          <button type="button" onClick={() => studio.setInspectorOpen(true)}>
            open-inspector
          </button>
          <button type="button" onClick={() => studio.setStudioMode("split")}>
            enter-split
          </button>
        </div>
      );
    }

    render(wrap(<Harness />, { locale: "zh-CN" }));
    expect(screen.getByTestId("safety-summary").textContent).toContain(
      "安全边界",
    );
    fireEvent.click(screen.getByText("open-inspector"));
    expect(screen.getByTestId("inspector-open").textContent).toBe("true");
    fireEvent.click(screen.getByText("enter-split"));
    expect(screen.getByTestId("inspector-open").textContent).toBe("false");
  });

  it("renders WorkspaceVerifyPanel AI summary as formatted Markdown with code spans and lists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: "ws_1",
                status: "Pass",
                summaryCode: "Passed",
                mode: "agent",
                command: null,
                exitCode: 0,
                summary:
                  "All checks passed:\n\n1. Syntax: `node --check src/idempotency.mjs`\n2. Tests: `node --test` (8/8 pass)",
                output: "ok",
                changedPaths: ["src/idempotency.mjs"],
                checkedAt: "2026-12-16T02:32:48.759Z",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const { container } = render(
      wrap(<WorkspaceVerifyPanel workspaceId="ws_1" />, { locale: "en" }),
    );

    const resultEl = await screen.findByTestId("workspace-verify-result");
    expect(resultEl.querySelector("ol")).not.toBeNull();
    const inlineCodes = Array.from(container.querySelectorAll("code")).map(
      (node) => node.textContent,
    );
    expect(inlineCodes).toContain("node --check src/idempotency.mjs");
    expect(inlineCodes).toContain("node --test");

    // Fenced code blocks apply font-mono directly to <code> so browser UA monospace never strips CJK fonts
    const codeBlock = render(
      wrap(
        <MarkdownCodeBlock
          language="bash"
          code="node --test test/audit.test.mjs  # 全量通过"
        />,
        { locale: "zh-CN" },
      ),
    );
    const fencedCode = codeBlock.container.querySelector("pre > code");
    expect(fencedCode).not.toBeNull();
    expect(fencedCode?.className).toContain("font-mono");
  });
});
