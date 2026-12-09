import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSlashCommandDispatch } from "../src/commands/forms/ComposerFloatingAccessories.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const sessionValue = {
  token: "tok_slice_b",
  actor: "user:local",
  projectId: "prj_slice_b",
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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Slice B — Real settings navigation & localized session action banners", () => {
  it("exposes wired MCP & Extensions and Memory & Automation sections in StudioSettingsModal", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, body: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioSettingsModal
                open={true}
                onOpenChange={vi.fn()}
                projectId="prj_slice_b"
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(screen.getByText("模型")).toBeTruthy();
    expect(screen.getByText("通用")).toBeTruthy();
    expect(screen.getByText("权限")).toBeTruthy();
    expect(screen.getByText("MCP 与扩展")).toBeTruthy();
    expect(screen.getByText("记忆与自动化")).toBeTruthy();
    expect(screen.getByText("数据与版本")).toBeTruthy();
  });

  it("renders localized Chinese banners for /clear and /compact instead of raw English backend summary", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action: "clear" | "compact";
          focusHint?: string;
        };
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              ok: true,
              workspaceId: "ws_slice_b",
              action: body.action,
              checkpointRef: "chk_1",
              newEpoch: body.action === "clear" ? 2 : 3,
              ...(body.focusHint ? { focusHint: body.focusHint } : {}),
              summary: "RAW ENGLISH BACKEND SUMMARY",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const clearRes = await resolveSlashCommandDispatch({
      rawText: "/clear",
      customizations: null,
      targetWorkspaceId: "ws_slice_b",
      token: "tok_slice_b",
      locale: "zh-CN",
    });
    expect(clearRes.kind).toBe("banner");
    if (clearRes.kind === "banner") {
      expect(clearRes.message).toContain("第 #2 轮新对话上下文");
      expect(clearRes.message).not.toContain("RAW ENGLISH BACKEND SUMMARY");
    }

    const compactRes = await resolveSlashCommandDispatch({
      rawText: "/compact auth flow",
      customizations: null,
      targetWorkspaceId: "ws_slice_b",
      token: "tok_slice_b",
      locale: "zh-CN",
    });
    expect(compactRes.kind).toBe("banner");
    if (compactRes.kind === "banner") {
      expect(compactRes.message).toContain("第 #3 轮");
      expect(compactRes.message).toContain("auth flow");
      expect(compactRes.message).not.toContain("RAW ENGLISH BACKEND SUMMARY");
    }
  });
});
