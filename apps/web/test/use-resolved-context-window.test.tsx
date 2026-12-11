import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostModelsSnapshot } from "../src/api/hostConfig.js";
import { useResolvedContextWindow } from "../src/commands/forms/useComposerQueriesAndMentions.js";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { StudioTopologyCanvas } from "../src/studio/StudioTopologyCanvas.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";
import { treeTypical } from "./fixtures/views.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function ContextWindowProbe({ token }: { readonly token: string }) {
  const tokens = useResolvedContextWindow(undefined, token);
  return <span data-testid="context-window">{tokens}</span>;
}

function SiblingModelsQuery({
  token,
  snapshot,
}: {
  readonly token: string;
  readonly snapshot: HostModelsSnapshot;
}) {
  const query = useQuery({
    queryKey: ["host-config", "models", token],
    queryFn: async () => snapshot,
  });
  return (
    <span data-testid="sibling-status">
      {query.isSuccess ? "loaded" : "loading"}
    </span>
  );
}

describe("Live audit polish — useResolvedContextWindow & StudioTopologyCanvas", () => {
  it("emits ZERO console.error calls when mounting a second useQuery(['host-config', 'models', token]) component alongside useResolvedContextWindow", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const snapshot: HostModelsSnapshot = {
      ok: true,
      mode: "multi-model",
      activeDeploymentId: "dep_gemini",
      deployments: [
        {
          deploymentId: "dep_gemini",
          label: "Gemini",
          protocol: "google-gemini",
          endpoint: "https://generativelanguage.googleapis.com/v1beta",
          model: "gemini-2.5-pro",
          isDefault: true,
          qualification: "Verified",
          hasConfiguredKey: true,
          lastCheckStatus: "ok",
        },
      ],
    };

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ContextWindowProbe token="tok_audit" />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("context-window").textContent).toBe("128000");

    // Mount sibling component whose useQuery attaches an observer synchronously during render
    rerender(
      <QueryClientProvider client={client}>
        <ContextWindowProbe token="tok_audit" />
        <SiblingModelsQuery token="tok_audit" snapshot={snapshot} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("sibling-status").textContent).toBe("loaded"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("context-window").textContent).toBe("1000000"),
    );

    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("wraps ReactFlow in an absolute inset-0 box and hides attribution via proOptions without CSS hiding", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider
              value={{
                token: "tok_topo",
                actor: "user:local",
                projectId: "prj_topo",
                unauthenticatedProblem: null,
                setSession: () => undefined,
                clearSession: () => undefined,
                setProjectId: () => undefined,
                reportUnauthenticated: () => undefined,
              }}
            >
              <StudioTopologyCanvas
                nodes={treeTypical.nodes}
                selectedWorkspaceId={null}
                onSelectWorkspace={() => undefined}
              />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const flowEl = container.querySelector(".react-flow");
    expect(flowEl).not.toBeNull();
    expect(flowEl?.parentElement?.className).toContain("absolute");
    expect(flowEl?.parentElement?.className).toContain("inset-0");
    expect(container.querySelector(".react-flow__attribution")).toBeNull();

    const studioCss = readFileSync(
      join(process.cwd(), "src", "styles", "studio.css"),
      "utf8",
    );
    expect(studioCss).not.toContain("react-flow__attribution");

    const attributionWarnings = warnSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("attribution"),
    );
    expect(attributionWarnings).toHaveLength(0);
  });
});
