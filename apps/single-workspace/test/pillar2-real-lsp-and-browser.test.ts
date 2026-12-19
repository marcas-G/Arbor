import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBlobStorePortLive } from "@arbor/blob-local";
import {
  BlobStorePort,
  type SandboxHandle,
  type ToolExecutionContext,
  type ToolIntent,
} from "@arbor/ports";
import {
  BROWSER_DEFINITION,
  CODE_INTELLIGENCE_DEFINITION,
  makeBrowserExecutor,
  makeCodeIntelligenceExecutor,
} from "@arbor/tool-runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverHeadlessBrowserExecutable,
  makeHeadlessBrowserCdpDriver,
} from "../src/transport/headless-browser-cdp.js";
import {
  discoverLspServerForFile,
  makeLspSocketCodeIntelligenceProvider,
} from "../src/transport/lsp-socket-bridge.js";
import { startWebTransport } from "../src/transport/server.js";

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

const makeStubContext = (workspaceId = "ws_real_p2"): ToolExecutionContext =>
  ({
    workspaceId,
    projectId: "prj_real_p2",
    executionId: "exe_real_p2",
    invocationId: "inv_real_p2",
  }) as unknown as ToolExecutionContext;

const makeStubSandbox = (rootPath: string): SandboxHandle =>
  ({
    handleId: "sbx_real_p2",
    rootPath,
    mounts: [{ ref: "workspace", rootPath, access: "ReadWrite" }],
    writableRegions: [],
  }) as unknown as SandboxHandle;

const makeIntent = (toolName: string, args: unknown): ToolIntent =>
  ({
    invocationId: "inv_real_p2",
    toolName,
    toolVersion: "1",
    argumentsJson: JSON.stringify(args),
  }) as unknown as ToolIntent;

describe("Pillar 2A — Real TypeScript 7 Native LSP End-to-End", () => {
  it("resolves cross-file definition, references, hover type signature, symbols, and real TS2345 diagnostics via live tsc --lsp --stdio", async () => {
    const ws = makeTempDir("arbor-real-tslsp-");
    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(ws, "math.ts"),
      "export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "main.ts"),
      'import { addNumbers } from "./math.js";\nexport const broken: number = addNumbers(1, "bad");\n',
      "utf8",
    );

    const spec = discoverLspServerForFile(ws, join(ws, "main.ts"), true);
    expect(spec).not.toBeNull();

    const provider = makeLspSocketCodeIntelligenceProvider({
      isWorkspaceRootTrusted: () => true,
    });
    const executor = makeCodeIntelligenceExecutor({ lspProvider: provider });

    try {
      const hoverRes = await Effect.runPromise(
        executor.execute({
          intent: makeIntent("code_intelligence", {
            action: "hover",
            path: "main.ts",
            line: 2,
            character: 33,
          }),
          definition: CODE_INTELLIGENCE_DEFINITION,
          context: makeStubContext(),
          sandbox: makeStubSandbox(ws),
          regions: [],
        }),
      );
      expect(hoverRes.settlement._tag).toBe("Success");
      const hoverPayload = JSON.parse(hoverRes.observation.text) as {
        readonly engine: string;
        readonly serverName: string;
        readonly hover: { readonly contents: string } | null;
      };
      expect(hoverPayload.engine).toBe("lsp");
      expect(hoverPayload.hover?.contents).toContain("addNumbers");
      expect(hoverPayload.hover?.contents).toContain("number");

      const defRes = await Effect.runPromise(
        executor.execute({
          intent: makeIntent("code_intelligence", {
            action: "definition",
            path: "main.ts",
            line: 2,
            character: 33,
            symbol: "addNumbers",
          }),
          definition: CODE_INTELLIGENCE_DEFINITION,
          context: makeStubContext(),
          sandbox: makeStubSandbox(ws),
          regions: [],
        }),
      );
      const defPayload = JSON.parse(defRes.observation.text) as {
        readonly engine: string;
        readonly definitions: ReadonlyArray<{
          readonly path: string;
          readonly line: number;
        }>;
      };
      expect(defPayload.engine).toBe("lsp");
      expect(
        defPayload.definitions.some(
          (d) => d.path === "math.ts" && d.line === 1,
        ),
      ).toBe(true);

      const refsRes = await Effect.runPromise(
        executor.execute({
          intent: makeIntent("code_intelligence", {
            action: "references",
            path: "main.ts",
            line: 2,
            character: 33,
            symbol: "addNumbers",
          }),
          definition: CODE_INTELLIGENCE_DEFINITION,
          context: makeStubContext(),
          sandbox: makeStubSandbox(ws),
          regions: [],
        }),
      );
      const refsPayload = JSON.parse(refsRes.observation.text) as {
        readonly engine: string;
        readonly references: ReadonlyArray<{ readonly path: string }>;
      };
      expect(refsPayload.engine).toBe("lsp");
      expect(refsPayload.references.some((r) => r.path === "math.ts")).toBe(
        true,
      );
      expect(refsPayload.references.some((r) => r.path === "main.ts")).toBe(
        true,
      );

      const diagRes = await Effect.runPromise(
        executor.execute({
          intent: makeIntent("code_intelligence", {
            action: "diagnostics",
            path: "main.ts",
          }),
          definition: CODE_INTELLIGENCE_DEFINITION,
          context: makeStubContext(),
          sandbox: makeStubSandbox(ws),
          regions: [],
        }),
      );
      const diagPayload = JSON.parse(diagRes.observation.text) as {
        readonly engine: string;
        readonly diagnostics: ReadonlyArray<{
          readonly severity: string;
          readonly message: string;
        }>;
      };
      expect(diagPayload.engine).toBe("lsp");
      expect(
        diagPayload.diagnostics.some(
          (d) => d.severity === "error" && d.message.includes("2345"),
        ),
      ).toBe(true);
    } finally {
      await provider.disposeAll?.();
    }
  });
});

describe("Pillar 2B — Real Headless Chromium CDP End-to-End", () => {
  const hasRealBrowser = discoverHeadlessBrowserExecutable() !== null;

  it.skipIf(!hasRealBrowser)(
    "navigates a live preview URL, clicks/fills/evaluates, captures console logs, persists PNG screenshot to BlobStorePort, and closes cleanly",
    async () => {
      const staticDir = makeTempDir("arbor-browser-static-");
      const blobDir = makeTempDir("arbor-browser-blobs-");
      mkdirSync(join(staticDir, "assets"), { recursive: true });
      writeFileSync(
        join(staticDir, "assets", "app.js"),
        `document.getElementById("applyBtn").addEventListener("click", () => {
  const val = document.getElementById("nameInput").value;
  document.getElementById("heading").textContent = "Hi " + val;
  console.log("applied-name:" + val);
});
console.log("fixture-booted");
`,
        "utf8",
      );
      writeFileSync(
        join(staticDir, "index.html"),
        `<!doctype html>
<html>
  <head><title>Arbor Preview Fixture</title></head>
  <body>
    <h1 id="heading">Initial</h1>
    <input id="nameInput" type="text" value="" />
    <button id="applyBtn">Apply</button>
    <script src="/assets/app.js"></script>
  </body>
</html>`,
        "utf8",
      );

      const fakeSql = {
        unsafe: () => Effect.succeed([{ watermark: 0 }]),
      };
      const webHandle = await startWebTransport({
        http: {
          handle: () => Effect.succeed({ ok: false, status: 404 } as never),
        } as never,
        webSocket: {
          connect: () => Effect.succeed({} as never),
        } as never,
        authenticatorConfigured: false,
        projectDirectory: { list: () => Effect.succeed([]) } as never,
        sql: fakeSql as never,
        staticRoot: staticDir,
        host: "127.0.0.1",
        port: 0,
      });

      const driver = makeHeadlessBrowserCdpDriver();
      const blobLayer = makeBlobStorePortLive(blobDir);
      const executor = makeBrowserExecutor({
        driver,
        isEnabled: () => true,
        resolveAllowedPreviewPorts: () => new Set([webHandle.port]),
        putScreenshotBlob: async ({ bytes }) =>
          String(
            await Effect.runPromise(
              Effect.gen(function* () {
                const store = yield* BlobStorePort;
                return yield* store.put(bytes);
              }).pipe(Effect.provide(blobLayer)),
            ),
          ),
      });

      try {
        const navRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", {
              action: "navigate",
              url: `http://127.0.0.1:${webHandle.port}/index.html`,
            }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        expect(navRes.settlement._tag).toBe("Success");
        const navPayload = JSON.parse(navRes.observation.text) as {
          readonly title: string;
        };
        expect(navPayload.title).toBe("Arbor Preview Fixture");

        const fillRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", {
              action: "fill",
              selector: "#nameInput",
              value: "Arbor",
            }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        expect(fillRes.settlement._tag).toBe("Success");

        const clickRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", {
              action: "click",
              selector: "#applyBtn",
            }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        expect(clickRes.settlement._tag).toBe("Success");

        const evalRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", {
              action: "evaluate",
              expression: "document.getElementById('heading').textContent",
            }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        expect(
          (
            JSON.parse(evalRes.observation.text) as {
              readonly value: string;
            }
          ).value,
        ).toBe("Hi Arbor");

        const logsRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", { action: "console_logs" }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        const logsPayload = JSON.parse(logsRes.observation.text) as {
          readonly logs: ReadonlyArray<{ readonly text: string }>;
        };
        expect(
          logsPayload.logs.some((l) => l.text.includes("applied-name")),
        ).toBe(true);

        const shotRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", { action: "screenshot" }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        expect(shotRes.settlement._tag).toBe("Success");
        const shotPayload = JSON.parse(shotRes.observation.text) as {
          readonly blobRef: string;
          readonly byteSize: number;
        };
        expect(shotPayload.blobRef.length).toBeGreaterThan(0);
        expect(shotPayload.byteSize).toBeGreaterThan(1_000);

        const pngBytes = await Effect.runPromise(
          Effect.gen(function* () {
            const store = yield* BlobStorePort;
            return yield* store.get(shotPayload.blobRef as never);
          }).pipe(Effect.provide(blobLayer)),
        );
        // Verify real PNG magic header: 89 50 4E 47
        expect(Array.from(pngBytes.subarray(0, 4))).toEqual([
          0x89, 0x50, 0x4e, 0x47,
        ]);

        const closeRes = await Effect.runPromise(
          executor.execute({
            intent: makeIntent("browser", { action: "close" }),
            definition: BROWSER_DEFINITION,
            context: makeStubContext(),
            sandbox: makeStubSandbox(staticDir),
            regions: [],
          }),
        );
        expect(closeRes.settlement._tag).toBe("Success");
      } finally {
        await driver.disposeAll?.();
        await webHandle.close();
      }
    },
  );
});
