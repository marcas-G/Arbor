import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SandboxHandle,
  ToolExecutionContext,
  ToolIntent,
} from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROWSER_DEFINITION,
  type BrowserInspectionDriver,
  CODE_INTELLIGENCE_DEFINITION,
  encodeLspFrame,
  type LspCodeIntelligenceProvider,
  LspStreamSession,
  makeBrowserExecutor,
  makeCodeIntelligenceExecutor,
  parseLspFrames,
  validateBrowserTargetUrl,
} from "../src/index.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const makeStubContext = (workspaceId = "ws_test"): ToolExecutionContext =>
  ({
    workspaceId,
    projectId: "prj_test",
    executionId: "exe_test",
    invocationId: "inv_test",
  }) as unknown as ToolExecutionContext;

const makeStubSandbox = (rootPath: string): SandboxHandle =>
  ({
    handleId: "sbx_test",
    rootPath,
    mounts: [{ ref: "workspace", rootPath, access: "ReadWrite" }],
    writableRegions: [],
  }) as unknown as SandboxHandle;

const makeIntent = (toolName: string, args: unknown): ToolIntent =>
  ({
    invocationId: "inv_test",
    toolName,
    toolVersion: "1",
    argumentsJson: JSON.stringify(args),
  }) as unknown as ToolIntent;

describe("Pillar 2A — LspStreamSession & code_intelligence LSP integration", () => {
  it("frames JSON-RPC 2.0 Content-Length messages, answers server-initiated requests, and captures publishDiagnostics", async () => {
    const dataListeners: Array<(chunk: Buffer) => void> = [];
    const closeListeners: Array<() => void> = [];
    const receivedByServer: Array<Record<string, unknown>> = [];
    let closed = false;

    const pushToClient = (payload: Buffer): void => {
      // Split arbitrarily across chunk boundaries to prove incremental framing works.
      const mid = Math.floor(payload.byteLength / 2);
      for (const listener of dataListeners) {
        listener(payload.subarray(0, mid));
        listener(payload.subarray(mid));
      }
    };

    const session = new LspStreamSession(
      {
        write: (chunk) => {
          const { messages } = parseLspFrames(chunk);
          for (const msg of messages) {
            receivedByServer.push(msg as unknown as Record<string, unknown>);
            if (msg.method === "initialize" && msg.id !== undefined) {
              // Simulate a server-initiated workspace/configuration request before replying to initialize.
              pushToClient(
                encodeLspFrame({
                  jsonrpc: "2.0",
                  id: "srv-1",
                  method: "workspace/configuration",
                  params: { items: [{}] },
                }),
              );
              pushToClient(
                encodeLspFrame({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { capabilities: { hoverProvider: true } },
                }),
              );
            } else if (msg.method === "textDocument/didOpen") {
              pushToClient(
                encodeLspFrame({
                  jsonrpc: "2.0",
                  method: "textDocument/publishDiagnostics",
                  params: {
                    uri: "file:///repo/src/app.ts",
                    diagnostics: [
                      {
                        range: { start: { line: 4, character: 2 } },
                        severity: 1,
                        code: "TS2322",
                        source: "ts",
                        message: "Type mismatch",
                      },
                    ],
                  },
                }),
              );
            } else if (
              msg.method === "textDocument/hover" &&
              msg.id !== undefined
            ) {
              pushToClient(
                encodeLspFrame({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    contents: {
                      kind: "markdown",
                      value: "const count: number",
                    },
                  },
                }),
              );
            } else if (msg.method === "shutdown" && msg.id !== undefined) {
              pushToClient(
                encodeLspFrame({ jsonrpc: "2.0", id: msg.id, result: null }),
              );
            }
          }
        },
        onData: (cb) => dataListeners.push(cb),
        onClose: (cb) => closeListeners.push(cb),
        close: () => {
          closed = true;
          for (const cb of closeListeners) cb();
        },
      },
      "/repo",
    );

    await session.ensureInitialized("file:///repo");
    // Verify client replied to the server-initiated workspace/configuration request!
    expect(
      receivedByServer.some((m) => m.id === "srv-1" && Array.isArray(m.result)),
    ).toBe(true);

    session.syncDocument(
      "file:///repo/src/app.ts",
      "typescript",
      "const x = 1;",
    );
    const diags = session.getPublishedDiagnostics("file:///repo/src/app.ts");
    expect(diags).toHaveLength(1);
    expect(diags[0]?.line).toBe(5);
    expect(diags[0]?.message).toContain("TS2322");

    const hover = await session.request<{
      readonly contents: { readonly value: string };
    }>("textDocument/hover", {
      textDocument: { uri: "file:///repo/src/app.ts" },
      position: { line: 0, character: 6 },
    });
    expect(hover.contents.value).toBe("const count: number");

    await session.shutdownAndClose();
    expect(closed).toBe(true);
  });

  it("reports engine='lsp' when LSP provider answers and explicitly falls back to engine='fallback-ast' on miss", async () => {
    const ws = makeTempDir("arbor-ci-lsp-");
    writeFileSync(
      join(ws, "index.ts"),
      "export function computeTotal(a: number, b: number): number { return a + b; }\n",
      "utf8",
    );

    const mockProvider: LspCodeIntelligenceProvider = {
      query: async (input) => {
        if (input.action === "hover") {
          return {
            ok: true,
            serverName: "mock-ts-lsp",
            hover: {
              contents: "function computeTotal(a: number, b: number): number",
              path: "index.ts",
              line: 1,
              column: 17,
            },
          };
        }
        return { ok: false, reason: "server does not support action" };
      },
    };

    const executor = makeCodeIntelligenceExecutor({
      lspProvider: mockProvider,
    });
    const hoverRes = await Effect.runPromise(
      executor.execute({
        intent: makeIntent("code_intelligence", {
          action: "hover",
          path: "index.ts",
          symbol: "computeTotal",
        }),
        definition: CODE_INTELLIGENCE_DEFINITION,
        context: makeStubContext(),
        sandbox: makeStubSandbox(ws),
        regions: [],
      }),
    );
    expect(hoverRes.settlement._tag).toBe("Success");
    const hoverBody = JSON.parse(hoverRes.observation.text) as {
      readonly engine: string;
      readonly serverName: string;
      readonly hover: { readonly contents: string };
    };
    expect(hoverBody.engine).toBe("lsp");
    expect(hoverBody.serverName).toBe("mock-ts-lsp");
    expect(hoverBody.hover.contents).toContain("computeTotal");

    const symsRes = await Effect.runPromise(
      executor.execute({
        intent: makeIntent("code_intelligence", {
          action: "symbols",
          path: "index.ts",
        }),
        definition: CODE_INTELLIGENCE_DEFINITION,
        context: makeStubContext(),
        sandbox: makeStubSandbox(ws),
        regions: [],
      }),
    );
    expect(symsRes.settlement._tag).toBe("Success");
    const symsBody = JSON.parse(symsRes.observation.text) as {
      readonly engine: string;
      readonly lspFallbackReason?: string;
      readonly symbols: ReadonlyArray<{ readonly name: string }>;
    };
    expect(symsBody.engine).toBe("fallback-ast");
    expect(symsBody.lspFallbackReason).toContain("does not support");
    expect(symsBody.symbols.some((s) => s.name === "computeTotal")).toBe(true);
  });
});

describe("Pillar 2B — Sandboxed Headless Browser Tool URL Policy & Actions", () => {
  it("enforces strict URL policy: allows active workspace preview ports & validated https://, blocks file://, private IPs, metadata, and unapproved loopback ports", async () => {
    const allowedPorts = new Set([41234]);
    const validatePublic = async (url: string) =>
      !url.includes("evil-private.example");

    expect(
      (
        await validateBrowserTargetUrl(
          "http://127.0.0.1:41234/dashboard",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await validateBrowserTargetUrl(
          "http://127.0.0.1:9999/secret",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateBrowserTargetUrl(
          "file:///etc/passwd",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateBrowserTargetUrl(
          "http://169.254.169.254/latest/meta-data/",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateBrowserTargetUrl(
          "http://example.com/",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateBrowserTargetUrl(
          "https://evil-private.example/internal",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateBrowserTargetUrl(
          "https://docs.example.org/guide",
          allowedPorts,
          validatePublic,
        )
      ).ok,
    ).toBe(true);
  });

  it("fails closed when disabled or unavailable, and persists screenshot PNG to blob store when active", async () => {
    const ws = makeTempDir("arbor-browser-tool-");

    // Disabled fails closed cleanly.
    const disabledExec = makeBrowserExecutor({ isEnabled: () => false });
    const disabledRes = await Effect.runPromise(
      disabledExec.execute({
        intent: makeIntent("browser", {
          action: "navigate",
          url: "http://127.0.0.1:41234/",
        }),
        definition: BROWSER_DEFINITION,
        context: makeStubContext(),
        sandbox: makeStubSandbox(ws),
        regions: [],
      }),
    );
    expect(disabledRes.settlement._tag).toBe("ExpectedFailure");
    expect(disabledRes.observation.text).toContain("browser/disabled");

    // Active driver persists PNG screenshot and enforces preview port allowlist.
    const storedBlobs: Uint8Array[] = [];
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const stubDriver: BrowserInspectionDriver = {
      isAvailable: () => true,
      executeAction: async (input) => {
        if (input.action === "navigate") {
          return { ok: true, url: input.url ?? "", title: "Preview App" };
        }
        if (input.action === "screenshot") {
          return {
            ok: true,
            url: "http://127.0.0.1:41234/",
            title: "Preview App",
            screenshotPng: fakePng,
          };
        }
        return { ok: true, closed: true };
      },
    };

    const exec = makeBrowserExecutor({
      driver: stubDriver,
      isEnabled: () => true,
      resolveAllowedPreviewPorts: () => new Set([41234]),
      putScreenshotBlob: async ({ bytes }) => {
        storedBlobs.push(bytes);
        return "blob_sha256_fake_png";
      },
    });

    const blockedNav = await Effect.runPromise(
      exec.execute({
        intent: makeIntent("browser", {
          action: "navigate",
          url: "http://127.0.0.1:5432/",
        }),
        definition: BROWSER_DEFINITION,
        context: makeStubContext(),
        sandbox: makeStubSandbox(ws),
        regions: [],
      }),
    );
    expect(blockedNav.settlement._tag).toBe("ExpectedFailure");
    expect(blockedNav.observation.text).toContain("browser/url-blocked");

    const shotRes = await Effect.runPromise(
      exec.execute({
        intent: makeIntent("browser", { action: "screenshot", fullPage: true }),
        definition: BROWSER_DEFINITION,
        context: makeStubContext(),
        sandbox: makeStubSandbox(ws),
        regions: [],
      }),
    );
    expect(shotRes.settlement._tag).toBe("Success");
    const parsed = JSON.parse(shotRes.observation.text) as {
      readonly blobRef: string;
      readonly mimeType: string;
      readonly byteSize: number;
    };
    expect(parsed.blobRef).toBe("blob_sha256_fake_png");
    expect(parsed.mimeType).toBe("image/png");
    expect(parsed.byteSize).toBe(fakePng.byteLength);
    expect(storedBlobs).toHaveLength(1);
  });
});
