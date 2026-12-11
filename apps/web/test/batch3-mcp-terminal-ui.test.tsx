import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpAndPluginsPanel } from "../src/pages/settings/McpAndPluginsPanel.js";
import { WorkspaceFileBrowser } from "../src/views/WorkspaceFileBrowser.js";
import { WorkspaceTerminalPanel } from "../src/views/WorkspaceTerminalPanel.js";

describe("Batch 3 (Issues 214, 215, 216) Web UI: MCP/Plugins/Hooks & Terminal/RepoMap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("expands MCP/Plugins/Hooks panel lazily and adds an MCP server", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/v1/settings/mcp" && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                servers: [
                  {
                    id: "docs",
                    name: "docs",
                    transport: "streamable-http",
                    enabled: true,
                    url: "https://docs.example/mcp",
                    scope: "global",
                  },
                ],
                discoveredTools: [],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            body: { servers: [], discoveredTools: [], plugins: [], hooks: [] },
          }),
          { status: 200 },
        );
      });

    render(<McpAndPluginsPanel token="tok" />);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText(/展开管理/));
    await waitFor(() =>
      expect(screen.getByLabelText("MCP Server ID")).toBeTruthy(),
    );

    fireEvent.change(screen.getByLabelText("MCP Server ID"), {
      target: { value: "docs" },
    });
    fireEvent.change(screen.getByLabelText("MCP URL or Command"), {
      target: { value: "https://docs.example/mcp" },
    });
    fireEvent.click(screen.getByText("添加 MCP"));

    await waitFor(() =>
      expect(screen.getByText(/docs \[streamable-http\]/)).toBeTruthy(),
    );
  });

  it("runs a workspace terminal command and scans Repo Map symbols", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/v1/workspaces/ws_1/terminal") {
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              ok: true,
              exitCode: 0,
              stdout: "all tests passed\n",
              stderr: "",
              truncated: false,
              background: false,
            },
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/workspaces/ws_1/code-intelligence") {
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              workspaceId: "ws_1",
              fileCount: 3,
              symbolCount: 2,
              repoMapMarkdown: "- `src/main.ts`\n  - export function boot (L1)",
              symbols: [],
              diagnostics: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, body: { processes: [] } }),
        { status: 200 },
      );
    });

    render(<WorkspaceTerminalPanel workspaceId="ws_1" token="tok" />);
    fireEvent.change(screen.getByLabelText("Terminal command"), {
      target: { value: "pnpm test" },
    });
    fireEvent.click(screen.getByText("运行"));
    await waitFor(() =>
      expect(screen.getByText(/all tests passed/)).toBeTruthy(),
    );

    render(<WorkspaceFileBrowser workspaceId="ws_1" token="tok" compact />);
    fireEvent.click(screen.getByRole("button", { name: "代码索引" }));
    await waitFor(() =>
      expect(screen.getByText(/export function boot/)).toBeTruthy(),
    );
  });
});
