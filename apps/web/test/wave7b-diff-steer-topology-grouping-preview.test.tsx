import type { TreeViewNode } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerAttachmentChips } from "../src/commands/forms/ComposerMediaToolbar.js";
import { InlineToolActivityCard } from "../src/conversation/InlineToolActivityCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioProvider, useStudio } from "../src/studio/StudioContext.js";
import { StudioInspector } from "../src/studio/StudioInspector.js";
import { StudioTopologyCanvas } from "../src/studio/StudioTopologyCanvas.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { WorkDiffReviewPanel } from "../src/views/WorkDiffReviewPanel.js";
import { treeTypical } from "./fixtures/views.js";

const sessionValue: SessionContextValue = {
  token: "tok_wave7b",
  actor: "user:local",
  projectId: "prj_studio",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const wrap = (node: React.ReactNode) => {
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

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Wave 7B — Diff line-click -> SteerWork, Split/Topology/Dual-Axis, Tool Grouping & Image Preview", () => {
  it("clicks a diff line in WorkDiffReviewPanel, adds comment, and dispatches SteerWork guidance", async () => {
    const onSteerGuidance = vi.fn(async () => true);
    render(
      wrap(
        <WorkDiffReviewPanel
          diffFiles={[
            {
              path: "src/app.ts",
              status: "Modified",
              oldContent: "const x = 1;\n",
              newContent: "const x = 1;\nconst y = 2;\n",
            },
          ]}
          onSteerGuidance={onSteerGuidance}
        />,
      ),
    );

    const lineBtn = screen.getByRole("button", { name: "在第 2 行添加批注" });
    fireEvent.click(lineBtn);

    const input = screen.getByPlaceholderText("输入行级修改意见...");
    fireEvent.change(input, { target: { value: "Extract y into config" } });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    expect(screen.getByText(/src\/app\.ts:L2/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "发送为纠偏指令" }));
    await waitFor(() =>
      expect(onSteerGuidance).toHaveBeenCalledWith(
        "- src/app.ts#L2: Extract y into config",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText(/src\/app\.ts:L2/)).toBeNull(),
    );
  });

  it("StudioInspector displays Dual-Axis Authority on Overview and submits SteerWork from inline diff comments", async () => {
    const node = treeTypical.nodes[0] as TreeViewNode;
    const submittedCommands: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/commands")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          submittedCommands.push(parsed);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                commandId: parsed.commandId,
                resolution: "Committed",
                result: { workRevision: 2 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/permission-mode")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                workspaceId: node.workspaceId,
                permissionMode: "Ask",
                effectiveMode: "Ask",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                files: [
                  {
                    path: "src/index.ts",
                    status: "Modified",
                    unifiedDiff:
                      "--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,1 +1,2 @@\n export const ok = true;\n+export const v = 2;\n",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const value = url.includes("work-detail")
          ? {
              workId: node.currentWork?.workId,
              projectId: "prj_studio",
              workspaceId: node.workspaceId,
              objective: node.currentWork?.objective,
              why: "why",
              completionExpectation: "done",
              lifecycle: "Open",
              revision: node.currentWork?.revision ?? 1,
            }
          : url.includes("workspace-detail")
            ? {
                workspaceId: node.workspaceId,
                name: node.name,
                status: node.status,
                responsibility: {
                  purpose: "Platform root",
                  boundarySummary: "src/**",
                },
                permissionMode: "Ask",
                permissionCeiling: "Bypass",
                sandboxCeiling: "WorkspaceWrite",
                isolationRoot: "ProjectRootDirect",
                workspaceSandboxAuthorization: {
                  workspacePolicyRevision: 1,
                  current: {
                    state: "Granted",
                    profile: "WorkspaceWrite",
                    networkPolicy: { mode: "Disabled" },
                  },
                },
                boundary: {
                  basisResponsibilityRevision: 1,
                  addresses: [],
                },
                pendingWorks: [],
                dependencies: [],
                inboxUnconsumed: [],
                auditTimeline: [],
              }
            : url.includes("verification")
              ? { criteriaResults: [], evidenceRefs: [] }
              : { rows: [] };
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      wrap(
        <StudioInspector
          projectId="prj_studio"
          node={node}
          onClose={vi.fn()}
        />,
      ),
    );

    const lineBtn = await screen.findByRole("button", {
      name: "在第 2 行添加批注",
    });
    fireEvent.click(lineBtn);
    fireEvent.change(screen.getByPlaceholderText("输入行级修改意见..."), {
      target: { value: "Use strict type" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    fireEvent.click(screen.getByRole("button", { name: "发送为纠偏指令" }));

    await waitFor(() =>
      expect(submittedCommands.some((c) => c.commandType === "SteerWork")).toBe(
        true,
      ),
    );
    expect(
      await screen.findByText("行级评审意见已投递为任务纠偏指令。"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "概览" }));
    const authCard = await screen.findByTestId("inspector-dual-axis-authority");
    expect(authCard.textContent).toContain("WorkspaceWrite");
    expect(authCard.textContent).toContain("已禁用");
    expect(authCard.textContent).toContain("Ask");
    expect(authCard.textContent).toContain("ProjectRootDirect");
  });

  it("groups 3+ consecutive completed same-name tool calls in InlineToolActivityCard while keeping running/errors separate", () => {
    render(
      wrap(
        <InlineToolActivityCard
          reasoningSummaries={[]}
          toolEvents={[
            {
              toolName: "read",
              status: "done",
              summary: "a.ts",
              durationMs: 5,
            },
            {
              toolName: "read",
              status: "done",
              summary: "b.ts",
              durationMs: 6,
            },
            {
              toolName: "read",
              status: "done",
              summary: "c.ts",
              durationMs: 9,
            },
            {
              toolName: "shell",
              status: "error",
              summary: "pnpm test",
              durationMs: 50,
            },
          ]}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("read × 3 次")).toBeTruthy();
    expect(screen.getByText("shell")).toBeTruthy();
  });

  it("opens Radix image preview dialog when clicking an image attachment thumbnail", async () => {
    render(
      wrap(
        <ComposerAttachmentChips
          attachments={[
            {
              ref: "att_1",
              filename: "diagram.png",
              mediaType: "image/png",
              byteSize: 2048,
              previewDataUrl: "data:image/png;base64,AA==",
            },
          ]}
          onRemoveAttachment={vi.fn()}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "预览 diagram.png" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("diagram.png");
    expect(dialog.textContent).toContain("image/png");
  });

  it("supports Split mode (Ctrl+4), LR/TB orientation toggle, running count, and Steer button in StudioTopologyCanvas", () => {
    const onSelect = vi.fn();
    const onSteer = vi.fn();

    function ModeProbe() {
      const studio = useStudio();
      return <span data-testid="mode-7b">{studio.studioMode}</span>;
    }

    render(
      wrap(
        <StudioProvider projectScopeKey="prj_studio">
          <ModeProbe />
          <StudioTopologyCanvas
            nodes={treeTypical.nodes}
            selectedWorkspaceId={null}
            onSelectWorkspace={onSelect}
            onDiveWorkspace={vi.fn()}
            onSteerWorkspace={onSteer}
          />
        </StudioProvider>,
      ),
    );

    fireEvent.keyDown(window, { key: "4", ctrlKey: true });
    expect(screen.getByTestId("mode-7b").textContent).toBe("split");

    expect(screen.getByText(/\/3 运行中/)).toBeTruthy();
    const steerBtns = screen.getAllByRole("button", { name: "纠偏" });
    expect(steerBtns.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(steerBtns[0] as HTMLElement);
    expect(onSteer).toHaveBeenCalledTimes(1);

    const layoutBtn = screen.getByRole("button", { name: "纵向" });
    fireEvent.click(layoutBtn);
    expect(screen.getByRole("button", { name: "横向" })).toBeTruthy();
  });
});
