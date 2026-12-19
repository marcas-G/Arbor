// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceTerminalPanel } from "../src/views/WorkspaceTerminalPanel.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const makeSseResponse = (
  chunks: ReadonlyArray<string>,
  holdOpen?: { readonly promise: Promise<void> },
): Response => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (holdOpen !== undefined) {
        await holdOpen.promise;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
};

describe("Pillar 3B — Streaming Session-Aware Web Terminal UI", () => {
  it("hydrates cwd from /terminal/session, renders SSE chunks live, updates cwd after cd, and calls /terminal/cancel on Cancel", async () => {
    let releaseLongStream: (() => void) | undefined;
    const cancelCalls: Array<{ readonly url: string; readonly body: string }> =
      [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/background-processes")) {
        return new Response(
          JSON.stringify({
            ok: true,
            body: {
              processes: [],
              terminalSession: {
                workspaceId: "ws_stream",
                cwd: "packages/web",
                envKeys: [],
                running: false,
                activeRunId: null,
                activeCommand: null,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/terminal/cancel")) {
        cancelCalls.push({ url, body: String(init?.body ?? "") });
        releaseLongStream?.();
        return new Response(
          JSON.stringify({
            ok: true,
            body: { cancelled: true, runId: "trun_long_1" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/terminal/stream")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          readonly command?: string;
        };
        if (parsed.command === "cd src") {
          return makeSseResponse([
            `event: start\ndata: ${JSON.stringify({ runId: "trun_1", cwd: "packages/web", command: "cd src" })}\n\n`,
            `event: stdout\ndata: ${JSON.stringify({ text: "entered src\n" })}\n\n`,
            `event: exit\ndata: ${JSON.stringify({ runId: "trun_1", processId: "trun_1", exitCode: 0, cwd: "packages/web/src", truncated: false, background: false })}\n\n`,
          ]);
        }
        const holdPromise = new Promise<void>((resolve) => {
          releaseLongStream = resolve;
        });
        return makeSseResponse(
          [
            `event: start\ndata: ${JSON.stringify({ runId: "trun_long_1", cwd: "packages/web/src", command: "pnpm watch" })}\n\n`,
            `event: stdout\ndata: ${JSON.stringify({ text: "watching files...\n" })}\n\n`,
          ],
          { promise: holdPromise },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, body: { processes: [] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    render(<WorkspaceTerminalPanel workspaceId="ws_stream" token="tok" />);

    await waitFor(() =>
      expect(screen.getByTestId("terminal-session-cwd").textContent).toContain(
        "packages/web",
      ),
    );

    const input = screen.getByLabelText("Terminal command");
    fireEvent.change(input, { target: { value: "cd src" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(screen.getByTestId("terminal-session-cwd").textContent).toContain(
        "packages/web/src",
      ),
    );
    expect(screen.getByText(/entered src/)).toBeTruthy();

    fireEvent.change(input, { target: { value: "pnpm watch" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(screen.getByText(/watching files/)).toBeTruthy(),
    );
    expect(screen.getByTestId("terminal-streaming-badge")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /取消|Cancel/u }));

    await waitFor(() => expect(cancelCalls.length).toBe(1));
    expect(cancelCalls[0]?.body).toContain("trun_long_1");
  });
});
