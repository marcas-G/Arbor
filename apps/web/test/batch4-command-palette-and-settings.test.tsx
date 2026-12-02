import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRoutingSchedulesPanel } from "../src/pages/settings/MemoryRoutingSchedulesPanel.js";
import { CommandPaletteDialog } from "../src/shell/CommandPaletteDialog.js";

describe("Batch 4 (Issues 217, 218) Web UI: Cmd+K Command Palette & Platform Ops Panel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens Command Palette on Ctrl+K and displays global search hits", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          body: {
            query: "auth",
            hits: [
              {
                kind: "work",
                id: "wrk_1",
                projectId: "prj_1",
                workspaceId: "ws_1",
                title: "Fix auth refresh",
                snippet: "Refresh OAuth tokens safely",
                updatedAt: "2026-12-03T00:00:00Z",
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    render(<CommandPaletteDialog projectId="prj_1" token="tok" />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    const input = await screen.findByLabelText("Global command search");
    fireEvent.change(input, { target: { value: "auth" } });
    await waitFor(() =>
      expect(screen.getByText(/Fix auth refresh/)).toBeTruthy(),
    );
  });

  it("expands Platform Ops lazily, discovers Ollama models, and runs benchmark evals", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/host-config/ollama") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                reachable: true,
                models: [
                  { name: "llama3.3:latest", sizeBytes: 1000, modifiedAt: "" },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url === "/host-workspace/evals") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                suiteId: "workspace-eval",
                totalCases: 2,
                passedCases: 2,
                passRate: 1,
                avgLatencyMs: 5,
                totalTokens: 240,
                passed: true,
                markdownSummary: "# Eval Scorecard: workspace-eval\nPASS",
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              entries: [],
              roleBindings: {},
              ollamaBaseUrl: "http://127.0.0.1:11434",
              schedules: [],
            },
          }),
          { status: 200 },
        );
      });

    render(<MemoryRoutingSchedulesPanel token="tok" />);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText(/展开平台能力/));
    await waitFor(() =>
      expect(screen.getByText(/扫描本地 Ollama 模型/)).toBeTruthy(),
    );

    fireEvent.click(screen.getByText(/扫描本地 Ollama 模型/));
    await waitFor(() =>
      expect(screen.getByText(/llama3\.3:latest/)).toBeTruthy(),
    );

    fireEvent.click(screen.getByText(/运行基准评测/));
    await waitFor(() =>
      expect(screen.getByText(/# Eval Scorecard: workspace-eval/)).toBeTruthy(),
    );
  });
});
