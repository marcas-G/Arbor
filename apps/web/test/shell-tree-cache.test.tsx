import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TreePage } from "../src/pages/tree/TreePage.js";
import { AppProviders } from "../src/providers/AppProviders.js";
import { AppShell } from "../src/shell/AppShell.js";
import { treeTypical } from "./fixtures/views.js";

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("AppShell SideRail passive cache observer", () => {
  it("populates attention and queue count badges from depth-keyed /tree cache without premature /views/attention requests", async () => {
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send(): void {}
      close(): void {}
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input.toString();
        urls.push(url);
        if (url === "/projects") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                projects: [
                  {
                    projectId: "prj_1",
                    name: "演示项目",
                    lifecycle: "Open",
                    rootWorkspaceId: "ws_018f6a2e-0000-7000-8000-000000000001",
                    revision: 0,
                    updatedAt: "2026-10-10T00:00:00.000Z",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url === "/views/responsibility-tree") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { value: treeTypical, watermark: 1 },
            }),
            { status: 200 },
          );
        }
        throw new Error(`unexpected fetch url: ${url}`);
      }),
    );
    window.history.replaceState(null, "", "/p/prj_1/tree");
    render(
      <AppProviders>
        <AppShell
          pageFor={(route) =>
            route.name === "tree" ? <TreePage route={route} /> : null
          }
        />
      </AppProviders>,
    );
    expect(
      await screen.findByText("平台根工作区", {}, { timeout: 5000 }),
    ).toBeTruthy();
    const nav = within(screen.getByRole("navigation", { name: "主导航" }));
    await waitFor(
      () => {
        const attentionLink = nav.getByRole("link", { name: /关注事项/ });
        const queueLink = nav.getByRole("link", { name: /待处理/ });
        expect(attentionLink.textContent).toContain("2");
        expect(queueLink.textContent).toContain("1");
      },
      { timeout: 5000 },
    );
    expect(urls.some((url) => url === "/views/attention")).toBe(false);
  });
});
