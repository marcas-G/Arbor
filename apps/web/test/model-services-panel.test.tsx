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
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { ModelServicesPanel } from "../src/pages/settings/ModelServicesPanel.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.lang = "zh-CN";
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const renderPanel = (
  locale: "zh-CN" | "en" = "zh-CN",
  theme: "light" | "dark" = "light",
) => {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  localStorage.setItem("arbor.theme.v1", theme);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <I18nProvider>
      <ThemeProvider>
        <QueryClientProvider client={client}>
          <ModelServicesPanel projectId="prj_alpha" token="tok_local" />
        </QueryClientProvider>
      </ThemeProvider>
    </I18nProvider>,
  );
};

describe("ModelServicesPanel — hot-switch models, websearch (Q-011) & outbound scope (Q-015)", () => {
  it("renders multi-model deployments, Verified vs Experimental badges, never echoes keys, and supports hot-switch rotation", async () => {
    const writeCalls: Array<{
      readonly method: string;
      readonly url: string;
      readonly body: unknown;
    }> = [];
    let activeId = "dep_openai";
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" || method === "PUT" || method === "DELETE") {
        const parsed =
          typeof init?.body === "string" && init.body.length > 0
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        writeCalls.push({ method, url, body: parsed });
        if (url.startsWith("/api/v1/settings/models")) {
          if (parsed.setAsDefault === true && url.includes("dep_custom")) {
            activeId = "dep_custom";
          }
          return Promise.resolve(
            json({ ok: true, body: { ok: true, status: "ok" } }),
          );
        }
      }
      if (url === "/api/v1/settings/models") {
        return Promise.resolve(
          json({
            ok: true,
            body: {
              defaultDeploymentId: activeId,
              deployments: [
                {
                  deploymentId: "dep_openai",
                  label: "主力编码模型",
                  protocolFamily: "openai-responses",
                  endpoint: "https://api.openai.com/v1",
                  wireModelName: "gpt-4.1",
                  isDefault: activeId === "dep_openai",
                  qualificationBadge: "Verified",
                  secretConfigured: true,
                  lastCheckStatus: "ok",
                  // Malicious/accidental key field must NEVER be echoed into DOM
                  apiKey: "sk-leaked-old-plaintext-key",
                },
                {
                  deploymentId: "dep_custom",
                  label: "本机实验推理",
                  protocolFamily: "openai-responses",
                  endpoint: "http://127.0.0.1:8000/v1",
                  wireModelName: "qwen2.5-coder:32b",
                  isDefault: activeId === "dep_custom",
                  qualificationBadge: "Experimental",
                  secretConfigured: true,
                },
              ],
            },
          }),
        );
      }
      if (url === "/api/v1/settings/search") {
        return Promise.resolve(json({ ok: true, body: null }));
      }
      if (url === "/api/v1/settings/external-services") {
        return Promise.resolve(
          json({
            ok: true,
            body: {
              gitCredentials: [
                {
                  projectId: "prj_alpha",
                  host: "github.com",
                  secretConfigured: true,
                },
                {
                  projectId: "prj_alpha",
                  host: "gitlab.internal.example",
                  secretConfigured: true,
                },
              ],
            },
          }),
        );
      }
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderPanel("zh-CN", "dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    expect(
      await screen.findByText("主力编码模型", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.getByText("gpt-4.1")).toBeTruthy();
    expect(screen.getByText("已验证")).toBeTruthy();
    expect(screen.getByText("实验性")).toBeTruthy();
    expect(document.body.textContent).not.toContain(
      "sk-leaked-old-plaintext-key",
    );

    // Run diagnostic check
    fireEvent.click(
      screen.getAllByRole("button", { name: "连通性诊断" })[0] as HTMLElement,
    );
    expect(
      await screen.findByText(/连通性诊断通过/, {}, { timeout: 5000 }),
    ).toBeTruthy();

    // Open Edit / Rotate API Key on primary deployment -> password input MUST be empty
    fireEvent.click(
      screen.getAllByRole("button", {
        name: "更换模型与凭据",
      })[0] as HTMLElement,
    );
    const rotateInput = screen.getByLabelText(
      /轮换新 API Key/,
    ) as HTMLInputElement;
    expect(rotateInput.type).toBe("password");
    expect(rotateInput.value).toBe("");

    // Switch model to an unlisted Experimental model -> requires informed confirmation
    fireEvent.change(screen.getByLabelText("模型名称"), {
      target: { value: "gpt-experimental-preview" },
    });
    fireEvent.change(rotateInput, {
      target: { value: "sk-rotated-fresh-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接检查并热保存" }));
    expect(screen.getByRole("alert").textContent).toContain("知情确认");

    fireEvent.click(screen.getByLabelText(/我已知悉该模型属于实验性支持/));
    fireEvent.click(screen.getByRole("button", { name: "连接检查并热保存" }));

    expect(
      await screen.findByText(
        /已保存并热切换，将对下一轮新对话\/执行生效/,
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("sk-rotated-fresh-key");

    const upsertCall = writeCalls.find(
      (call) =>
        call.method === "PUT" &&
        call.url === "/api/v1/settings/models/dep_openai",
    );
    expect(upsertCall?.body).toMatchObject({
      protocolFamily: "openai-responses",
      endpoint: "https://api.openai.com/v1",
      wireModelName: "gpt-experimental-preview",
      apiKey: "sk-rotated-fresh-key",
      setAsDefault: true,
    });
  });

  it.each([
    {
      label: "404 empty response",
      responder: () => new Response("", { status: 404 }),
    },
    {
      label: "400 unsupported route JSON from headless daemon",
      responder: (url: string) =>
        json(
          {
            ok: false,
            status: 400,
            problem: {
              code: "transport/invalid-request",
              category: "invalid-request",
              message: "transport/invalid-request",
              correlationId: null,
              retryDisposition: "non-retryable",
              safeDetails: { detail: `unsupported route GET ${url}` },
            },
          },
          400,
        ),
    },
  ])(
    "falls back gracefully to GET /model-setup with zero fake rows on $label",
    async ({ responder }) => {
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/model-setup") {
          return Promise.resolve(
            json({ configured: true, model: "claude-sonnet-4-20250514" }),
          );
        }
        return Promise.resolve(responder(url));
      });
      vi.stubGlobal("fetch", fetchMock);

      renderPanel("zh-CN");
      const matches = await screen.findAllByText(
        "claude-sonnet-4-20250514",
        {},
        { timeout: 5000 },
      );
      expect(matches.length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("默认生效")).toBeTruthy();
      expect(await screen.findByText(/仅启用内置公开只读 fetch/)).toBeTruthy();
    },
  );

  it("configures and clears optional websearch credentials (Q-011) and renders outbound scope table (Q-015) in English", async () => {
    const websearchCalls: Array<{
      readonly method: string;
      readonly body: Record<string, unknown> | null;
    }> = [];
    let wsConfigured = false;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url === "/api/v1/settings/search" &&
        (init?.method === "PUT" || init?.method === "DELETE")
      ) {
        const parsed =
          typeof init.body === "string" && init.body.length > 0
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : null;
        websearchCalls.push({ method: init.method, body: parsed });
        wsConfigured = init.method === "PUT";
        return Promise.resolve(json({ ok: true }));
      }
      if (url === "/api/v1/settings/models") {
        return Promise.resolve(
          json({
            ok: true,
            body: {
              defaultDeploymentId: "dep_1",
              deployments: [
                {
                  deploymentId: "dep_1",
                  protocolFamily: "anthropic-messages",
                  endpoint: "https://api.anthropic.com/v1",
                  wireModelName: "claude-sonnet-4-20250514",
                  isDefault: true,
                  qualificationBadge: "Verified",
                  secretConfigured: true,
                },
              ],
            },
          }),
        );
      }
      if (url === "/api/v1/settings/search") {
        return Promise.resolve(
          json({
            ok: true,
            body: wsConfigured
              ? {
                  providerKind: "custom-json",
                  enabled: true,
                  secretConfigured: true,
                  endpoint: "https://search.corp.example/v1",
                }
              : null,
          }),
        );
      }
      if (url === "/api/v1/settings/external-services") {
        return Promise.resolve(
          json({
            ok: true,
            body: {
              gitCredentials: [
                {
                  projectId: "prj_alpha",
                  host: "github.com",
                  secretConfigured: true,
                },
              ],
            },
          }),
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderPanel("en");
    expect(
      await screen.findByRole(
        "heading",
        { name: "Models & External Services" },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/only public read-only fetch is enabled/i),
    ).toBeTruthy();

    // Expand collapsible websearch row -> Select Custom HTTPS provider -> test http:// validation rejection first
    fireEvent.click(screen.getByRole("button", { name: "Configure" }));
    fireEvent.change(screen.getByLabelText("Search Provider"), {
      target: { value: "custom" },
    });
    fireEvent.change(screen.getByLabelText("Custom HTTPS Endpoint URL"), {
      target: { value: "http://insecure.example.com" },
    });
    fireEvent.change(screen.getByLabelText("Search API Key"), {
      target: { value: "tvly-secret-999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Search Key" }));
    expect(screen.getByText(/valid https:\/\/ URL/i)).toBeTruthy();
    expect(websearchCalls).toHaveLength(0);

    // Fix URL to valid https:// and save
    fireEvent.change(screen.getByLabelText("Custom HTTPS Endpoint URL"), {
      target: { value: "https://search.corp.example/v1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Search Key" }));

    expect(
      await screen.findByText(
        /websearch credentials saved and hot-activated/i,
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("tvly-secret-999");
    expect(websearchCalls[0]).toEqual({
      method: "PUT",
      body: {
        providerKind: "custom-json",
        enabled: true,
        endpoint: "https://search.corp.example/v1",
        apiKey: "tvly-secret-999",
      },
    });

    // Verify Q-015 Outbound Data Scope disclosure expands to show Model Provider, Public fetch, websearch, and Git HTTPS domain
    fireEvent.click(screen.getByText("External Services & Data Scope"));
    const table = screen.getByRole("table");
    expect(within(table).getByText("Model Inference Provider")).toBeTruthy();
    expect(
      within(table).getByText("https://api.anthropic.com/v1"),
    ).toBeTruthy();
    expect(
      within(table).getByText("Public Web Read-Only Fetch (fetch)"),
    ).toBeTruthy();
    expect(
      within(table).getByText("https://search.corp.example/v1"),
    ).toBeTruthy();
    expect(within(table).getByText("github.com")).toBeTruthy();

    // Clear websearch key
    fireEvent.click(
      await screen.findByRole("button", { name: "Clear Search Key" }),
    );
    await waitFor(() =>
      expect(websearchCalls[1]).toEqual({ method: "DELETE", body: null }),
    );
  });

  it("allows adding a keyless loopback deployment without requiring an API key", async () => {
    const modelPosts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/v1/settings/models") {
          if (init?.method === "POST") {
            modelPosts.push(JSON.parse(String(init.body)));
            return Promise.resolve(json({ ok: true }));
          }
          return Promise.resolve(
            json({
              ok: true,
              body: {
                defaultDeploymentId: null,
                deployments: [],
              },
            }),
          );
        }
        if (url === "/api/v1/settings/search") {
          return Promise.resolve(json({ ok: true, body: null }));
        }
        if (url === "/api/v1/settings/external-services") {
          return Promise.resolve(
            json({ ok: true, body: { gitCredentials: [] } }),
          );
        }
        return Promise.resolve(new Response("", { status: 404 }));
      }),
    );

    renderPanel("en");
    fireEvent.click(await screen.findByRole("button", { name: "Add Model" }));
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "http://127.0.0.1:11434/v1" },
    });
    fireEvent.change(screen.getByLabelText("Model Name"), {
      target: { value: "qwen2.5-coder" },
    });
    expect(
      (screen.getByLabelText("API Key") as HTMLInputElement).required,
    ).toBe(false);
    const ackCheckbox = screen.queryByRole("checkbox", {
      name: /experimental/i,
    });
    if (ackCheckbox !== null) {
      fireEvent.click(ackCheckbox);
    }
    fireEvent.click(screen.getByRole("button", { name: "Verify & Save" }));

    await waitFor(() => expect(modelPosts).toHaveLength(1));
    expect(modelPosts[0]).toMatchObject({
      protocolFamily: "openai-responses",
      endpoint: "http://127.0.0.1:11434/v1",
      wireModelName: "qwen2.5-coder",
      setAsDefault: true,
    });
  });
});
