import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestModelSetupDialog,
  resetModelConfigurationEvents,
} from "../src/api/modelConfigurationEvents.js";
import { fetchProjectDirectory } from "../src/api/transport.js";
import { SubmitHumanMessageForm } from "../src/commands/forms/SubmitHumanMessageForm.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { BootstrapPage } from "../src/pages/bootstrap/BootstrapPage.js";
import {
  MODEL_ONBOARDING_STORAGE_KEY,
  ModelSetupGate,
} from "../src/pages/ModelSetupGate.js";
import { SessionContext } from "../src/session/SessionContext.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetModelConfigurationEvents();
  document.documentElement.lang = "zh-CN";
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const renderGate = (locale: "zh-CN" | "en" = "zh-CN") => {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  return render(
    <I18nProvider>
      <ModelSetupGate>
        <button type="button">
          {locale === "zh-CN" ? "开始工作" : "Start Work"}
        </button>
      </ModelSetupGate>
    </I18nProvider>,
  );
};

describe("ModelSetupGate — non-blocking entry, first-install-only guide, and post-send inline setup", () => {
  it("always enters the page immediately; shows dismissible guide ONLY on first install and never again afterwards", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({ configured: false }))),
    );

    const firstMount = renderGate("zh-CN");
    // Page is immediately interactive even before configuring a model
    expect(screen.getByRole("button", { name: "开始工作" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    // First install shows the non-blocking onboarding card
    const guide = await screen.findByTestId(
      "first-install-model-guide",
      {},
      { timeout: 5000 },
    );
    expect(within(guide).getByText("首次安装引导 · 配置模型")).toBeTruthy();

    // Dismissing marks onboarding seen permanently
    fireEvent.click(within(guide).getByRole("button", { name: "稍后配置" }));
    expect(screen.queryByTestId("first-install-model-guide")).toBeNull();
    expect(localStorage.getItem(MODEL_ONBOARDING_STORAGE_KEY)).toBe("1");
    firstMount.unmount();

    // Subsequent opens do NOT prompt again even when configured === false
    renderGate("zh-CN");
    expect(screen.getByRole("button", { name: "开始工作" })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("first-install-model-guide")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("remembers installation after configured: true so later unconfigured boots do not re-trigger onboarding", async () => {
    let configured = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          json(
            configured
              ? { configured: true, model: "gpt-4.1" }
              : { configured: false },
          ),
        ),
      ),
    );

    const first = renderGate("zh-CN");
    await waitFor(() =>
      expect(localStorage.getItem(MODEL_ONBOARDING_STORAGE_KEY)).toBe("1"),
    );
    expect(screen.queryByTestId("first-install-model-guide")).toBeNull();
    first.unmount();

    configured = false;
    renderGate("zh-CN");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole("button", { name: "开始工作" })).toBeTruthy();
    expect(screen.queryByTestId("first-install-model-guide")).toBeNull();
  });

  it.each([
    {
      label: "404 missing endpoint",
      responder: () => Promise.resolve(new Response("", { status: 404 })),
    },
    {
      label: "network rejection",
      responder: () => Promise.reject(new Error("offline")),
    },
    {
      label: "non-JSON HTML body",
      responder: () =>
        Promise.resolve(
          new Response("<html>not json</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        ),
    },
    {
      label: "malformed JSON missing boolean configured",
      responder: () => Promise.resolve(json({ configured: "yes" }, 200)),
    },
  ])(
    "enters the page without boot-time error wall on $label and surfaces unavailable diagnostics only when setup is opened",
    async ({ responder }) => {
      vi.stubGlobal("fetch", vi.fn(responder));
      renderGate("zh-CN");

      expect(screen.getByRole("button", { name: "开始工作" })).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByTestId("first-install-model-guide")).toBeNull();

      // Explicitly opening model setup surfaces the unavailable diagnostic inside a closable dialog
      requestModelSetupDialog("manual");
      const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
      const alert = await within(dialog).findByRole(
        "alert",
        {},
        { timeout: 5000 },
      );
      expect(alert.className).toContain("text-destructive");
      expect(
        within(dialog).getByRole("button", { name: "重新连接" }),
      ).toBeTruthy();

      fireEvent.click(within(dialog).getByRole("button", { name: "稍后配置" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByRole("button", { name: "开始工作" })).toBeTruthy();
    },
  );

  it("passive 503 model/configuration-required reads never interrupt the page, while sending a message shows inline model setup and preserves draft", async () => {
    let modelConfigured = false;
    const submittedCommands: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/model-setup") {
        if (init?.method === "POST") {
          modelConfigured = true;
          return Promise.resolve(json({ ok: true, restarting: false }));
        }
        return Promise.resolve(
          json(
            modelConfigured
              ? { configured: true, model: "deepseek-chat" }
              : { configured: false },
          ),
        );
      }
      if (url === "/commands") {
        const envelope = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        submittedCommands.push(envelope);
        if (!modelConfigured) {
          return Promise.resolve(
            json(
              {
                ok: false,
                problem: { code: "model/configuration-required" },
              },
              503,
            ),
          );
        }
        return Promise.resolve(
          json({
            ok: true,
            status: 200,
            body: { commandId: envelope.commandId, resolution: "Committed" },
          }),
        );
      }
      return Promise.resolve(
        json(
          {
            ok: false,
            problem: { code: "model/configuration-required" },
          },
          503,
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <ModelSetupGate>
            <SubmitHumanMessageForm
              actor="user:local"
              token="local"
              projectId="prj_1"
              targetWorkspaceId="ws_root"
            />
          </ModelSetupGate>
        </QueryClientProvider>
      </I18nProvider>,
    );

    // Passive background read does NOT open setup dialog or show alert
    await fetchProjectDirectory({ token: "local" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // User types a message in the page and submits
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "帮我梳理项目架构" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    // Inline prompt appears right inside the composer while preserving user's draft
    const inlineAlert = await screen.findByRole("alert", {}, { timeout: 5000 });
    expect(inlineAlert.textContent).toContain("配置 Arbor 的模型");
    expect(textarea.value).toBe("帮我梳理项目架构");
    expect(textarea.disabled).toBe(false);

    // Clicking "前往配置模型" opens the in-page dialog over the composer
    fireEvent.click(
      within(inlineAlert).getByRole("button", { name: "前往配置模型" }),
    );
    const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
    expect(within(dialog).getByLabelText("API Key").getAttribute("type")).toBe(
      "password",
    );

    fireEvent.change(within(dialog).getByLabelText("协议族"), {
      target: { value: "anthropic-messages" },
    });
    fireEvent.change(within(dialog).getByLabelText("服务商预设"), {
      target: { value: "deepseek" },
    });
    fireEvent.change(within(dialog).getByLabelText("API Key"), {
      target: { value: "sk-inline-secret" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    // Dialog closes, inline error clears automatically, draft is still intact and ready to send
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(textarea.value).toBe("帮我梳理项目架构");
    expect(document.body.textContent).not.toContain("sk-inline-secret");

    // Resend succeeds cleanly
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(textarea.value).toBe(""));
    expect(submittedCommands).toHaveLength(2);
  });

  it("shows service unavailable hint inside composer only after sending a message when daemon is down", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <ModelSetupGate>
            <SubmitHumanMessageForm
              actor="user:local"
              token="local"
              projectId="prj_1"
              targetWorkspaceId="ws_root"
            />
          </ModelSetupGate>
        </QueryClientProvider>
      </I18nProvider>,
    );

    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(textarea, { target: { value: "测试离线发送" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(
      await screen.findByText(
        "暂时无法读取模型配置，请确认 Arbor 服务已启动。",
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试原请求" })).toBeTruthy();
  });

  it("renders BootstrapPage without boot-time error banners when model is unconfigured and prompts on submit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/model-setup") {
          return Promise.resolve(json({ configured: false }));
        }
        return Promise.resolve(
          json(
            { ok: false, problem: { code: "model/configuration-required" } },
            503,
          ),
        );
      }),
    );
    localStorage.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider
            value={{
              token: "local",
              actor: "user:local",
              projectId: null,
              unauthenticatedProblem: null,
              setSession: () => undefined,
              clearSession: () => undefined,
              setProjectId: () => undefined,
              reportUnauthenticated: () => undefined,
            }}
          >
            <ModelSetupGate>
              <BootstrapPage onSubmitted={vi.fn()} />
            </ModelSetupGate>
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    const dirInput = await screen.findByLabelText(
      "项目目录",
      {},
      { timeout: 5000 },
    );
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(dirInput, { target: { value: "/home/dev/demo" } });
    fireEvent.click(screen.getByRole("button", { name: "开始使用" }));

    expect(
      await screen.findByRole(
        "button",
        { name: "前往配置模型" },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
  });

  it("recognizes 403 local-configuration-required with destructive alert inside setup dialog", async () => {
    const fetchMock = vi.fn((_url: RequestInfo | URL, options?: RequestInit) =>
      Promise.resolve(
        options?.method === "POST"
          ? json(
              {
                ok: false,
                code: "model-setup/local-configuration-required",
              },
              403,
            )
          : json({ configured: false }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderGate("zh-CN");

    const guide = await screen.findByTestId("first-install-model-guide");
    fireEvent.click(
      within(guide).getByRole("button", { name: "前往配置模型" }),
    );
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("模型名称"), {
      target: { value: "gpt-4.1" },
    });
    fireEvent.change(within(dialog).getByLabelText("API Key"), {
      target: { value: "sk-secret-local-test" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    const alert = await within(dialog).findByRole(
      "alert",
      {},
      { timeout: 5000 },
    );
    expect(alert.className).toContain("text-destructive");
    expect(alert.textContent).toContain("local-configuration-required");
    expect(document.body.textContent).not.toContain("sk-secret-local-test");
  });

  it("supports all 3 native protocol families and protocol-scoped vendor presets with wire-compatible POST /model-setup", async () => {
    const submittedPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      (_url: RequestInfo | URL, options?: RequestInit) => {
        if (options?.method === "POST") {
          submittedPayloads.push(
            JSON.parse(String(options.body)) as Record<string, unknown>,
          );
          return Promise.resolve(json({ ok: true, restarting: false }));
        }
        return Promise.resolve(json({ configured: false }));
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    renderGate("zh-CN");
    requestModelSetupDialog("manual");

    const dialog = await screen.findByRole("dialog");
    const protocolSelect = (await within(dialog).findByLabelText(
      "协议族",
    )) as HTMLSelectElement;
    const optionValues = Array.from(protocolSelect.options).map(
      (opt) => opt.value,
    );
    expect(optionValues).toEqual([
      "openai-responses",
      "anthropic-messages",
      "google-gemini",
    ]);

    const responsesPresetSelect = within(dialog).getByLabelText(
      "服务商预设",
    ) as HTMLSelectElement;
    expect(
      Array.from(responsesPresetSelect.options).map((opt) => opt.value),
    ).toEqual(
      expect.arrayContaining([
        "openai",
        "xai",
        "volcengine",
        "azure-foundry",
        "vllm",
        "custom",
      ]),
    );

    const endpointInput = within(dialog).getByLabelText(
      "接口地址",
    ) as HTMLInputElement;
    const modelInput = within(dialog).getByLabelText(
      "模型名称",
    ) as HTMLInputElement;

    fireEvent.change(responsesPresetSelect, { target: { value: "xai" } });
    expect(endpointInput.value).toBe("https://api.x.ai/v1");
    expect(modelInput.value).toBe("grok-3");

    fireEvent.change(protocolSelect, {
      target: { value: "anthropic-messages" },
    });
    expect(endpointInput.value).toBe("https://api.anthropic.com/v1");

    const anthropicPresetSelect = within(dialog).getByLabelText(
      "服务商预设",
    ) as HTMLSelectElement;
    expect(
      Array.from(anthropicPresetSelect.options).map((opt) => opt.value),
    ).toEqual(
      expect.arrayContaining([
        "anthropic",
        "deepseek",
        "qwen",
        "zhipu",
        "kimi",
        "minimax",
        "openrouter",
        "custom",
      ]),
    );

    fireEvent.change(anthropicPresetSelect, { target: { value: "deepseek" } });
    expect(endpointInput.value).toBe("https://api.deepseek.com/anthropic");
    expect(modelInput.value).toBe("deepseek-chat");
    expect(within(dialog).getByText("已验证")).toBeTruthy();

    fireEvent.change(protocolSelect, {
      target: { value: "google-gemini" },
    });
    expect(within(dialog).queryByLabelText("服务商预设")).toBeNull();
    expect(endpointInput.value).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    fireEvent.change(modelInput, { target: { value: "gemini-2.5-pro" } });
    expect(within(dialog).getByText("已验证")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText("API Key"), {
      target: { value: "gemini-key-secret" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(submittedPayloads).toEqual([
      {
        protocol: "google-gemini",
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-2.5-pro",
        apiKey: "gemini-key-secret",
      },
    ]);
    expect(document.body.textContent).not.toContain("gemini-key-secret");
  });

  it("gates unlisted Experimental models behind informed acknowledgement and styles auth errors in destructive tone", async () => {
    const fetchMock = vi.fn((_url: RequestInfo | URL, options?: RequestInit) =>
      Promise.resolve(
        options?.method === "POST"
          ? json({ ok: false, code: "model-setup/authentication-failed" }, 400)
          : json({ configured: false }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderGate("zh-CN");
    requestModelSetupDialog("manual");

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(await within(dialog).findByLabelText("模型名称"), {
      target: { value: "chosen-model" },
    });
    fireEvent.change(within(dialog).getByLabelText("API Key"), {
      target: { value: "private-key" },
    });

    const expBadge = within(dialog).getByText("实验性");
    expect(expBadge.className).toContain("arbor-badge-attention");

    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "POST"),
    ).toBe(false);
    expect(within(dialog).getByRole("alert").textContent).toContain("知情确认");

    fireEvent.click(
      within(dialog).getByLabelText(/我已知悉该模型属于实验性支持/),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    const alert = await within(dialog).findByRole(
      "alert",
      {},
      { timeout: 5000 },
    );
    expect(alert.textContent).toContain("服务拒绝了 API Key");
    expect(alert.className).toContain("text-destructive");
    await waitFor(() =>
      expect(
        within(dialog)
          .getByRole("button", { name: "连接并保存" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(document.body.textContent).not.toContain("private-key");
  });

  it("renders full English parity when locale is en", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({ configured: false }))),
    );
    renderGate("en");
    const guide = await screen.findByTestId(
      "first-install-model-guide",
      {},
      { timeout: 5000 },
    );
    expect(
      within(guide).getByText("First-Time Setup · Configure a Model"),
    ).toBeTruthy();

    fireEvent.click(
      within(guide).getByRole("button", { name: "Configure Model" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByLabelText(
        "Protocol Family",
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(within(dialog).getByLabelText("Model Name")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Model Name"), {
      target: { value: "custom-model-v1" },
    });
    expect(within(dialog).getByText("Experimental")).toBeTruthy();
    expect(
      within(dialog).getByLabelText(/I understand this model is Experimental/),
    ).toBeTruthy();
  });

  it("allows loopback vLLM endpoints without an API key and surfaces server authentication errors", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/model-setup" && init?.method === "POST") {
        return Promise.resolve(
          json(
            {
              ok: false,
              status: 401,
              problem: {
                code: "auth/unauthenticated",
                category: "unauthenticated",
                message: "本地会话已失效，请重新登录。",
                correlationId: null,
                retryDisposition: "non-retryable",
                safeDetails: {},
              },
            },
            401,
          ),
        );
      }
      return Promise.resolve(json({ configured: false }));
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");
    renderGate("zh-CN");
    requestModelSetupDialog("manual");
    const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
    fireEvent.change(within(dialog).getByLabelText("接口地址"), {
      target: { value: "http://127.0.0.1:8000/v1" },
    });
    fireEvent.change(within(dialog).getByLabelText("模型名称"), {
      target: { value: "gpt-4.1" },
    });
    const apiKeyInput = within(dialog).getByLabelText(
      "API Key",
    ) as HTMLInputElement;
    expect(apiKeyInput.required).toBe(false);
    const ackCheckbox =
      within(dialog).queryByLabelText(/我已知悉该模型属于实验性支持/);
    if (ackCheckbox !== null) {
      fireEvent.click(ackCheckbox);
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    const alert = await within(dialog).findByRole(
      "alert",
      {},
      { timeout: 5000 },
    );
    expect(alert.textContent).toContain("本地会话已失效");
  });
});
