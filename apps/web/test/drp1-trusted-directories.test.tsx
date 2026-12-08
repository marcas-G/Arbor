import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import { SessionProvider } from "../src/session/SessionContext.js";
import { StudioSettingsModal } from "../src/studio/StudioSettingsModal.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DRP-1: StudioSettingsModal workspace trust toggle", () => {
  it("displays trust status and toggles trust/revoke via /api/v1/settings/trusted-directories", async () => {
    let isTrusted = false;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/projects") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                projects: [
                  {
                    projectId: "prj_1",
                    name: "Demo",
                    lifecycle: "Open",
                    rootWorkspaceId: "ws_1",
                    revision: 0,
                    updatedAt: "t",
                    directoryPath: "/home/dev/demo-repo",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("/api/v1/settings/trusted-directories")) {
          if ((init?.method ?? "GET") === "POST") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              readonly action?: string;
              readonly path?: string;
            };
            isTrusted = parsed.action !== "revoke";
            return new Response(
              JSON.stringify({
                ok: true,
                status: 200,
                body: {
                  path: parsed.path,
                  trusted: isTrusted,
                  trustedRoots: isTrusted ? ["/home/dev/demo-repo"] : [],
                },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                path: "/home/dev/demo-repo",
                trusted: isTrusted,
                trustedRoots: isTrusted ? ["/home/dev/demo-repo"] : [],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: { deployments: [] } }),
          { status: 200 },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <I18nProvider>
        <ThemeProvider>
          <SessionProvider>
            <QueryClientProvider client={queryClient}>
              <StudioSettingsModal
                open
                onOpenChange={() => undefined}
                projectId="prj_1"
                initialSection="preferences"
              />
            </QueryClientProvider>
          </SessionProvider>
        </ThemeProvider>
      </I18nProvider>,
    );

    const statusBadge = await screen.findByTestId(
      "project-directory-trust-status",
    );
    expect(statusBadge.textContent).toBe("Untrusted");

    fireEvent.click(
      screen.getByRole("button", { name: "Trust this directory" }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("project-directory-trust-status").textContent,
      ).toBe("Trusted"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Revoke trust" }));
    await waitFor(() =>
      expect(
        screen.getByTestId("project-directory-trust-status").textContent,
      ).toBe("Untrusted"),
    );
  });
});
