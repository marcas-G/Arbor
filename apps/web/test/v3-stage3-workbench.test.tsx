import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SemanticCpuToolCard } from "../src/conversation/SemanticCpuToolCard.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { DreamingPolicySection } from "../src/pages/settings/DreamingPolicySection.js";
import { SessionProvider } from "../src/session/SessionContext.js";
import { deriveWorkspaceDotState } from "../src/studio/StudioStatusDot.js";
import { WorkspaceMemoryPanel } from "../src/studio/WorkspaceMemoryPanel.js";

const wrap = (ui: ReactNode) => {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <I18nProvider>
      <SessionProvider>
        <QueryClientProvider client={client}>{ui}</QueryClientProvider>
      </SessionProvider>
    </I18nProvider>,
  );
};

describe("Arbor v3.0 Stage 3 Web Workbench UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders SemanticCpuToolCard for dispatch_executor and expands clickable .blobs preview", async () => {
    const blobId = "a".repeat(64);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          body: {
            blobId,
            byteLength: 28,
            truncated: false,
            encoding: "utf-8",
            content: "PASS 12/12 unit tests green\n",
          },
        }),
        { status: 200 },
      ),
    );

    wrap(
      <SemanticCpuToolCard
        event={{
          toolName: "dispatch_executor",
          status: "done",
          argumentsPreview: JSON.stringify({
            mode: "WarmMain",
            goal: "Update auth middleware and run tests",
          }),
          resultPreview: JSON.stringify({
            mode: "WarmMain",
            status: "OK",
            summary: "Updated auth.ts and verified all 12 tests pass.",
            effectiveChanges: [{ path: "src/auth.ts", action: "modified" }],
            verifiedFacts: ["pnpm test: 12/12 passed"],
            avoidanceMemo: "Avoid mutating token header directly",
            flushedDirtyTrace: true,
            blobRefs: [{ blobId, label: "test-run.log" }],
            metrics: { toolCalls: 3, executorTurns: 2 },
          }),
        }}
      />,
    );

    expect(screen.getByTestId("semantic-cpu-executor-card")).toBeTruthy();
    expect(screen.getByText("步骤执行")).toBeTruthy();
    expect(screen.getByText("src/auth.ts")).toBeTruthy();
    expect(screen.getByText("pnpm test: 12/12 passed")).toBeTruthy();
    expect(screen.getByText("已清理试错轨迹")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看原文" }));
    await waitFor(() =>
      expect(screen.getByText(/PASS 12\/12 unit tests green/)).toBeTruthy(),
    );
  });

  it("loads WorkspaceMemoryPanel, saves MEMORY.md, creates a topic, and triggers manual Dreaming", async () => {
    let indexMarkdown = "# Workspace Index\n- Initial note";
    const topics: Array<{
      slug: string;
      byteLength: number;
      updatedAt: string;
    }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              workspaceId: "ws_1",
              frontierEpoch: 2,
              indexMarkdown,
              indexLineCount: indexMarkdown.split("\n").length,
              indexByteLength: indexMarkdown.length,
              indexTruncated: false,
              topics,
              activeWorkingNotes: [
                {
                  key: "plan_outline",
                  version: 1,
                  valueMode: "INLINE",
                  preview: "Step 1 -> Step 2",
                  blobId: null,
                  updatedAt: "2026-12-16T12:00:00Z",
                },
              ],
              latestDreamRun: null,
              dreamingPolicy: {
                enabled: false,
                minIdleMinutes: 30,
                maxDailyAutoRunsPerWorkspace: 2,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/memory/index") && method === "PUT") {
        const parsed = JSON.parse(String(init?.body)) as { markdown: string };
        indexMarkdown = parsed.markdown;
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              workspaceId: "ws_1",
              frontierEpoch: 2,
              indexMarkdown,
              indexLineCount: indexMarkdown.split("\n").length,
              indexByteLength: indexMarkdown.length,
              indexTruncated: false,
              topics,
              activeWorkingNotes: [],
              latestDreamRun: null,
              dreamingPolicy: {
                enabled: false,
                minIdleMinutes: 30,
                maxDailyAutoRunsPerWorkspace: 2,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/memory/topics/api-notes") && method === "PUT") {
        topics.push({
          slug: "api-notes",
          byteLength: 16,
          updatedAt: "2026-12-16T12:01:00Z",
        });
        return new Response(
          JSON.stringify({ ok: true, body: { saved: true } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/memory/dream") && method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              executed: true,
              dreamRunId: "drm_1",
              summary: "已整合 2 条核心约定",
              topicsUpdated: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    wrap(<WorkspaceMemoryPanel workspaceId="ws_1" token="local" />);

    const editor = (await screen.findByTestId(
      "workspace-memory-index-editor",
    )) as HTMLTextAreaElement;
    expect(editor.value).toContain("Initial note");
    expect(screen.getByText("plan_outline")).toBeTruthy();

    fireEvent.change(editor, {
      target: { value: "# Updated Index\n- New convention" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(screen.getByText("已保存")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("新建主题"), {
      target: { value: "api-notes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "新建主题" }));
    await waitFor(() => expect(screen.getByText("api-notes.md")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "立即整理记忆" }));
    await waitFor(() =>
      expect(screen.getByText("已整合 2 条核心约定")).toBeTruthy(),
    );
  });

  it("saves DreamingPolicySection guardrails and keeps waitingExternal calm (non-alert)", async () => {
    const savedBodies: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "PUT") {
        const parsed = JSON.parse(String(init.body));
        savedBodies.push(parsed);
        return new Response(
          JSON.stringify({ ok: true, body: { policy: parsed } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          body: {
            policy: {
              enabled: false,
              minIdleMinutes: 30,
              maxDailyAutoRunsPerWorkspace: 2,
            },
          },
        }),
        { status: 200 },
      );
    });

    wrap(<DreamingPolicySection token="local" />);
    const checkbox = (await screen.findByLabelText(
      "启用空闲自动整理记忆",
    )) as HTMLInputElement;
    const saveBtn = screen.getByRole("button", { name: "保存整理策略" });
    // Default disabled state (INV-10): unchecked and save button clean/disabled
    await waitFor(() => expect(checkbox.checked).toBe(false));
    expect(saveBtn.hasAttribute("disabled")).toBe(true);

    // Explicit opt-in by the user enables save and persists enabled: true
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(screen.getByText("已保存整理策略")).toBeTruthy(),
    );
    expect(savedBodies[0]).toMatchObject({ enabled: true, minIdleMinutes: 30 });

    // Calm non-alert dot state for SUSPENDED_WAIT_EXTERNAL
    expect(
      deriveWorkspaceDotState({
        status: "idle",
        activeExecutionPresent: false,
        waitingExternal: true,
        actionRequired: 0,
        attention: 0,
      }),
    ).toBe("waiting-external");
  });
});
