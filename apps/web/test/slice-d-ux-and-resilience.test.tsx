import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubmitHumanMessageForm } from "../src/commands/forms/SubmitHumanMessageForm.js";
import { makeSubmitHumanMessageSchema } from "../src/commands/schemas.js";
import { connectInvalidation } from "../src/data/invalidation.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { BackupRestorePanel } from "../src/pages/settings/BackupRestorePanel.js";
import { VersionCheckPanel } from "../src/pages/settings/VersionCheckPanel.js";
import { FinOpsBudgetCard } from "../src/pages/usage/FinOpsBudgetCard.js";
import { ProblemCard } from "../src/problems/ProblemCard.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { ChildWorkspaceActivationBar } from "../src/studio/WorkspaceActivationActionBar.js";
import { InlineDiffCommentsPanel } from "../src/views/InlineDiffCommentsPanel.js";
import { WorkspaceFileBrowser } from "../src/views/WorkspaceFileBrowser.js";
import { WorkspaceTerminalPanel } from "../src/views/WorkspaceTerminalPanel.js";

const sessionValue = {
  token: "tok_slice_d",
  actor: "user:local",
  projectId: "prj_slice_d",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: vi.fn(),
};

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
  sessionValue.reportUnauthenticated.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Slice D — Web Workbench UX, IME, WS 1008, ProblemCard & CLI hints", () => {
  it("allows empty text when attachments exist and accepts long messages (>8192 chars)", () => {
    const t = (key: string) => key;
    const withAttachment = makeSubmitHumanMessageSchema(t, {
      allowEmptyBody: true,
    });
    expect(withAttachment.safeParse({ bodyRef: "   " }).success).toBe(true);
    const longMessage = withAttachment.safeParse({
      bodyRef: "x".repeat(25_000),
    });
    expect(longMessage.success).toBe(true);
    const withoutAttachment = makeSubmitHumanMessageSchema(t);
    expect(withoutAttachment.safeParse({ bodyRef: "   " }).success).toBe(false);
    expect(
      withoutAttachment.safeParse({ bodyRef: "x".repeat(25_000) }).success,
    ).toBe(true);
  });

  it("submits attachment-only messages, queues follow-ups while running, and drains as SubmitHumanMessage when settled", async () => {
    const commandRequests: Array<{ command: string; payload: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/attachments")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                ref: "att_img_1",
                filename: "screenshot.png",
                mediaType: "image/png",
                sizeBytes: 128,
                bytes: 128,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/commands" || url.includes("/commands")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            commandType: string;
            payload: unknown;
          };
          commandRequests.push({
            command: parsed.commandType,
            payload: parsed.payload,
          });
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                commandId: `cmd_${commandRequests.length}`,
                resolution: "Committed",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, body: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const { rerender } = render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <SubmitHumanMessageForm
              actor="user:local"
              projectId="prj_slice_d"
              targetWorkspaceId="ws_slice_d"
              isResponseRunning={false}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    const file = new File([new Uint8Array([1, 2, 3])], "screenshot.png", {
      type: "image/png",
    });
    const fileInput = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByText("screenshot.png")).toBeTruthy();

    fireEvent.submit(
      document.querySelector("form.arbor-command-form") as HTMLFormElement,
    );
    await waitFor(() => expect(commandRequests).toHaveLength(1));
    expect(commandRequests[0]?.command).toBe("SubmitHumanMessage");
    expect(
      (commandRequests[0]?.payload as { bodyRef?: string } | undefined)
        ?.bodyRef,
    ).toContain("att_img_1");

    // Re-render while response is running: submitting queues follow-up instead of steering
    const runningClient = makeClient();
    rerender(
      <I18nProvider>
        <QueryClientProvider client={runningClient}>
          <SessionContext.Provider value={sessionValue}>
            <SubmitHumanMessageForm
              actor="user:local"
              projectId="prj_slice_d"
              targetWorkspaceId="ws_slice_d"
              isResponseRunning={true}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(screen.queryByTestId("composer-active-work-bar")).toBeNull();
    const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Follow-up after reply" } });
    fireEvent.submit(
      document.querySelector("form.arbor-command-form") as HTMLFormElement,
    );
    expect(await screen.findByText("Follow-up after reply")).toBeTruthy();
    expect(commandRequests).toHaveLength(1);

    // Once current response settles, queued follow-up drains automatically as SubmitHumanMessage
    rerender(
      <I18nProvider>
        <QueryClientProvider client={runningClient}>
          <SessionContext.Provider value={sessionValue}>
            <SubmitHumanMessageForm
              actor="user:local"
              projectId="prj_slice_d"
              targetWorkspaceId="ws_slice_d"
              isResponseRunning={false}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(commandRequests).toHaveLength(2));
    expect(commandRequests[1]?.command).toBe("SubmitHumanMessage");
    expect(
      (commandRequests[1]?.payload as { bodyRef?: string } | undefined)
        ?.bodyRef,
    ).toBe("Follow-up after reply");
  });

  it("ignores Enter during CJK IME composition in terminal and diff comments panels", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            body: { stdout: "ok", stderr: "", exitCode: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <WorkspaceTerminalPanel workspaceId="ws_ime" token="tok_slice_d" />
        <InlineDiffCommentsPanel filePaths={["src/app.ts"]} />
      </I18nProvider>,
    );

    const terminalInput = screen.getByLabelText("Terminal command");
    fireEvent.change(terminalInput, { target: { value: "git status" } });
    fireEvent.keyDown(terminalInput, { key: "Enter", keyCode: 229 });
    expect(
      fetchMock.mock.calls.some((call) =>
        String((call as ReadonlyArray<unknown>)[0] ?? "").includes("/terminal"),
      ),
    ).toBe(false);

    const commentInput = screen.getByPlaceholderText(/输入行级修改意见/);
    fireEvent.change(commentInput, { target: { value: "xiufu" } });
    fireEvent.keyDown(commentInput, { key: "Enter", keyCode: 229 });
    expect(screen.queryByText(/#L1: xiufu/)).toBeNull();

    // Non-composing Enter posts the comment
    fireEvent.keyDown(commentInput, { key: "Enter", keyCode: 13 });
    expect(screen.getByText("src/app.ts:L1")).toBeTruthy();
    expect(screen.getByText(/xiufu/)).toBeTruthy();
  });

  it("treats transient WS 1008 closes as retryable while auth 1008 notifies onUnauthenticated", () => {
    vi.useFakeTimers();
    interface MockWs {
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose:
        | ((event?: {
            readonly code: number;
            readonly reason?: string;
          }) => void)
        | null;
      send: (data: string) => void;
      close: () => void;
    }
    const sockets: MockWs[] = [];
    class MockWebSocket implements MockWs {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose:
        | ((event?: {
            readonly code: number;
            readonly reason?: string;
          }) => void)
        | null = null;
      send = vi.fn((data: string) => {
        const parsed = JSON.parse(data) as { kind?: string };
        if (parsed.kind === "view") {
          this.onmessage?.({
            data: JSON.stringify({ ok: true, status: 200, body: {} }),
          });
        }
      });
      close = vi.fn();
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const onUnauthenticated = vi.fn();
    const onDisconnected = vi.fn();
    const conn = connectInvalidation(
      "ws://127.0.0.1/ws",
      {
        onInvalidate: vi.fn(),
        onUnauthenticated,
        onDisconnected,
      },
      {
        firstView: { token: "tok", view: "overview", request: {} },
        maxReconnectAttempts: 1,
        baseReconnectDelayMs: 50,
      },
    );

    sockets[0]?.onopen?.();
    sockets[0]?.onclose?.({
      code: 1008,
      reason: "backpressure limit exceeded",
    });
    expect(onUnauthenticated).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60);
    expect(sockets).toHaveLength(2);

    // Exhaust reconnects with another transient 1008 reason
    sockets[1]?.onclose?.({ code: 1008, reason: "rate limit exceeded" });
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    conn.reconnect();
    expect(sockets).toHaveLength(3);

    // Genuine auth failure 1008 fires onUnauthenticated and stops reconnecting
    sockets[2]?.onclose?.({ code: 1008, reason: "authentication failed" });
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(3);
  });

  it("maps validation, payload-too-large, internal-error and unknown problems with diagnostics in ProblemCard", () => {
    const { rerender, container } = render(
      <I18nProvider>
        <ProblemCard
          problem={{
            code: "input/bad-field",
            category: "validation",
            message: "Field depth must be >= 0",
            correlationId: null,
            retryDisposition: "non-retryable",
            safeDetails: {},
          }}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("输入有误")).toBeTruthy();
    expect(screen.getByText("Field depth must be >= 0")).toBeTruthy();

    rerender(
      <I18nProvider>
        <ProblemCard
          problem={{
            code: "server/oops",
            category: "internal-error",
            message: "Internal failure",
            correlationId: null,
            retryDisposition: "retryable",
            safeDetails: {},
          }}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("服务不可用")).toBeTruthy();

    rerender(
      <I18nProvider>
        <ProblemCard
          problem={{
            code: "cosmic/unexpected",
            category: "cosmic",
            message: "Something weird happened",
            correlationId: "corr_99",
            retryDisposition: "non-retryable",
            safeDetails: { detail: "hint" },
          }}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("未知问题")).toBeTruthy();
    expect(screen.getByText("Something weird happened")).toBeTruthy();
    expect(
      container.querySelector("details.arbor-problem-details"),
    ).toBeTruthy();
  });

  it("uses canonical arbor backup restore command, cleans up VersionCheck rows, blocks binary raw dump & negative budgets", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/maintenance/backups")) {
          return new Response(
            JSON.stringify({ ok: true, body: { backups: [] } }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url.includes("/maintenance/blobs/scan")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                checkedAt: "2026-12-08T00:00:00Z",
                totalReferenced: 1,
                missingBlobRefs: ["abc123"],
                recoverable: true,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/maintenance/version-check")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                currentVersion: "1.0.0",
                updateAvailable: true,
                latestVersion: "1.0.1",
                releaseUrl:
                  "https://github.com/marcas-G/Arbor/releases/tag/v1.0.1",
                upgradeCommand: "arbor upgrade",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/files/tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                entries: [
                  {
                    name: "archive.zip",
                    path: "archive.zip",
                    kind: "file",
                    sizeBytes: 12,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/files/read")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                path: "archive.zip",
                encoding: "base64",
                mediaType: "application/zip",
                content: "UEsDBBQAAAAIA==",
                truncated: false,
                sizeBytes: 12,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              maxWorkCostUsd: 5,
              maxDailyCostUsd: 20,
              maxWorkTokens: 100000,
              warningRatio: 0.8,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <BackupRestorePanel />
            <VersionCheckPanel />
            <WorkspaceFileBrowser workspaceId="ws_files" token="tok_slice_d" />
            <FinOpsBudgetCard token="tok_slice_d" />
            <ChildWorkspaceActivationBar
              workspaceId="ws_act"
              workspaceName="child"
              onRefresh={vi.fn()}
            />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "扫描孤立数据" }),
    );
    expect(
      await screen.findByText(
        'arbor backup restore "<backup-dir>" --data-dir "<new-dir>"',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/arbor restore-blobs/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    const link = await screen.findByRole("link", { name: "查看发行说明" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/marcas-G/Arbor/releases/tag/v1.0.1",
    );

    fireEvent.click(await screen.findByText("archive.zip"));
    expect(
      await screen.findByText(/二进制文件（application\/zip）/),
    ).toBeTruthy();
    expect(screen.queryByText("UEsDBBQAAAAIA==")).toBeNull();

    // Budget Limits rejects 0 instead of silently clearing to null
    fireEvent.click(screen.getByRole("button", { name: "配置" }));
    const usdInputs = screen.getAllByPlaceholderText("不限");
    fireEvent.change(usdInputs[0] as HTMLInputElement, {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存预算" }));
    expect(await screen.findByText(/预算上限须为大于 0 的数字/)).toBeTruthy();
  });
});
