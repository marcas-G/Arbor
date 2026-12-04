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
import { resetModelConfigurationEvents } from "../src/api/modelConfigurationEvents.js";
import { SubmitHumanMessageForm } from "../src/commands/forms/SubmitHumanMessageForm.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { BootstrapPage } from "../src/pages/bootstrap/BootstrapPage.js";
import {
  MODEL_ONBOARDING_STORAGE_KEY,
  ModelSetupGate,
} from "../src/pages/ModelSetupGate.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { ProjectPanel } from "../src/shell/ProjectPanel.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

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

describe("ModelSetupGate — daemon restart recovery, folder browse CTA, and settings handoff", () => {
  it("completes real daemon restarting: true flow in place without window.location.reload, preserving unsent composer draft", async () => {
    let modelConfigured = false;
    let pollCount = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/model-setup") {
        if (init?.method === "POST") {
          return Promise.resolve(json({ ok: true, restarting: true }));
        }
        if (!modelConfigured) {
          pollCount += 1;
          if (pollCount >= 2) {
            modelConfigured = true;
            return Promise.resolve(
              json({ configured: true, model: "gpt-4.1" }),
            );
          }
          return Promise.resolve(json({ configured: false }));
        }
        return Promise.resolve(json({ configured: true, model: "gpt-4.1" }));
      }
      if (url === "/commands") {
        if (!modelConfigured) {
          return Promise.resolve(
            json(
              { ok: false, problem: { code: "model/configuration-required" } },
              503,
            ),
          );
        }
        const envelope = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return Promise.resolve(
          json({
            ok: true,
            status: 200,
            body: { commandId: envelope.commandId, resolution: "Committed" },
          }),
        );
      }
      return Promise.resolve(json({}, 404));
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
              projectId="prj_restart"
              targetWorkspaceId="ws_root"
            />
          </ModelSetupGate>
        </QueryClientProvider>
      </I18nProvider>,
    );

    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: "重启守护进程后也不应丢失的草稿" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    const inlineAlert = await screen.findByRole("alert", {}, { timeout: 5000 });
    fireEvent.click(
      within(inlineAlert).getByRole("button", { name: "前往配置模型" }),
    );
    const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
    fireEvent.change(within(dialog).getByLabelText("模型名称"), {
      target: { value: "gpt-4.1" },
    });
    fireEvent.change(within(dialog).getByLabelText("API Key"), {
      target: { value: "sk-restart-preserve" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "连接并保存" }));

    expect(
      await within(dialog).findByText(
        /正在重新连接 Arbor/,
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(
      (
        within(dialog).getByRole("button", {
          name: "关闭",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
      timeout: 5000,
    });
    expect(textarea.value).toBe("重启守护进程后也不应丢失的草稿");
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  it("surfaces Configure Model CTA inside folder browse & ProjectPanel when unconfigured, and handles Vite 500 proxy errors when offline", async () => {
    let phase: "unconfigured" | "offline-500" | "ready" = "unconfigured";
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/model-setup") {
        if (init?.method === "POST") {
          phase = "ready";
          return Promise.resolve(json({ ok: true, restarting: false }));
        }
        if (phase === "offline-500") {
          return Promise.resolve(new Response("proxy error", { status: 500 }));
        }
        return Promise.resolve(
          json(
            phase === "ready"
              ? { configured: true, model: "deepseek-chat" }
              : { configured: false },
          ),
        );
      }
      if (phase === "offline-500") {
        return Promise.resolve(new Response("proxy error", { status: 500 }));
      }
      if (phase === "unconfigured") {
        return Promise.resolve(
          json(
            { ok: false, problem: { code: "model/configuration-required" } },
            503,
          ),
        );
      }
      if (url.startsWith("/project-directories")) {
        return Promise.resolve(
          json({
            ok: true,
            body: {
              path: "/home/dev",
              parent: "/home",
              entries: [{ name: "arbor-app", path: "/home/dev/arbor-app" }],
              truncated: false,
            },
          }),
        );
      }
      if (url === "/project-resources") {
        return Promise.resolve(
          json({
            ok: true,
            body: { profiles: [], directorySelectionSupported: true },
          }),
        );
      }
      return Promise.resolve(json({ ok: true, body: { projects: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <ThemeProvider>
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
                <ProjectPanel
                  open={true}
                  route={null}
                  onClose={vi.fn()}
                  onProjectCreated={vi.fn()}
                />
              </ModelSetupGate>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const panelDialog = await screen.findByRole("dialog", { name: "项目" });
    expect(
      await within(panelDialog).findByRole("button", { name: "前往配置模型" }),
    ).toBeTruthy();
    fireEvent.click(
      within(panelDialog).getByRole("button", { name: "新建项目" }),
    );
    expect(await within(panelDialog).findByLabelText("项目目录")).toBeTruthy();

    fireEvent.click(
      within(panelDialog).getByRole("button", { name: "浏览文件夹" }),
    );
    const browseRegion = within(panelDialog).getByRole("region", {
      name: "选择文件夹",
    });
    fireEvent.click(
      await within(browseRegion).findByRole("button", { name: "前往配置模型" }),
    );

    const setupDialog = await screen.findByRole("dialog", {
      name: "配置 Arbor 的模型",
    });
    fireEvent.change(within(setupDialog).getByLabelText("协议族"), {
      target: { value: "anthropic-messages" },
    });
    fireEvent.change(within(setupDialog).getByLabelText("服务商预设"), {
      target: { value: "deepseek" },
    });
    fireEvent.change(within(setupDialog).getByLabelText("API Key"), {
      target: { value: "sk-browse-recover" },
    });
    fireEvent.click(
      within(setupDialog).getByRole("button", { name: "连接并保存" }),
    );

    expect(
      await within(browseRegion).findByRole(
        "button",
        { name: "arbor-app" },
        { timeout: 5000 },
      ),
    ).toBeTruthy();

    phase = "offline-500";
    fireEvent.change(within(panelDialog).getByLabelText("项目目录"), {
      target: { value: "/home/dev/test" },
    });
    fireEvent.click(
      within(panelDialog).getByRole("button", { name: "创建项目" }),
    );
    expect(
      await within(panelDialog).findByText(
        "暂时无法读取模型配置，请确认 Arbor 服务已启动。",
      ),
    ).toBeTruthy();
  });

  it("closes StudioSettingsModal cleanly when opening ModelSetupGate from legacy single-model settings", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/model-setup") {
          return Promise.resolve(json({ configured: false }));
        }
        return Promise.resolve(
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
        );
      }),
    );
    localStorage.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");
    let settingsOpen = true;
    const onOpenChange = vi.fn((next: boolean) => {
      settingsOpen = next;
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <ThemeProvider>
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
                <StudioSettingsModal
                  open={settingsOpen}
                  onOpenChange={onOpenChange}
                  projectId={null}
                />
              </ModelSetupGate>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const settingsDialog = await screen.findByRole("dialog", {
      name: "设置",
    });
    const configureBtn = await within(settingsDialog).findByRole("button", {
      name: "前往配置模型",
    });
    fireEvent.click(configureBtn);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    rerender(
      <ThemeProvider>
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
                <StudioSettingsModal
                  open={settingsOpen}
                  onOpenChange={onOpenChange}
                  projectId={null}
                />
              </ModelSetupGate>
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    expect(
      await screen.findByRole("dialog", { name: "配置 Arbor 的模型" }),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
  });
});
