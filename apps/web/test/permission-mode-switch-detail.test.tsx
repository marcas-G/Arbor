import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionModeSwitch } from "../src/components/PermissionModeSwitch.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { detailTypical } from "./fixtures/views.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sessionValue: SessionContextValue = {
  token: "tok_test",
  actor: "user:local",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

describe("PermissionModeSwitch with explicit detail prop", () => {
  it("fetches workspace-permission-mode even when detail prop is explicitly provided", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        requestedUrls.push(url);
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              workspaceId: "ws_1",
              configuredMode: "Ask",
              effectiveMode: "Ask",
              inheritedPlanOnly: false,
              sandboxRevoked: false,
              permissionGrants: [],
              rememberedShellPatterns: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue}>
              <PermissionModeSwitch
                projectId="prj_1"
                workspaceId="ws_1"
                detail={detailTypical}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await waitFor(() =>
      expect(
        requestedUrls.some((u) =>
          u.includes("/api/v1/workspaces/ws_1/permission-mode"),
        ),
      ).toBe(true),
    );
  });
});
