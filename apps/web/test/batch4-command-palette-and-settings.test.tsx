import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRoutingSchedulesPanel } from "../src/pages/settings/MemoryRoutingSchedulesPanel.js";
import { StudioCommandPalette } from "../src/studio/StudioCommandPalette.js";

describe("Batch 4 (Issues 217, 218) Web UI: Cmd+K Command Palette & Platform Ops Panel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("displays global search hits in StudioCommandPalette", async () => {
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

    render(
      <StudioCommandPalette
        open
        onOpenChange={() => undefined}
        route={null}
        token="tok"
        workspaces={[]}
        onOpenProjects={() => undefined}
        onOpenSettingsModal={() => undefined}
      />,
    );

    const input = await screen.findByPlaceholderText(/搜索|Search|命令/u);
    fireEvent.change(input, { target: { value: "auth" } });
    await waitFor(() =>
      expect(screen.getByText(/Fix auth refresh/)).toBeTruthy(),
    );
  });

  it("expands Platform Ops lazily, discovers Ollama models, and lists added schedules", async () => {
    let savedSchedules: Array<{
      readonly id: string;
      readonly name: string;
      readonly workspaceId: string;
      readonly cronExpression: string;
      readonly prompt: string;
      readonly enabled: boolean;
      readonly lastRunAt: string | null;
    }> = [];

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/v1/settings/ollama") {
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
        if (url === "/api/v1/settings/schedules" && init?.method === "POST") {
          savedSchedules = [
            {
              id: "cron_1",
              name: "Daily summary",
              workspaceId: "ws_root_1",
              cronExpression: "0 9 * * 1-5",
              prompt: "Daily summary",
              enabled: true,
              lastRunAt: null,
            },
          ];
          return new Response(
            JSON.stringify({
              ok: true,
              body: { schedules: savedSchedules },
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
              schedules: savedSchedules,
            },
          }),
          { status: 200 },
        );
      });

    render(<MemoryRoutingSchedulesPanel token="tok" workspaceId="ws_root_1" />);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText(/展开平台能力/));
    await waitFor(() =>
      expect(screen.getByText(/扫描本地 Ollama 模型/)).toBeTruthy(),
    );

    fireEvent.click(screen.getByText(/扫描本地 Ollama 模型/));
    await waitFor(() =>
      expect(screen.getByText(/llama3\.3:latest/)).toBeTruthy(),
    );

    const promptInput = screen.getByLabelText("Scheduled prompt");
    fireEvent.change(promptInput, { target: { value: "Daily summary" } });
    fireEvent.click(screen.getByText(/添加定时任务/));
    await waitFor(() => {
      expect(screen.getByText(/Daily summary/)).toBeTruthy();
      expect(screen.getByText(/0 9 \* \* 1-5/)).toBeTruthy();
    });
  });
});
