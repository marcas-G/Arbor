import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { ResponseStatusPanel } from "../src/pages/workspace/ConversationMessageRow.js";
import { SelfHealingBlockCard } from "../src/problems/SelfHealingBlockCard.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { WorkspaceFileBrowser } from "../src/views/WorkspaceFileBrowser.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Round 3 Web UI defect regressions", () => {
  it("resets WorkspaceFileBrowser state on workspaceId change and downloads with Bearer auth", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/files/tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                entries: [
                  {
                    name: "notes.txt",
                    relativePath: "notes.txt",
                    kind: "file",
                    byteSize: 5,
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/files/read")) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                workspaceId: "ws_a",
                path: "notes.txt",
                mediaType: "text/plain; charset=utf-8",
                byteSize: 5,
                truncated: false,
                encoding: "utf8",
                content: "alpha",
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/files/archive")) {
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      });
    vi.stubGlobal("fetch", fetchMock);
    const createObjectUrl = vi.fn(() => "blob:mock-archive");
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectUrl,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectUrl,
      configurable: true,
    });

    const { rerender } = render(
      <I18nProvider>
        <WorkspaceFileBrowser workspaceId="ws_a" token="tok_secret" />
      </I18nProvider>,
    );

    const fileBtn = await screen.findByText("notes.txt");
    fireEvent.click(fileBtn);
    await waitFor(() => expect(screen.getByText("alpha")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /打包下载|Archive/u }));
    await waitFor(() => {
      const archiveCall = fetchMock.mock.calls.find(([u]) =>
        String(u).includes("/files/archive"),
      );
      expect(archiveCall).toBeTruthy();
      expect(
        (archiveCall?.[1]?.headers as Record<string, string>)?.Authorization,
      ).toBe("Bearer tok_secret");
      expect(revokeObjectUrl).toHaveBeenCalledWith("blob:mock-archive");
    });

    rerender(
      <I18nProvider>
        <WorkspaceFileBrowser workspaceId="ws_b" token="tok_secret" />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.queryByText("alpha")).toBeNull());
  });

  it("constructs a non-undefined Problem fallback when SelfHealingBlockCard reprobe gets non-JSON 401", async () => {
    const reportUnauthenticated = vi.fn();
    const session: SessionContextValue = {
      token: "tok_test",
      actor: "user:local",
      projectId: "prj_1",
      unauthenticatedProblem: null,
      setSession: () => undefined,
      clearSession: () => undefined,
      setProjectId: () => undefined,
      reportUnauthenticated,
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("Unauthorized", { status: 401 })),
    );

    render(
      <I18nProvider>
        <SessionContext.Provider value={session}>
          <SelfHealingBlockCard
            scenario={{ kind: "sandbox-missing" }}
            projectId="prj_1"
            workspaceId="ws_1"
          />
        </SessionContext.Provider>
      </I18nProvider>,
    );

    const button = screen.getByRole("button", {
      name: /重新检测沙箱环境/u,
    });
    fireEvent.click(button);
    await waitFor(() => {
      expect(reportUnauthenticated).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "auth/unauthenticated",
          category: "unauthenticated",
          retryDisposition: "non-retryable",
        }),
      );
    });
  });

  it("renders readable English timeout phase labels instead of snake_case codes", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const session: SessionContextValue = {
      token: "tok_test",
      actor: "user:local",
      projectId: "prj_1",
      unauthenticatedProblem: null,
      setSession: () => undefined,
      clearSession: () => undefined,
      setProjectId: () => undefined,
      reportUnauthenticated: () => undefined,
    };
    render(
      <I18nProvider>
        <SessionContext.Provider value={session}>
          <ResponseStatusPanel
            projectId="prj_1"
            isRoot
            actor="user:local"
            token="tok"
            onResumed={() => undefined}
            message={{
              key: "msg_1",
              role: "human",
              messageId: "msg_1",
              body: "hi",
              occurredAt: "2026-12-08T00:00:00Z",
              responseStatus: {
                state: "RetryScheduled",
                revision: 1,
                nextEligibleAt: "2026-12-08T00:01:00Z",
                safeReason: "Provider timeout",
                diagnostic: {
                  providerErrorKind: "Timeout",
                  timeoutPhase: "FirstEventTimeout",
                },
              },
            }}
          />
        </SessionContext.Provider>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Details/i }));
    expect(await screen.findByText(/First-byte timeout/)).toBeTruthy();
    expect(screen.queryByText(/first_byte_timeout/)).toBeNull();
  });
});
