import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchProjectDirectory } from "../src/api/transport.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { ModelSetupGate } from "../src/pages/ModelSetupGate.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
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

describe("ModelSetupGate — fail-closed 3-protocol first-run wizard", () => {
  it("blocks project/work interactions before configuration and masks API key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({ configured: false }))),
    );
    renderGate("zh-CN");
    expect(
      await screen.findByLabelText("模型名称", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.queryByText("开始工作")).toBeNull();
    expect(screen.getByLabelText("API Key").getAttribute("type")).toBe(
      "password",
    );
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
    "fails closed and never exposes Workbench on $label",
    async ({ responder }) => {
      vi.stubGlobal("fetch", vi.fn(responder));
      renderGate("zh-CN");
      const alert = await screen.findByRole("alert", {}, { timeout: 5000 });
      expect(alert.className).toContain("text-destructive");
      expect(screen.queryByText("开始工作")).toBeNull();
      expect(screen.getByRole("button", { name: "重新连接" })).toBeTruthy();
    },
  );

  it("recognizes 503 model/configuration-required globally from API transport and returns to setup gate", async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL) => {
      if (String(url) === "/model-setup") {
        return Promise.resolve(json({ configured: true, model: "gpt-4.1" }));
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
    renderGate("zh-CN");
    expect(
      await screen.findByRole(
        "button",
        { name: "开始工作" },
        { timeout: 5000 },
      ),
    ).toBeTruthy();

    await fetchProjectDirectory({ token: "local" });

    expect(
      await screen.findByLabelText("模型名称", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.queryByText("开始工作")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "model/configuration-required",
    );
  });

  it("recognizes 403 local-configuration-required with destructive alert and blocks Workbench", async () => {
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
    fireEvent.change(await screen.findByLabelText("模型名称"), {
      target: { value: "gpt-4.1" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), {
      target: { value: "sk-secret-local-test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并保存" }));

    const alert = await screen.findByRole("alert", {}, { timeout: 5000 });
    expect(alert.className).toContain("text-destructive");
    expect(alert.textContent).toContain("local-configuration-required");
    expect(screen.queryByText("开始工作")).toBeNull();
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

    const protocolSelect = (await screen.findByLabelText(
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

    const responsesPresetSelect = screen.getByLabelText(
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

    const endpointInput = screen.getByLabelText("接口地址") as HTMLInputElement;
    const modelInput = screen.getByLabelText("模型名称") as HTMLInputElement;

    fireEvent.change(responsesPresetSelect, { target: { value: "xai" } });
    expect(endpointInput.value).toBe("https://api.x.ai/v1");
    expect(modelInput.value).toBe("grok-3");

    fireEvent.change(protocolSelect, {
      target: { value: "anthropic-messages" },
    });
    expect(endpointInput.value).toBe("https://api.anthropic.com/v1");

    const anthropicPresetSelect = screen.getByLabelText(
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
    expect(screen.getByText("已验证")).toBeTruthy();

    fireEvent.change(protocolSelect, {
      target: { value: "google-gemini" },
    });
    expect(screen.queryByLabelText("服务商预设")).toBeNull();
    expect(endpointInput.value).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    fireEvent.change(modelInput, { target: { value: "gemini-2.5-pro" } });
    expect(screen.getByText("已验证")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("API Key"), {
      target: { value: "gemini-key-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并保存" }));

    expect(
      await screen.findByRole(
        "button",
        { name: "开始工作" },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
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

    fireEvent.change(await screen.findByLabelText("模型名称"), {
      target: { value: "chosen-model" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), {
      target: { value: "private-key" },
    });

    const expBadge = screen.getByText("实验性");
    expect(expBadge.className).toContain("arbor-badge-attention");

    // Attempting submit before checking informed acknowledgement must not send POST
    fireEvent.click(screen.getByRole("button", { name: "连接并保存" }));
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "POST"),
    ).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain("知情确认");

    fireEvent.click(screen.getByLabelText(/我已知悉该模型属于实验性支持/));
    fireEvent.click(screen.getByRole("button", { name: "连接并保存" }));

    const alert = await screen.findByRole("alert", {}, { timeout: 5000 });
    expect(alert.textContent).toContain("服务拒绝了 API Key");
    expect(alert.className).toContain("text-destructive");
    expect(screen.queryByText("开始工作")).toBeNull();
    await waitFor(() =>
      expect(
        screen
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
    expect(
      await screen.findByLabelText("Protocol Family", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Model Name")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Model Name"), {
      target: { value: "custom-model-v1" },
    });
    expect(screen.getByText("Experimental")).toBeTruthy();
    expect(
      screen.getByLabelText(/I understand this model is Experimental/),
    ).toBeTruthy();
  });
});
