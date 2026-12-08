import { describe, expect, it } from "vitest";
import {
  discoverCdpTargets,
  SandboxedBrowserClient,
  validateBrowserNavigationUrl,
} from "../src/index.js";

describe("Batch 4 (Issue 218): Sandboxed CDP browser automation", () => {
  it("enforces URL safety (blocks metadata hosts, non-HTTP schemes, and unopted loopback)", () => {
    expect(validateBrowserNavigationUrl("file:///etc/passwd").ok).toBe(false);
    expect(
      validateBrowserNavigationUrl("http://169.254.169.254/latest/meta-data/")
        .ok,
    ).toBe(false);
    expect(validateBrowserNavigationUrl("http://127.0.0.1:3000").ok).toBe(
      false,
    );
    expect(
      validateBrowserNavigationUrl("http://127.0.0.1:3000", {
        allowLoopback: true,
      }).ok,
    ).toBe(true);
    expect(validateBrowserNavigationUrl("https://example.com").ok).toBe(true);

    // R8.2: [::1] bracket stripping, strict private/IPv4-mapped IPv6 blocking
    expect(validateBrowserNavigationUrl("http://[::1]:3000/").ok).toBe(false);
    expect(
      validateBrowserNavigationUrl("http://[::1]:3000/", {
        allowLoopback: true,
      }).ok,
    ).toBe(true);
    for (const blocked of [
      "http://[::ffff:7f00:1]:3000/",
      "http://[::ffff:127.0.0.1]:3000/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
    ]) {
      expect(
        validateBrowserNavigationUrl(blocked, { allowLoopback: true }).ok,
        blocked,
      ).toBe(false);
    }
  });

  it("R8.2: enforces bounded timeout on discoverCdpTargets", async () => {
    await expect(
      discoverCdpTargets(
        "http://127.0.0.1:9222",
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            });
          }),
        { timeoutMs: 25 },
      ),
    ).rejects.toThrow(/timed out/i);
  });

  it("discovers CDP targets and executes navigate, screenshot, evaluate & DOM summary", async () => {
    const targets = await discoverCdpTargets(
      "http://127.0.0.1:9222",
      async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              id: "tab-1",
              title: "App",
              url: "https://example.com",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-1",
            },
          ]),
      }),
    );
    expect(targets).toHaveLength(1);

    const client = new SandboxedBrowserClient({
      sendCommand: async (method) => {
        if (method === "Page.navigate") {
          return { id: 1, result: { frameId: "frame-1" } };
        }
        if (method === "Page.captureScreenshot") {
          return { id: 2, result: { data: "iVBORw==" } };
        }
        return {
          id: 3,
          result: { result: { value: { title: "Example", text: "Hello" } } },
        };
      },
    });
    const nav = await client.navigate("https://example.com");
    expect(nav.frameId).toBe("frame-1");
    const shot = await client.captureScreenshot("png");
    expect(shot.mediaType).toBe("image/png");
    expect(shot.base64Data).toBe("iVBORw==");
    const dom = await client.readDomSummary();
    expect(dom).toContain("Example");
  });
});
