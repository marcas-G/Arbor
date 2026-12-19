import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeNativePosixSandboxProcessPort,
  type NativePosixCapability,
} from "../../../adapters/sandbox-native-posix/src/index.js";
import { openBrowserEgressProxy } from "../../../apps/single-workspace/src/transport/browser-egress-proxy.js";
import {
  type BrowserSandboxBrokerRegistry,
  discoverHeadlessBrowserExecutable,
  makeHeadlessBrowserCdpDriver,
} from "../../../apps/single-workspace/src/transport/headless-browser-cdp.js";
import { makeLspSocketCodeIntelligenceProvider } from "../../../apps/single-workspace/src/transport/lsp-socket-bridge.js";
import { isSafeMcpHttpUrlWithDns } from "../../../apps/single-workspace/src/transport/v1-mcp-ssrf.js";
import {
  encodeSandboxEnforcementRuleSetV2,
  type NetworkPolicyV1,
  sandboxEnforcementRuleSetV2ForProvider,
} from "../../../packages/domain/src/index.js";
import { sha256Hex } from "../../../packages/ports/src/index.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const sendProxyHttpRequest = (
  proxyPort: number,
  targetUrl: string,
): Promise<{ readonly statusCode: number; readonly body: string }> =>
  new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers: { host: new URL(targetUrl).host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolveReq({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", rejectReq);
    req.end();
  });

const sendProxyConnect = (
  proxyPort: number,
  authority: string,
): Promise<{ readonly statusCode: number; readonly raw: string }> =>
  new Promise((resolveConn, rejectConn) => {
    const sock = createConnection(proxyPort, "127.0.0.1");
    let buf = "";
    sock.once("error", rejectConn);
    sock.once("connect", () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      if (buf.includes("\r\n\r\n")) {
        const match = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(buf);
        sock.destroy();
        resolveConn({
          statusCode: Number.parseInt(match?.[1] ?? "0", 10),
          raw: buf,
        });
      }
    });
  });

describe("Pillar 2 Functional — Browser Egress Policy Proxy & DNS Pinning", () => {
  it("enforces allowedPreviewPorts, blocks unauthorized loopback/HTTP/metadata/private DNS, and pins validated IPs", async () => {
    let victimHits = 0;
    const victimServer = createHttpServer((_req, res) => {
      victimHits += 1;
      res.writeHead(200);
      res.end("secret-local-data");
    });
    const previewServer = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("preview-ok");
    });

    await new Promise<void>((r) => victimServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => previewServer.listen(0, "127.0.0.1", r));
    const victimPort = (victimServer.address() as { port: number }).port;
    const previewPort = (previewServer.address() as { port: number }).port;

    const dialedTargets: Array<{ host: string; port: number; family: 4 | 6 }> =
      [];
    let currentNetPolicy: NetworkPolicyV1 = {
      version: 1,
      mode: "Restricted",
      destinations: ["https://allowed.example.com"],
    };

    const proxy = await openBrowserEgressProxy({
      resolveAllowedPreviewPorts: () => new Set([previewPort]),
      resolveNetworkPolicy: () => currentNetPolicy,
      upstreamProxy: null,
      resolveHost: async (hostname) => {
        if (hostname === "allowed.example.com") return ["93.184.216.34"];
        if (hostname === "rebind-private.example.com")
          return ["169.254.169.254"];
        return [];
      },
      connect: (opts) => {
        dialedTargets.push(opts);
        return createConnection(previewPort, "127.0.0.1") as Socket;
      },
      listenMode: { kind: "tcp" },
    });

    try {
      const proxyPort = proxy.port;
      if (proxyPort === undefined) throw new Error("expected proxy port");
      const okPreview = await sendProxyHttpRequest(
        proxyPort,
        `http://127.0.0.1:${previewPort}/health`,
      );
      expect(okPreview.statusCode).toBe(200);
      expect(okPreview.body).toBe("preview-ok");

      const blockedVictim = await sendProxyHttpRequest(
        proxyPort,
        `http://127.0.0.1:${victimPort}/secret`,
      );
      expect(blockedVictim.statusCode).toBe(403);
      expect(victimHits).toBe(0);

      const blockedConnectVictim = await sendProxyConnect(
        proxyPort,
        `127.0.0.1:${victimPort}`,
      );
      expect(blockedConnectVictim.statusCode).toBe(403);
      expect(victimHits).toBe(0);

      const blockedHttp = await sendProxyHttpRequest(
        proxyPort,
        "http://allowed.example.com/index.html",
      );
      expect(blockedHttp.statusCode).toBe(403);

      const blockedMetadata = await sendProxyConnect(
        proxyPort,
        "169.254.169.254:443",
      );
      expect(blockedMetadata.statusCode).toBe(403);

      const blockedOrigin = await sendProxyConnect(
        proxyPort,
        "other.example.com:443",
      );
      expect(blockedOrigin.statusCode).toBe(403);

      const okAllowed = await sendProxyConnect(
        proxyPort,
        "allowed.example.com:443",
      );
      expect(okAllowed.statusCode).toBe(200);
      expect(dialedTargets).toEqual([
        { host: "93.184.216.34", port: 443, family: 4 },
      ]);

      currentNetPolicy = { version: 1, mode: "Enabled", destinations: [] };
      expect(
        (await sendProxyConnect(proxyPort, "rebind-private.example.com:443"))
          .statusCode,
      ).toBe(403);
      expect(
        (await sendProxyConnect(proxyPort, "nxdomain.example.com:443"))
          .statusCode,
      ).toBe(403);

      currentNetPolicy = { version: 1, mode: "Disabled", destinations: [] };
      expect(
        (await sendProxyConnect(proxyPort, "allowed.example.com:443"))
          .statusCode,
      ).toBe(403);
      expect(victimHits).toBe(0);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => victimServer.close(() => r()));
      await new Promise<void>((r) => previewServer.close(() => r()));
    }
  });
});

describe("Pillar 2 Functional — Live Headless Chromium Pre-Request SSRF Interception", () => {
  const hasRealBrowser = discoverHeadlessBrowserExecutable() !== null;

  it.skipIf(!hasRealBrowser)(
    "blocks 302 redirect, <img>/fetch()/WebSocket subresources, and evaluate() requests to unauthorized loopback ports with ZERO hits on victim server",
    async () => {
      let victimHits = 0;
      const victimServer = createHttpServer((_req, res) => {
        victimHits += 1;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("SHOULD_NEVER_BE_REACHED");
      });
      await new Promise<void>((r) => victimServer.listen(0, "127.0.0.1", r));
      const victimPort = (victimServer.address() as { port: number }).port;

      const allowedServer = createHttpServer((req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(302, {
            location: `http://127.0.0.1:${victimPort}/secret-redirect`,
          });
          res.end();
          return;
        }
        if (req.url === "/subresources") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html>
<html>
  <head><title>SSRF Subresource Harness</title></head>
  <body>
    <img src="http://127.0.0.1:${victimPort}/img-probe" />
    <script>
      fetch("http://127.0.0.1:${victimPort}/fetch-probe").catch(() => {});
      try { new WebSocket("ws://127.0.0.1:${victimPort}/ws-probe"); } catch {}
    </script>
  </body>
</html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><head><title>OK</title></head><body>ok</body></html>");
      });
      await new Promise<void>((r) => allowedServer.listen(0, "127.0.0.1", r));
      const allowedPort = (allowedServer.address() as { port: number }).port;

      const driver = makeHeadlessBrowserCdpDriver({
        validatePublicUrl: (url) =>
          isSafeMcpHttpUrlWithDns(url, {
            allowLoopback: false,
            requireResolvedAddress: true,
          }),
        allowTrustedLocalForFunctionalTests: true,
      });

      try {
        const redir = await driver.executeAction({
          workspaceId: "ws_ssrf_live",
          action: "navigate",
          url: `http://127.0.0.1:${allowedPort}/redirect`,
          timeoutMs: 10_000,
          allowedPreviewPorts: new Set([allowedPort]),
        });
        expect(redir.ok).toBe(false);
        expect(victimHits).toBe(0);

        const sub = await driver.executeAction({
          workspaceId: "ws_ssrf_live",
          action: "navigate",
          url: `http://127.0.0.1:${allowedPort}/subresources`,
          timeoutMs: 10_000,
          allowedPreviewPorts: new Set([allowedPort]),
        });
        expect(sub.ok).toBe(true);

        const evalRes = await driver.executeAction({
          workspaceId: "ws_ssrf_live",
          action: "evaluate",
          expression: `fetch("http://127.0.0.1:${victimPort}/eval-probe").then(() => "LEAKED").catch(() => "BLOCKED")`,
          timeoutMs: 10_000,
          allowedPreviewPorts: new Set([allowedPort]),
        });
        expect(evalRes.ok).toBe(true);
        if (evalRes.ok) {
          expect(evalRes.value).toBe("BLOCKED");
        }
        expect(victimHits).toBe(0);
      } finally {
        await driver.disposeAll?.();
        await new Promise<void>((r) => allowedServer.close(() => r()));
        await new Promise<void>((r) => victimServer.close(() => r()));
      }
    },
    30_000,
  );
});

describe("Pillar 2 Functional — Live Native Linux bwrap End-to-End", () => {
  it.skipIf(
    process.env.ARBOR_RUN_NATIVE_POSIX !== "1" || process.platform !== "linux",
  )(
    "executes real TypeScript LSP (ReadOnly × Disabled) and Headless Chromium (WorkspaceWrite × Restricted --unshare-net) inside live bwrap",
    async () => {
      const brokerRegistry: BrowserSandboxBrokerRegistry = new Map();
      const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
      if (ruleSet === undefined)
        throw new Error("expected linux-bwrap ruleset");
      const enforcementRuleSetDigest = sha256Hex(
        encodeSandboxEnforcementRuleSetV2(ruleSet),
      );
      const limits = {
        wallTimeMs: 120_000,
        stdoutBytes: 2 * 1024 * 1024,
        stderrBytes: 512 * 1024,
        processCount: 128,
        memoryBytes: 2 * 1024 * 1024 * 1024,
        cpuTimeMs: 120_000,
      };
      const supported: NativePosixCapability = {
        providerId: "linux-bwrap",
        providerVersion: "qualified-v2",
        capabilityRevision: "2",
        probeEvidenceRef: "sha256:qualified-v2",
        enforcementRuleSetDigest,
        qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
        qualificationEvidenceRefs: [
          `blob:sha256:${"a".repeat(64)}`,
          `blob:sha256:${"b".repeat(64)}`,
        ],
        qualificationTuples: [
          {
            profile: "ReadOnly",
            networkMode: "Disabled",
            qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
            validatedLimits: limits,
          },
          {
            profile: "WorkspaceWrite",
            networkMode: "Restricted",
            qualificationEvidenceRef: `blob:sha256:${"b".repeat(64)}`,
            validatedLimits: limits,
          },
        ],
        status: "Supported",
        boundary: "OsEnforced",
        profiles: ["ReadOnly", "WorkspaceWrite"],
        networkModes: ["Disabled", "Restricted"],
        failureCode: null,
        prerequisites: {},
      };
      const sandboxPort = makeNativePosixSandboxProcessPort({
        platform: "linux",
        linuxProbe: async () => supported,
        networkBrokerFactory: async (_policy, _protocol, context) => {
          const key =
            context?.executionId !== undefined
              ? String(context.executionId)
              : undefined;
          const factory =
            key !== undefined ? brokerRegistry.get(key) : undefined;
          if (factory === undefined || key === undefined) {
            throw new Error("sandbox/browser-broker-missing");
          }
          brokerRegistry.delete(key);
          return factory();
        },
      });

      // 1. Live bwrap ReadOnly × Disabled LSP test
      const ws = makeTempDir("arbor-bwrap-lsp-");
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
        "export function mul(a: number, b: number): number { return a * b; }\n",
        "utf8",
      );
      writeFileSync(
        join(ws, "main.ts"),
        'import { mul } from "./math.js";\nexport const bad: number = mul(2, "nope");\n',
        "utf8",
      );

      const lsp = makeLspSocketCodeIntelligenceProvider({
        isWorkspaceRootTrusted: () => true,
        processExecutionMode: "NativeOsSupportedOnly",
        allowTrustedLocalForFunctionalTests: false,
        resolveSandboxProcessPort: () => sandboxPort,
      });
      try {
        const def = await lsp.query({
          action: "definition",
          workspaceRoot: ws,
          filePath: join(ws, "main.ts"),
          fileContent:
            'import { mul } from "./math.js";\nexport const bad: number = mul(2, "nope");\n',
          line: 2,
          character: 29,
          symbol: "mul",
        });
        expect(def.ok).toBe(true);
        if (def.ok) {
          expect(def.definitions?.some((d) => d.path === "math.ts")).toBe(true);
        }
      } finally {
        await lsp.disposeAll?.();
      }

      // 2. Live bwrap WorkspaceWrite × Restricted (--unshare-net) Chromium test
      if (discoverHeadlessBrowserExecutable() === null) return;
      let victimHits = 0;
      const victimServer = createHttpServer((_req, res) => {
        victimHits += 1;
        res.writeHead(200);
        res.end("secret");
      });
      const previewServer = createHttpServer((req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(302, {
            location: `http://127.0.0.1:${(victimServer.address() as { port: number }).port}/leak`,
          });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          "<html><head><title>Bwrap Preview OK</title></head><body>ok</body></html>",
        );
      });
      await new Promise<void>((r) => victimServer.listen(0, "127.0.0.1", r));
      await new Promise<void>((r) => previewServer.listen(0, "127.0.0.1", r));
      const previewPort = (previewServer.address() as { port: number }).port;

      const browser = makeHeadlessBrowserCdpDriver({
        processExecutionMode: "NativeOsSupportedOnly",
        allowTrustedLocalForFunctionalTests: false,
        resolveSandboxProcessPort: () => sandboxPort,
        browserBrokerRegistry: brokerRegistry,
        resolveWorkspaceNetworkPolicy: async () => ({
          version: 1,
          mode: "Disabled",
          destinations: [],
        }),
        validatePublicUrl: (url) =>
          isSafeMcpHttpUrlWithDns(url, {
            allowLoopback: false,
            requireResolvedAddress: true,
          }),
      });
      try {
        const navOk = await browser.executeAction({
          workspaceId: "ws_bwrap_live",
          action: "navigate",
          url: `http://127.0.0.1:${previewPort}/`,
          timeoutMs: 15_000,
          allowedPreviewPorts: new Set([previewPort]),
        });
        expect(navOk.ok).toBe(true);
        if (navOk.ok) {
          expect(navOk.title).toBe("Bwrap Preview OK");
        }

        const navBlocked = await browser.executeAction({
          workspaceId: "ws_bwrap_live",
          action: "navigate",
          url: `http://127.0.0.1:${previewPort}/redirect`,
          timeoutMs: 15_000,
          allowedPreviewPorts: new Set([previewPort]),
        });
        expect(navBlocked.ok).toBe(false);
        expect(victimHits).toBe(0);
      } finally {
        await browser.disposeAll?.();
        await new Promise<void>((r) => previewServer.close(() => r()));
        await new Promise<void>((r) => victimServer.close(() => r()));
      }
    },
    45_000,
  );
});
