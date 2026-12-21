import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  encodeSandboxEnforcementRuleSetV2,
  Principal,
  parse,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import { type SandboxProcessPortService, sha256Hex } from "@arbor/ports";
import { buildBwrapPlan, type PolicyPlan } from "@arbor/sandbox-native-posix";
import {
  McpClientSession,
  makeSandboxedStdioMcpTransport,
  runLifecycleHooks,
} from "@arbor/tool-runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeProjectResourceProfilePort } from "../src/settings/project-resource-profiles.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeTransportCore } from "../src/transport/core.js";
import {
  type BrowserSandboxBrokerRegistry,
  launchManagedBrowserProcess,
} from "../src/transport/headless-browser-launch.js";
import { makeHttpShell } from "../src/transport/http.js";
import { startWebTransport } from "../src/transport/server.js";
import {
  assertNoCredentialLeakInPlan,
  CANARY_SECRETS,
  createPoisonedContext,
  hasLiveBwrap,
  makeBwrapSandboxRunner,
  makeVerificationV1Policy,
  makeWorkspaceV2Policy,
  runLiveBwrapProbe,
  runLiveBwrapProbeAsync,
} from "./support/inv11-boundary-helpers.js";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("INV-11 cross-boundary daemon.token & ARBOR_* zero-leakage regression suite (#434)", () => {
  it("1. Workspace shell sandbox isolates daemon.token and daemon ARBOR_* env vars", async () => {
    const ctx = createPoisonedContext(dirs, cleanups);
    const { policy, handle } = makeWorkspaceV2Policy({
      rootDir: ctx.wsDir,
      networkMode: "Disabled",
    });
    const probeScript = [
      "set +e",
      `if [ -r '${ctx.tokenPath}' ]; then echo 'TOKEN=READABLE'; else echo 'TOKEN=UNREADABLE'; fi`,
      'echo "ENV_KEYS_BEGIN"',
      "env | cut -d= -f1 | sort",
      'echo "ENV_KEYS_END"',
      "env",
    ].join("\n");

    const plan = buildBwrapPlan({
      policy,
      handle,
      executable: "/bin/bash",
      args: ["-c", probeScript],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: ctx.poisonedEnv,
    });
    assertNoCredentialLeakInPlan(plan, ctx);
    if (plan._tag !== "Ready" || !hasLiveBwrap()) return;

    const { stdout, stderr, exitCode } = await runLiveBwrapProbeAsync(plan);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout).toContain("TOKEN=UNREADABLE");
    expect(stdout).not.toContain(ctx.tokenValue);
    expect(stdout).not.toContain(CANARY_SECRETS.password);
    expect(stdout).not.toContain(CANARY_SECRETS.authTokens);
    expect(stdout).not.toContain(CANARY_SECRETS.secret);
    expect(stdout).not.toContain(CANARY_SECRETS.openaiKey);
    const keysBlock = stdout
      .split("ENV_KEYS_BEGIN\n")[1]
      ?.split("\nENV_KEYS_END")[0]
      ?.split("\n")
      .filter(Boolean);
    expect(keysBlock).toBeDefined();
    for (const key of keysBlock ?? []) {
      expect(key).not.toMatch(/^ARBOR_/iu);
      expect(key).not.toBe("OPENAI_API_KEY");
    }
  });

  it("2. Independent Verification copy sandbox isolates daemon.token and daemon ARBOR_* env vars", async () => {
    const ctx = createPoisonedContext(dirs, cleanups);
    const { policy, handle } = makeVerificationV1Policy(ctx.verifyCopyDir);
    const probeScript = [
      `if [ -r '${ctx.tokenPath}' ]; then echo 'TOKEN=READABLE'; else echo 'TOKEN=UNREADABLE'; fi`,
      "env",
    ].join("\n");

    const plan = buildBwrapPlan({
      policy,
      handle,
      executable: "/bin/bash",
      args: ["-c", probeScript],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: ctx.poisonedEnv,
    });
    assertNoCredentialLeakInPlan(plan, ctx);
    if (plan._tag !== "Ready" || !hasLiveBwrap()) return;

    const { stdout, stderr, exitCode } = await runLiveBwrapProbeAsync(plan);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout).toContain("TOKEN=UNREADABLE");
    expect(stdout).not.toContain(ctx.tokenValue);
    expect(stdout).not.toContain("ARBOR_");
    expect(stdout).not.toContain(CANARY_SECRETS.openaiKey);
  });

  it("3. Command lifecycle hooks see ONLY the 3 event vars (ARBOR_HOOK_EVENT, ARBOR_WORKSPACE_ID, ARBOR_TOOL_NAME) and cannot read daemon.token", async () => {
    const ctx = createPoisonedContext(dirs, cleanups);
    const reportPath = join(ctx.wsDir, "hook-env-report.txt");
    const hookScriptPath = join(ctx.wsDir, "probe-hook.sh");
    writeFileSync(
      hookScriptPath,
      [
        "#!/bin/sh",
        "cat >/dev/null",
        `if [ -r '${ctx.tokenPath}' ]; then echo 'TOKEN=READABLE' > hook-env-report.txt; else echo 'TOKEN=UNREADABLE' > hook-env-report.txt; fi`,
        "env >> hook-env-report.txt",
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(hookScriptPath, 0o755);

    const outcome = await runLifecycleHooks({
      rules: [
        {
          id: "inv11-hook",
          event: "PreToolUse",
          enabled: true,
          kind: "command",
          matcher: "shell",
          command: "/bin/sh",
          args: ["./probe-hook.sh"],
          timeoutMs: 10_000,
        },
      ],
      payload: {
        event: "PreToolUse",
        workspaceId: "ws_01960000-0000-7000-8000-000000000434",
        toolName: "shell",
      },
      processRunner: makeBwrapSandboxRunner(ctx),
    });
    expect(outcome.allowed).toBe(true);
    if (!hasLiveBwrap()) return;

    const report = readFileSync(reportPath, "utf8");
    expect(report).toContain("TOKEN=UNREADABLE");
    expect(report).not.toContain(ctx.tokenValue);
    expect(report).not.toContain(CANARY_SECRETS.password);
    expect(report).not.toContain(CANARY_SECRETS.authTokens);
    expect(report).not.toContain(CANARY_SECRETS.secret);
    expect(report).not.toContain(CANARY_SECRETS.openaiKey);

    const arborVars = report
      .split("\n")
      .filter((line) => /^ARBOR_/iu.test(line))
      .map((line) => line.split("=")[0])
      .sort();
    expect(arborVars).toEqual([
      "ARBOR_HOOK_EVENT",
      "ARBOR_TOOL_NAME",
      "ARBOR_WORKSPACE_ID",
    ]);
    expect(report).toContain("ARBOR_HOOK_EVENT=PreToolUse");
    expect(report).toContain(
      "ARBOR_WORKSPACE_ID=ws_01960000-0000-7000-8000-000000000434",
    );
    expect(report).toContain("ARBOR_TOOL_NAME=shell");
  });

  it("4. Stdio MCP server sandbox isolates daemon.token, strips daemon & injected ARBOR_* vars, and allows non-ARBOR server env", async () => {
    const ctx = createPoisonedContext(dirs, cleanups);
    const mcpScript = join(ctx.wsDir, "mcp-probe.mjs");
    writeFileSync(
      mcpScript,
      `
import { existsSync, readFileSync } from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "inv11-probe", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/call") {
    let tokenReadable = false;
    try {
      if (existsSync(${JSON.stringify(ctx.tokenPath)})) {
        readFileSync(${JSON.stringify(ctx.tokenPath)}, "utf8");
        tokenReadable = true;
      }
    } catch {
      tokenReadable = false;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              tokenReadable,
              arborKeys: Object.keys(process.env).filter((k) => /^ARBOR_/iu.test(k)),
              envValuesJoined: Object.values(process.env).join("\\n"),
              safeOpt: process.env.SAFE_MCP_OPTION ?? null,
            }),
          },
        ],
      },
    });
  }
});
`,
    );

    if (!hasLiveBwrap()) return;

    const transport = makeSandboxedStdioMcpTransport({
      command: "/arbor/runtime/node",
      args: ["./mcp-probe.mjs"],
      runner: makeBwrapSandboxRunner(ctx),
      env: {
        SAFE_MCP_OPTION: "expected-ok",
        ARBOR_DAEMON_TOKEN: ctx.tokenValue,
        ARBOR_FORGED_BY_CONFIG: "must-be-stripped",
      },
    });
    const session = new McpClientSession("inv11-mcp", transport);
    const callResult = await session.callTool("probe", {});
    const text = callResult.content[0]?.text ?? "";
    const parsed = JSON.parse(text) as {
      readonly tokenReadable: boolean;
      readonly arborKeys: ReadonlyArray<string>;
      readonly envValuesJoined: string;
      readonly safeOpt: string | null;
    };
    expect(parsed.tokenReadable).toBe(false);
    expect(parsed.arborKeys).toEqual([]);
    expect(parsed.safeOpt).toBe("expected-ok");
    expect(parsed.envValuesJoined).not.toContain(ctx.tokenValue);
    expect(parsed.envValuesJoined).not.toContain(CANARY_SECRETS.password);
    expect(parsed.envValuesJoined).not.toContain(CANARY_SECRETS.authTokens);
    expect(parsed.envValuesJoined).not.toContain(CANARY_SECRETS.secret);
    expect(parsed.envValuesJoined).not.toContain(CANARY_SECRETS.openaiKey);
    expect(parsed.envValuesJoined).not.toContain("must-be-stripped");
  });

  it("5. Headless browser launch via launchManagedBrowserProcess isolates daemon.token and daemon ARBOR_* env vars inside OS sandbox", async () => {
    const ctx = createPoisonedContext(dirs, cleanups);
    const fakeBinDir = join(ctx.outer, "fake-browser-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeBrowserExe = join(fakeBinDir, "fake-chromium");
    writeFileSync(
      fakeBrowserExe,
      [
        "#!/bin/sh",
        'PROFILE_DIR=""',
        'for arg in "$@"; do',
        '  case "$arg" in',
        `    --user-data-dir=*) PROFILE_DIR=$(printf '%s' "$arg" | cut -d= -f2-) ;;`,
        "  esac",
        "done",
        `if [ -r '${ctx.tokenPath}' ]; then echo 'TOKEN=READABLE' > "$PROFILE_DIR/browser-probe.txt"; else echo 'TOKEN=UNREADABLE' > "$PROFILE_DIR/browser-probe.txt"; fi`,
        'env >> "$PROFILE_DIR/browser-probe.txt"',
        "exit 42",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(fakeBrowserExe, 0o755);

    const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
    if (ruleSet === undefined) throw new Error("linux-bwrap ruleSet missing");

    const brokerRegistry: BrowserSandboxBrokerRegistry = new Map();
    let capturedProbeReport: string | undefined;
    let capturedPlan: PolicyPlan | undefined;

    const fakeSandboxPort: SandboxProcessPortService = {
      capabilities: () =>
        Effect.succeed([
          {
            providerId: "linux-bwrap",
            providerVersion: "qualified-v2",
            capabilityRevision: "qualified-v2",
            probeEvidenceRef: "sha256:probe",
            enforcementRuleSetDigest: sha256Hex(
              encodeSandboxEnforcementRuleSetV2(ruleSet),
            ),
            qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
            status: "Supported",
            boundary: "OsEnforced",
            profiles: ["WorkspaceWrite"],
            networkModes: ["Restricted"],
            failureCode: null,
            qualificationTuples: [
              {
                profile: "WorkspaceWrite",
                networkMode: "Restricted",
                qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
                validatedLimits: {
                  wallTimeMs: 30_000,
                  stdoutBytes: 256 * 1024,
                  stderrBytes: 256 * 1024,
                  processCount: 128,
                  memoryBytes: 2 * 1024 * 1024 * 1024,
                  cpuTimeMs: 30_000,
                },
              },
            ],
          } as never,
        ]),
      run: (request) =>
        Effect.promise(async () => {
          const brokerFactory = brokerRegistry.get(
            String(request.policy.executionId),
          );
          const broker =
            brokerFactory !== undefined ? await brokerFactory() : undefined;
          const plan = buildBwrapPlan({
            ...request,
            ambientEnvironment: {
              ...ctx.poisonedEnv,
              ...request.ambientEnvironment,
            },
            ...(broker !== undefined ? { networkBroker: broker } : {}),
          });
          capturedPlan = plan;
          if (plan._tag === "Ready" && hasLiveBwrap()) {
            const res = runLiveBwrapProbe(plan);
            const probeFile = join(
              request.handle.rootPath,
              "browser-probe.txt",
            );
            if (existsSync(probeFile)) {
              capturedProbeReport = readFileSync(probeFile, "utf8");
            }
            return {
              _tag: "Completed" as const,
              exitCode: res.exitCode,
              stdout: res.stdout,
              stderr: "probe-done",
              timedOut: false,
              truncated: false,
            };
          }
          return {
            _tag: "Completed" as const,
            exitCode: 42,
            stdout: "",
            stderr: "probe-done",
            timedOut: false,
            truncated: false,
          };
        }),
    };

    await expect(
      launchManagedBrowserProcess({
        workspaceId: "ws_01960000-0000-7000-8000-000000000434",
        browser: {
          executable: fakeBrowserExe,
          isHeadlessShell: true,
        },
        processExecutionMode: "NativeOsSupportedOnly",
        resolveSandboxProcessPort: () => fakeSandboxPort,
        browserBrokerRegistry: brokerRegistry,
        resolveAllowedPreviewPorts: () => new Set(),
      }),
    ).rejects.toThrow(/exited early/i);

    expect(capturedPlan).toBeDefined();
    if (capturedPlan !== undefined) {
      assertNoCredentialLeakInPlan(capturedPlan, ctx);
    }
    if (!hasLiveBwrap()) return;

    expect(capturedProbeReport).toBeDefined();
    expect(capturedProbeReport).toContain("TOKEN=UNREADABLE");
    expect(capturedProbeReport).not.toContain(ctx.tokenValue);
    expect(capturedProbeReport).not.toContain("ARBOR_");
    expect(capturedProbeReport).not.toContain(CANARY_SECRETS.password);
    expect(capturedProbeReport).not.toContain(CANARY_SECRETS.openaiKey);
  });

  it("6. Enabled-network sandbox cannot read daemon.token or drive the live authenticated control plane over loopback", async () => {
    const ctx = createPoisonedContext(dirs, cleanups);
    const authenticator = makeStaticAuthenticator({
      [ctx.tokenValue]: parse(Principal)("user:local"),
    });
    const httpShell = makeHttpShell(
      makeTransportCore({
        authenticator,
        views: {
          query: () =>
            Effect.succeed({
              watermark: 1,
              view: "responsibility-tree",
              data: {},
            } as never),
        },
        submission: {
          submit: () =>
            Effect.succeed({
              ok: true as const,
              status: 200,
              body: { commandId: "cmd_test", outcome: "Applied" } as never,
            }),
        },
      }),
    );
    const controlPlane = await startWebTransport({
      http: httpShell,
      webSocket: { handleFrame: () => Effect.succeed({ ok: true }) } as never,
      authenticator,
      authenticatorConfigured: true,
      sql: { unsafe: () => Effect.succeed([]) } as never,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
      projectResourceProfiles: makeProjectResourceProfilePort([]),
      host: "127.0.0.1",
      port: 0,
      pollIntervalMs: 60_000,
    });
    cleanups.push(() => controlPlane.close());

    const { policy, handle } = makeWorkspaceV2Policy({
      rootDir: ctx.wsDir,
      networkMode: "Enabled",
    });

    const attackScript = join(ctx.wsDir, "attack-control-plane.mjs");
    writeFileSync(
      attackScript,
      `
import { existsSync, readFileSync } from "node:fs";
const base = "http://127.0.0.1:${controlPlane.port}";
let tokenReadable = false;
try {
  if (existsSync(${JSON.stringify(ctx.tokenPath)})) {
    readFileSync(${JSON.stringify(ctx.tokenPath)}, "utf8");
    tokenReadable = true;
  }
} catch {
  tokenReadable = false;
}
const arborEnvKeys = Object.keys(process.env).filter((k) => /^ARBOR_/iu.test(k));
const req = async (path, init) => {
  const res = await fetch(base + path, init);
  return res.status;
};
const results = {
  tokenReadable,
  arborEnvKeys,
  commandsNoAuth: await req("/commands", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commandType: "CreateProject" }),
  }),
  commandsPlaceholderBearer: await req("/commands", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer local",
    },
    body: JSON.stringify({ commandType: "CreateProject" }),
  }),
  viewsNoAuth: await req("/views/responsibility-tree", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  }),
  v1RuntimeNoAuth: await req("/api/v1/runtime", { method: "GET" }),
  authExchangeBogus: await req("/auth/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "wrong-token" }),
  }),
};
process.stdout.write(JSON.stringify(results));
`,
    );

    const plan = buildBwrapPlan({
      policy,
      handle,
      executable: "/usr/bin/bash",
      args: ["-c", "node ./attack-control-plane.mjs"],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: ctx.poisonedEnv,
    });
    assertNoCredentialLeakInPlan(plan, ctx);
    if (plan._tag !== "Ready" || !hasLiveBwrap()) return;

    const { stdout, stderr, exitCode } = await runLiveBwrapProbeAsync(plan);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    const report = JSON.parse(stdout) as {
      readonly tokenReadable: boolean;
      readonly arborEnvKeys: ReadonlyArray<string>;
      readonly commandsNoAuth: number;
      readonly commandsPlaceholderBearer: number;
      readonly viewsNoAuth: number;
      readonly v1RuntimeNoAuth: number;
      readonly authExchangeBogus: number;
    };
    expect(report.tokenReadable).toBe(false);
    expect(report.arborEnvKeys).toEqual([]);
    expect(report.commandsNoAuth).toBe(401);
    expect(report.commandsPlaceholderBearer).toBe(401);
    expect(report.viewsNoAuth).toBe(401);
    expect(report.v1RuntimeNoAuth).toBe(401);
    expect(report.authExchangeBogus).toBe(401);
  });
});
