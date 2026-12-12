import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentPreferencesDto,
  fetchAgentPreferences,
  MAX_GLOBAL_INSTRUCTIONS_CHARS,
  updateAgentPreferences,
} from "../src/api/agentPreferences.js";
import { I18nProvider, useI18n } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY, type Locale } from "../src/i18n/types.js";
import { useSyncAgentUiLocale } from "../src/i18n/useSyncAgentUiLocale.js";
import { AgentPreferencesSection } from "../src/pages/settings/AgentPreferencesSection.js";
import { SettingsPage } from "../src/pages/settings/SettingsPage.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

const ENDPOINT = "/api/v1/settings/agent-preferences";

const makeDto = (
  overrides: Partial<AgentPreferencesDto> = {},
): AgentPreferencesDto => ({
  responseLanguage: "follow-ui",
  uiLocale: "zh-CN",
  effectiveLanguage: "zh-CN",
  globalInstructions: "",
  updatedAt: "2026-12-12T18:00:00.000Z",
  ...overrides,
});

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const envelopeOk = (dto: AgentPreferencesDto): Response =>
  jsonResponse(200, { ok: true, status: 200, body: dto });

const sessionValue: SessionContextValue = {
  token: "tok_prefs",
  actor: "user:local",
  projectId: "prj_prefs",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const makeQueryClient = (): QueryClient =>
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
  vi.restoreAllMocks();
});

describe("agentPreferences API client", () => {
  it("fetches and updates preferences with Authorization header", async () => {
    const dto = makeDto({
      responseLanguage: "en",
      uiLocale: "zh-CN",
      effectiveLanguage: "en",
      globalInstructions: "Be concise.",
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(envelopeOk(dto))
      .mockResolvedValueOnce(
        envelopeOk({
          ...dto,
          responseLanguage: "follow-input",
          effectiveLanguage: null,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const fetched = await fetchAgentPreferences("tok_abc");
    expect(fetched).toEqual({ ok: true, data: dto });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      ENDPOINT,
      expect.objectContaining({
        method: "GET",
        headers: { Authorization: "Bearer tok_abc" },
      }),
    );

    const updated = await updateAgentPreferences(
      { responseLanguage: "follow-input" },
      "tok_abc",
    );
    expect(updated).toEqual({
      ok: true,
      data: {
        ...dto,
        responseLanguage: "follow-input",
        effectiveLanguage: null,
      },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      ENDPOINT,
      expect.objectContaining({
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer tok_abc",
        },
        body: JSON.stringify({ responseLanguage: "follow-input" }),
      }),
    );
  });

  it("handles 404 responses and network errors gracefully without throwing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(404, { ok: false, error: "Not found" }),
      )
      .mockRejectedValueOnce(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);

    const notFound = await fetchAgentPreferences("tok_abc");
    expect(notFound).toEqual({ ok: false, error: "Not found" });

    const networkErr = await updateAgentPreferences(
      { uiLocale: "en" },
      "tok_abc",
    );
    expect(networkErr).toEqual({ ok: false, error: "offline" });
  });
});

describe("useSyncAgentUiLocale", () => {
  function SyncHarness({
    locale,
    token,
    tick = 0,
  }: {
    readonly locale: Locale;
    readonly token: string | null;
    readonly tick?: number;
  }) {
    useSyncAgentUiLocale(locale, token);
    return <span data-testid="sync-tick">{tick}</span>;
  }

  it("syncs uiLocale when authenticated, deduplicates re-renders, and re-syncs when locale toggles", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => envelopeOk(makeDto()));
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <SyncHarness locale="zh-CN" token="tok_sync" tick={1} />,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      ENDPOINT,
      expect.objectContaining({
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer tok_sync",
        },
        body: JSON.stringify({ uiLocale: "zh-CN" }),
      }),
    );

    // Re-rendering with the same token and locale must not duplicate requests.
    rerender(<SyncHarness locale="zh-CN" token="tok_sync" tick={2} />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switching zh-CN -> en fires a new sync request.
    rerender(<SyncHarness locale="en" token="tok_sync" tick={3} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      ENDPOINT,
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ uiLocale: "en" }),
      }),
    );
  });

  it("skips syncing when token is null and re-syncs once authenticated", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => envelopeOk(makeDto()));
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<SyncHarness locale="zh-CN" token={null} />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(<SyncHarness locale="zh-CN" token="tok_after_login" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("silently ignores network failures without logging console errors", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new Error("connection refused"));
    vi.stubGlobal("fetch", fetchMock);

    render(<SyncHarness locale="en" token="tok_offline" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});

describe("AgentPreferencesSection", () => {
  it("loads initial preferences, renders effective language badge, and switches responseLanguage mode via PUT", async () => {
    const putBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe(ENDPOINT);
        if (init?.method === "PUT") {
          const payload = JSON.parse(String(init.body)) as Record<
            string,
            unknown
          >;
          putBodies.push(payload);
          const mode =
            (payload.responseLanguage as AgentPreferencesDto["responseLanguage"]) ??
            "follow-ui";
          const effectiveLanguage =
            mode === "follow-input"
              ? null
              : mode === "follow-ui"
                ? ((payload.uiLocale as "zh-CN" | "en") ?? "zh-CN")
                : mode;
          return envelopeOk(
            makeDto({
              responseLanguage: mode,
              uiLocale: (payload.uiLocale as "zh-CN" | "en") ?? "zh-CN",
              effectiveLanguage,
              globalInstructions: "Keep answers crisp.",
            }),
          );
        }
        return envelopeOk(
          makeDto({
            responseLanguage: "follow-ui",
            uiLocale: "zh-CN",
            effectiveLanguage: "zh-CN",
            globalInstructions: "Keep answers crisp.",
          }),
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <AgentPreferencesSection token="tok_prefs" />
      </I18nProvider>,
    );

    const textarea = await screen.findByLabelText("全局 Agent 偏好指令");
    await waitFor(() =>
      expect((textarea as HTMLTextAreaElement).value).toBe(
        "Keep answers crisp.",
      ),
    );

    const badge = screen.getByTestId("agent-effective-language-badge");
    expect(badge.textContent).toBe("当前生效：简体中文");

    const group = screen.getByRole("radiogroup", { name: "Agent 回复语言" });
    expect(
      (
        within(group).getByRole("radio", {
          name: "跟随界面语言",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);

    fireEvent.click(within(group).getByRole("radio", { name: "始终英文" }));
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      responseLanguage: "en",
      uiLocale: "zh-CN",
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("agent-effective-language-badge").textContent,
      ).toBe("当前生效：English"),
    );

    fireEvent.click(within(group).getByRole("radio", { name: "跟随输入语言" }));
    await waitFor(() => expect(putBodies).toHaveLength(2));
    expect(putBodies[1]).toEqual({
      responseLanguage: "follow-input",
      uiLocale: "zh-CN",
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("agent-effective-language-badge").textContent,
      ).toBe("当前生效：跟随各窗口输入"),
    );
  });

  it("refreshes effective language badge live when UI locale switches in follow-ui mode", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      envelopeOk(
        makeDto({
          responseLanguage: "follow-ui",
          uiLocale: "zh-CN",
          effectiveLanguage: "zh-CN",
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    function LocaleToggleWrapper() {
      const { locale, setLocale } = useI18n();
      return (
        <>
          <button
            type="button"
            onClick={() => setLocale(locale === "zh-CN" ? "en" : "zh-CN")}
          >
            toggle-locale
          </button>
          <AgentPreferencesSection token="tok_prefs" />
        </>
      );
    }

    render(
      <I18nProvider>
        <LocaleToggleWrapper />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("agent-effective-language-badge").textContent,
      ).toBe("当前生效：简体中文"),
    );

    fireEvent.click(screen.getByRole("button", { name: "toggle-locale" }));
    expect(
      screen.getByTestId("agent-effective-language-badge").textContent,
    ).toBe("Active: English");
  });

  it("edits, validates 4000-char limit, saves, and clears globalInstructions", async () => {
    let storedInstructions = "";
    const putPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          const payload = JSON.parse(String(init.body)) as Record<
            string,
            unknown
          >;
          putPayloads.push(payload);
          if (typeof payload.globalInstructions === "string") {
            storedInstructions = payload.globalInstructions;
          }
        }
        return envelopeOk(
          makeDto({
            globalInstructions: storedInstructions,
          }),
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <AgentPreferencesSection token="tok_prefs" />
      </I18nProvider>,
    );

    const textarea = screen.getByLabelText(
      "全局 Agent 偏好指令",
    ) as HTMLTextAreaElement;
    const saveButton = screen.getByRole("button", {
      name: "保存指令",
    }) as HTMLButtonElement;

    // Unchanged initially: save is disabled, clear is hidden.
    expect(saveButton.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    expect(
      screen.getByTestId("agent-instructions-char-count").textContent,
    ).toBe(`0 / ${MAX_GLOBAL_INSTRUCTIONS_CHARS}`);

    // Over 4000 characters: warning appears and save stays disabled.
    const tooLong = "a".repeat(MAX_GLOBAL_INSTRUCTIONS_CHARS + 5);
    fireEvent.change(textarea, { target: { value: tooLong } });
    expect(
      screen.getByTestId("agent-instructions-char-count").textContent,
    ).toBe(
      `${MAX_GLOBAL_INSTRUCTIONS_CHARS + 5} / ${MAX_GLOBAL_INSTRUCTIONS_CHARS}`,
    );
    expect(
      screen.getByTestId("agent-instructions-char-count").className,
    ).toContain("text-destructive");
    expect(screen.getByRole("alert").textContent).toContain("4000");
    expect(saveButton.disabled).toBe(true);

    // Valid edit: save becomes enabled and persists via PUT.
    const validText = "先给出结论，再列出验证步骤。";
    fireEvent.change(textarea, { target: { value: validText } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(saveButton.disabled).toBe(false);

    fireEvent.click(saveButton);
    await waitFor(() => expect(putPayloads).toHaveLength(1));
    expect(putPayloads[0]).toEqual({ globalInstructions: validText });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("已保存"),
    );
    expect(saveButton.disabled).toBe(true);

    // Clear button persists empty globalInstructions via PUT.
    const clearButton = screen.getByRole("button", { name: "清空" });
    fireEvent.click(clearButton);
    await waitFor(() => expect(putPayloads).toHaveLength(2));
    expect(putPayloads[1]).toEqual({ globalInstructions: "" });
    await waitFor(() => expect(textarea.value).toBe(""));
    expect(screen.getByRole("status").textContent).toBe("已清空");
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
  });

  it("renders full English copy and saves properly in en locale", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          const payload = JSON.parse(String(init.body)) as Record<
            string,
            unknown
          >;
          return envelopeOk(
            makeDto({
              responseLanguage:
                (payload.responseLanguage as AgentPreferencesDto["responseLanguage"]) ??
                "zh-CN",
              uiLocale: "en",
              effectiveLanguage: "zh-CN",
              globalInstructions:
                typeof payload.globalInstructions === "string"
                  ? payload.globalInstructions
                  : "",
            }),
          );
        }
        return envelopeOk(
          makeDto({
            responseLanguage: "follow-ui",
            uiLocale: "en",
            effectiveLanguage: "en",
            globalInstructions: "",
          }),
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <AgentPreferencesSection token="tok_en" />
      </I18nProvider>,
    );

    expect(screen.getByText("Agent Response Language")).toBeTruthy();
    expect(
      screen.getByTestId("agent-effective-language-badge").textContent,
    ).toBe("Active: English");

    const group = screen.getByRole("radiogroup", {
      name: "Agent Response Language",
    });
    expect(
      within(group).getByRole("radio", { name: "Follow UI" }),
    ).toBeTruthy();
    expect(
      within(group).getByRole("radio", { name: "Always Chinese" }),
    ).toBeTruthy();
    expect(
      within(group).getByRole("radio", { name: "Always English" }),
    ).toBeTruthy();
    expect(
      within(group).getByRole("radio", { name: "Match Input" }),
    ).toBeTruthy();

    fireEvent.click(
      within(group).getByRole("radio", { name: "Always Chinese" }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("agent-effective-language-badge").textContent,
      ).toBe("Active: Simplified Chinese"),
    );

    const textarea = screen.getByLabelText("Global Agent Instructions");
    fireEvent.change(textarea, { target: { value: "Prefer strict types." } });
    fireEvent.click(screen.getByRole("button", { name: "Save Instructions" }));
    await waitFor(() =>
      expect(
        screen.getAllByRole("status").some((el) => el.textContent === "Saved"),
      ).toBe(true),
    );
  });

  it("mounts cleanly in both StudioSettingsModal General tab and SettingsPage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === ENDPOINT) {
          return envelopeOk(
            makeDto({
              responseLanguage: "zh-CN",
              uiLocale: "zh-CN",
              effectiveLanguage: "zh-CN",
              globalInstructions: "Always run tests.",
            }),
          );
        }
        return jsonResponse(200, {
          ok: true,
          body: { projects: [], backups: [], deployments: [] },
        });
      }),
    );

    const { unmount } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeQueryClient()}>
            <SessionContext.Provider value={sessionValue}>
              <StudioSettingsModal
                open
                onOpenChange={vi.fn()}
                projectId="prj_prefs"
                initialSection="preferences"
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByText("Agent 回复语言")).toBeTruthy();
    const modalTextarea = screen.getByLabelText(
      "全局 Agent 偏好指令",
    ) as HTMLTextAreaElement;
    await waitFor(() => expect(modalTextarea.value).toBe("Always run tests."));

    unmount();

    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={makeQueryClient()}>
            <SessionContext.Provider value={sessionValue}>
              <SettingsPage
                route={{ name: "settings", projectId: "prj_prefs" }}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByText("Agent 回复语言")).toBeTruthy();
    const pageTextarea = screen.getByLabelText(
      "全局 Agent 偏好指令",
    ) as HTMLTextAreaElement;
    await waitFor(() => expect(pageTextarea.value).toBe("Always run tests."));
  });

  it("reverts responseLanguage and shows alert when PUT fails, and shows alert when saving instructions fails", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          return jsonResponse(500, { ok: false, error: "disk full" });
        }
        return envelopeOk(
          makeDto({
            responseLanguage: "follow-ui",
            uiLocale: "zh-CN",
            effectiveLanguage: "zh-CN",
            globalInstructions: "",
          }),
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <AgentPreferencesSection token="tok_err" />
      </I18nProvider>,
    );

    const group = screen.getByRole("radiogroup", { name: "Agent 回复语言" });
    await waitFor(() =>
      expect(
        (
          within(group).getByRole("radio", {
            name: "跟随界面语言",
          }) as HTMLInputElement
        ).checked,
      ).toBe(true),
    );

    fireEvent.click(within(group).getByRole("radio", { name: "始终英文" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "保存失败，请稍后重试。",
      ),
    );
    expect(
      (
        within(group).getByRole("radio", {
          name: "跟随界面语言",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);

    const textarea = screen.getByLabelText("全局 Agent 偏好指令");
    fireEvent.change(textarea, { target: { value: "Prefer small diffs." } });
    fireEvent.click(screen.getByRole("button", { name: "保存指令" }));

    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
  });

  it("clears unsaved local draft instructions without issuing an unnecessary PUT", async () => {
    const putCalls: Array<unknown> = [];
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          putCalls.push(init.body);
        }
        return envelopeOk(makeDto({ globalInstructions: "" }));
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <AgentPreferencesSection token="tok_local_clear" />
      </I18nProvider>,
    );

    const textarea = screen.getByLabelText(
      "全局 Agent 偏好指令",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Draft note" } });
    expect(textarea.value).toBe("Draft note");

    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(textarea.value).toBe("");
    expect(putCalls).toHaveLength(0);
  });
});
