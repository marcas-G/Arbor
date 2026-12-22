import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeSandboxEnforcementRuleSetV2,
  type NetworkPolicyV1,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import {
  type SandboxProcessPortService,
  type SandboxProcessRequest,
  sha256Hex,
} from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BrowserSandboxBrokerRegistry,
  discoverHeadlessBrowserExecutable,
  makeHeadlessBrowserCdpDriver,
  validateCdpInterceptedRequestUrl,
} from "../src/transport/headless-browser-cdp.js";
import {
  discoverLspServerForFile,
  makeLspSocketCodeIntelligenceProvider,
} from "../src/transport/lsp-socket-bridge.js";
import { isSafeMcpHttpUrlWithDns } from "../src/transport/v1-mcp-ssrf.js";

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

const makeQualifiedLinuxCapability = () => {
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
  if (ruleSet === undefined) throw new Error("missing linux-bwrap ruleset");
  const digest = sha256Hex(encodeSandboxEnforcementRuleSetV2(ruleSet));
  const limits = {
    wallTimeMs: 600_000,
    stdoutBytes: 2 * 1024 * 1024,
    stderrBytes: 512 * 1024,
    processCount: 256,
    memoryBytes: 4 * 1024 * 1024 * 1024,
    cpuTimeMs: 600_000,
  };
  return {
    providerId: "linux-bwrap" as const,
    providerVersion: "test-v2",
    capabilityRevision: "cap-v2",
    probeEvidenceRef: `blob:sha256:${"1".repeat(64)}`,
    enforcementRuleSetDigest: digest,
    qualificationEvidenceRef:
      `blob:sha256:${"a".repeat(64)}` as `blob:sha256:${string}`,
    status: "Supported" as const,
    boundary: "OsEnforced" as const,
    profiles: ["ReadOnly", "WorkspaceWrite"] as const,
    networkModes: ["Disabled", "Restricted", "Enabled"] as const,
    failureCode: null,
    prerequisites: {},
    qualificationTuples: [
      {
        profile: "ReadOnly" as const,
        networkMode: "Disabled" as const,
        qualificationEvidenceRef:
          `blob:sha256:${"a".repeat(64)}` as `blob:sha256:${string}`,
        validatedLimits: limits,
      },
      {
        profile: "WorkspaceWrite" as const,
        networkMode: "Restricted" as const,
        qualificationEvidenceRef:
          `blob:sha256:${"b".repeat(64)}` as `blob:sha256:${string}`,
        validatedLimits: limits,
      },
    ],
  };
};

describe("Pillar 2 Security — Fail-Closed DNS & CDP Request Policy", () => {
  it("fails closed when DNS returns empty answers with requireResolvedAddress: true", async () => {
    expect(
      await isSafeMcpHttpUrlWithDns("https://unresolvable.example.com/", {
        allowLoopback: false,
        resolveHost: async () => [],
        requireResolvedAddress: true,
      }),
    ).toBe(false);

    expect(
      await isSafeMcpHttpUrlWithDns("https://rebind.example.com/", {
        allowLoopback: false,
        resolveHost: async () => ["93.184.216.34", "127.0.0.1"],
        requireResolvedAddress: true,
      }),
    ).toBe(false);

    expect(
      await isSafeMcpHttpUrlWithDns("https://docs.example.com/", {
        allowLoopback: false,
        resolveHost: async () => ["93.184.216.34"],
        requireResolvedAddress: true,
      }),
    ).toBe(true);
  });

  it("validates intercepted CDP requests including ws://, file://, and workspace NetworkPolicy", async () => {
    const allowedPorts = new Set([4173]);
    const restricted: NetworkPolicyV1 = {
      version: 1,
      mode: "Restricted",
      destinations: ["https://docs.example.com"],
    };
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "file:///etc/passwd",
          resourceType: "Document",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: restricted,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "ws://127.0.0.1:9999/secret",
          resourceType: "WebSocket",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: restricted,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "ws://127.0.0.1:4173/hmr",
          resourceType: "WebSocket",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: restricted,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "https://unlisted.example.com/a.js",
          resourceType: "Script",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: restricted,
          validatePublicUrl: async () => true,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "https://docs.example.com/guide",
          resourceType: "Document",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
          validatePublicUrl: async () => true,
        })
      ).ok,
    ).toBe(false);
    // Unified v4.0 domain allowlist: built-in preset domains & coordinator-remembered
    // domains are allowed in Restricted mode even when legacy destinations[] is empty.
    const defaultRestricted: NetworkPolicyV1 = {
      version: 1,
      mode: "Restricted",
      destinations: [],
    };
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "https://github.com/org/repo",
          resourceType: "Document",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: defaultRestricted,
          validatePublicUrl: async () => true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await validateCdpInterceptedRequestUrl({
          rawUrl: "https://remembered.example.com/app",
          resourceType: "Document",
          allowedPreviewPorts: allowedPorts,
          networkPolicy: defaultRestricted,
          validatePublicUrl: async () => true,
          authorizeDomain: async ({ hostname }) =>
            hostname === "remembered.example.com"
              ? { allowed: true }
              : { allowed: false, reason: "sandbox/network-denied" },
        })
      ).ok,
    ).toBe(true);
  });
});

describe("Pillar 2 Security — NativeOsSupportedOnly Sandbox Boundary & Single-Flight", () => {
  it("runs LSP strictly through SandboxProcessPort (OsEnforcedProcessPolicyV2 ReadOnly × Disabled) with single-flight dedup and no TrustedLocal fallback", async () => {
    const ws = makeTempDir("arbor-lsp-policy-");
    writeFileSync(join(ws, "main.ts"), "export const x: number = 1;\n", "utf8");
    const spec = discoverLspServerForFile(ws, join(ws, "main.ts"), true);
    expect(spec).not.toBeNull();

    const capturedRequests: SandboxProcessRequest[] = [];
    const spySandboxPort: SandboxProcessPortService = {
      capabilities: () => Effect.succeed([makeQualifiedLinuxCapability()]),
      run: (req) => {
        capturedRequests.push(req);
        return Effect.promise(async () => {
          await new Promise((r) => setTimeout(r, 60));
          return {
            _tag: "Unavailable" as const,
            providerId: "linux-bwrap" as const,
            providerVersion: "test-v2",
            capabilityRevision: "cap-v2",
            probeEvidenceRef: null,
            failureCode: "SpyStopped",
          };
        });
      },
    };

    const provider = makeLspSocketCodeIntelligenceProvider({
      isWorkspaceRootTrusted: () => true,
      processExecutionMode: "NativeOsSupportedOnly",
      allowTrustedLocalForFunctionalTests: false,
      resolveSandboxProcessPort: () => spySandboxPort,
    });

    try {
      const [r1, r2] = await Promise.all([
        provider.query({
          action: "hover",
          workspaceRoot: ws,
          filePath: join(ws, "main.ts"),
          fileContent: "export const x: number = 1;\n",
          line: 1,
          character: 14,
        }),
        provider.query({
          action: "hover",
          workspaceRoot: ws,
          filePath: join(ws, "main.ts"),
          fileContent: "export const x: number = 1;\n",
          line: 1,
          character: 14,
        }),
      ]);
      expect(r1.ok).toBe(false);
      expect(r2.ok).toBe(false);
      expect(capturedRequests).toHaveLength(1);
      const req = capturedRequests[0];
      if (req === undefined) throw new Error("expected captured request");
      expect(req.policy.kind).toBe("OsEnforcedProcessPolicyV2");
      expect(req.policy.profile).toBe("ReadOnly");
      expect(req.policy.boundary).toBe("OsEnforced");
      expect(req.policy.networkPolicy.mode).toBe("Disabled");
      expect(
        req.policy.admittedMounts.every((m) => m.access === "ReadOnly"),
      ).toBe(true);
      expect(req.executable).not.toBe("/bin/bash");
      expect(req.onStdinReady).toBeTypeOf("function");
    } finally {
      await provider.disposeAll?.();
    }
  });

  it("runs Browser strictly through SandboxProcessPort (OsEnforcedProcessPolicyV2 WorkspaceWrite × Restricted, no workspace mount, proxy flags) and fails closed", async () => {
    const hasRealBrowser = discoverHeadlessBrowserExecutable() !== null;
    if (!hasRealBrowser) return;

    const capturedRequests: SandboxProcessRequest[] = [];
    const brokerRegistry: BrowserSandboxBrokerRegistry = new Map();
    const spySandboxPort: SandboxProcessPortService = {
      capabilities: () => Effect.succeed([makeQualifiedLinuxCapability()]),
      run: (req) => {
        capturedRequests.push(req);
        return Effect.promise(async () => {
          await new Promise((r) => setTimeout(r, 60));
          return {
            _tag: "Unavailable" as const,
            providerId: "linux-bwrap" as const,
            providerVersion: "test-v2",
            capabilityRevision: "cap-v2",
            probeEvidenceRef: null,
            failureCode: "SpyStopped",
          };
        });
      },
    };

    const driver = makeHeadlessBrowserCdpDriver({
      processExecutionMode: "NativeOsSupportedOnly",
      allowTrustedLocalForFunctionalTests: false,
      resolveSandboxProcessPort: () => spySandboxPort,
      browserBrokerRegistry: brokerRegistry,
      resolveWorkspaceNetworkPolicy: async () => ({
        version: 1,
        mode: "Disabled",
        destinations: [],
      }),
    });

    try {
      const [o1, o2] = await Promise.all([
        driver.executeAction({
          workspaceId: "ws_sandbox_browser_spy",
          action: "navigate",
          url: "http://127.0.0.1:4173/",
          timeoutMs: 5_000,
          allowedPreviewPorts: new Set([4173]),
        }),
        driver.executeAction({
          workspaceId: "ws_sandbox_browser_spy",
          action: "navigate",
          url: "http://127.0.0.1:4173/",
          timeoutMs: 5_000,
          allowedPreviewPorts: new Set([4173]),
        }),
      ]);
      expect(o1.ok).toBe(false);
      expect(o2.ok).toBe(false);
      expect(capturedRequests).toHaveLength(1);
      const req = capturedRequests[0];
      if (req === undefined) throw new Error("expected captured request");
      expect(req.policy.kind).toBe("OsEnforcedProcessPolicyV2");
      expect(req.policy.profile).toBe("WorkspaceWrite");
      expect(req.policy.boundary).toBe("OsEnforced");
      expect(req.policy.networkPolicy.mode).toBe("Restricted");
      expect(req.policy.admittedMounts.some((m) => m.ref === "workspace")).toBe(
        false,
      );
      expect(req.policy.admittedMounts.some((m) => m.ref === "profile")).toBe(
        true,
      );
      expect(req.args).toContain("--no-sandbox");
      expect(req.args).toContain("--proxy-server=http://127.0.0.1:3128");
      expect(req.args).toContain("--proxy-bypass-list=<-loopback>");
      expect(req.args).toContain("--user-data-dir=/arbor/mounts/profile");
      const profileMount = req.policy.admittedMounts.find(
        (m) => m.ref === "profile",
      );
      if (profileMount === undefined) {
        throw new Error("expected profile mount");
      }
      expect(existsSync(profileMount.rootPath)).toBe(false);
      expect(brokerRegistry.size).toBe(0);
    } finally {
      await driver.disposeAll?.();
    }
  });
});
