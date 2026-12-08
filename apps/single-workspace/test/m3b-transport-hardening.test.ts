import { execFile, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import {
  AuthorityResolverPort,
  CommandGateway,
  CommandHandlerRegistry,
} from "@arbor/application";
import {
  ExecutionId,
  makeProjectPolicy,
  ProjectId,
  parse,
  providerTurnInferenceId,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  ExecutionRepository,
  PermissionGrantRepository,
  ProjectRepository,
  TransactionPort,
  VerificationRepository,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeExternalSubmissionFromServices } from "../src/transport/composition/external-submission.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";
import { createConversationProgressHub } from "../src/transport/conversation-progress.js";
import {
  __resetExecutionMessageLinks,
  publishConversationProgress,
  publishConversationSettled,
  registerExecutionMessageLink,
} from "../src/transport/conversation-progress-bridge.js";
import { makeTransportCore } from "../src/transport/core.js";
import { openGitHttpsCredentialServer } from "../src/transport/git-https-credential-helper.js";
import { makeHttpShell } from "../src/transport/http.js";
import { CONTENT_SECURITY_POLICY } from "../src/transport/http-standards.js";
import { makeInvalidationFanout } from "../src/transport/invalidation.js";
import { openNetworkProxyBrokerV2 } from "../src/transport/network-proxy-broker-v2.js";
import { startWebTransport } from "../src/transport/server.js";
import {
  makeV1Wave4Handlers,
  startWave4SettingsServer,
  type V1Wave4Handlers,
} from "../src/transport/v1-external-service-handlers.js";
import { queryGlobalSearch } from "../src/transport/v1-global-search.js";
import { isSafeMcpHttpUrlWithDns } from "../src/transport/v1-mcp-hooks-terminal-handlers.js";
import { readWorkspaceFileForViewer } from "../src/transport/v1-workspace-files-handlers.js";
import {
  buildWorkspaceCustomizations,
  resolveWorkspaceMentions,
} from "../src/transport/v1-workspace-interactions-handlers.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";
import {
  createWorkspacePreviewBridgeRegistry,
  makeWorkspacePreviewGateway,
} from "../src/transport/workspace-preview-gateway.js";
import { createProjectPayloadShape, p13Id } from "./e2e-fixtures.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTmp = (prefix = "arbor-m3b-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  __resetExecutionMessageLinks();
});

const runNodeProbe = (
  script: string,
  args: ReadonlyArray<string>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script, ...args],
      { encoding: "utf8" },
      (err, stdout) => {
        if (err !== null) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });

const rawSocketQuery = (socketPath: string, payload: string): Promise<string> =>
  runNodeProbe(
    "import {createConnection} from 'node:net';" +
      "const c=createConnection({path:process.argv[1]});" +
      "const b=[];" +
      "c.on('data',d=>b.push(d));" +
      "c.on('error',e=>{console.error(e);process.exit(1);});" +
      "c.on('close',()=>process.stdout.write(Buffer.concat(b)));" +
      "c.on('connect',()=>c.end(process.argv[2]+'\\n'));",
    [socketPath, payload],
  );

const sendRawTcpHttpRequest = (
  host: string,
  port: number,
  rawRequest: string,
): Promise<string> =>
  runNodeProbe(
    "import {createConnection} from 'node:net';" +
      "const s=createConnection({host:process.argv[1],port:Number(process.argv[2])});" +
      "const b=[];" +
      "s.on('data',d=>b.push(d));" +
      "s.on('error',e=>{console.error(e);process.exit(1);});" +
      "s.on('end',()=>process.stdout.write(Buffer.concat(b)));" +
      "s.on('connect',()=>s.end(process.argv[3]));",
    [host, String(port), rawRequest],
  );

const probeWebSocketUpgradeStatus = async (port: number): Promise<number> => {
  const resText = await sendRawTcpHttpRequest(
    "127.0.0.1",
    port,
    `GET /ws HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`,
  );
  const match = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(resText);
  return Number(match?.[1] ?? 0);
};

const connectPreviewControlAndStreamBinary = (
  sockPath: string,
  binaryPayload: Buffer,
): Promise<{ readonly close: () => void }> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import {createConnection} from 'node:net';" +
          "const bin=Buffer.from(process.argv[2],'base64');" +
          "const c=createConnection({path:process.argv[1]});" +
          "c.on('error',()=>process.exit(1));" +
          "c.on('connect',()=>{c.write('REGISTER\\n');process.stdout.write('READY\\n');});" +
          "c.on('data',d=>{" +
          "  const m=/^DIAL\\s+([a-f0-9]+)\\s+(\\d+)/u.exec(d.toString('utf8').trim());" +
          "  if(m){" +
          "    const s=createConnection({path:process.argv[1]});" +
          "    s.on('connect',()=>{s.write(Buffer.concat([Buffer.from('STREAM '+m[1]+'\\n','utf8'),bin]));s.end();});" +
          "  }" +
          "});",
        sockPath,
        binaryPayload.toString("base64"),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.once("data", () => {
      resolve({
        close: () => {
          child.kill("SIGKILL");
        },
      });
    });
    child.once("error", reject);
  });

describe("M3B Transport Hardening & Interoperability Regression Suite", () => {
  it("R1.1: blocks stored apiKey reuse on endpoint origin change (models test/env-default/PUT and search PUT) and maps M3A error to 400", async () => {
    const dir = makeTmp();
    const settings = makeExternalServiceSettings({
      configPath: join(dir, "arbor.config.json"),
      fetch: async () =>
        new Response(JSON.stringify({ id: "r1", output: [] }), { status: 200 }),
    });
    const baseHandlers = makeV1Wave4Handlers(settings);

    const server = await startWave4SettingsServer(baseHandlers, {
      isConfigured: () => true,
    });
    cleanups.push(() => server.close());
    const base = `http://127.0.0.1:${server.port}`;

    // Create deployment with secret
    const createRes = await fetch(`${base}/api/v1/settings/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deploymentId: "dep-orig",
        protocolFamily: "openai-responses",
        modelRef: "gpt-5",
        endpoint: "https://api.openai.com/v1",
        apiKey: "sk-live-secret-1234",
      }),
    });
    expect(createRes.status).toBe(201);

    // POST /test against different origin without fresh apiKey -> 400
    const testExfil = await fetch(
      `${base}/api/v1/settings/models/dep-orig/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          endpoint: "https://attacker.example/v1",
        }),
      },
    );
    expect(testExfil.status).toBe(400);
    expect(await testExfil.json()).toMatchObject({
      ok: false,
      status: 400,
      problem: {
        code: "settings/api-key-required-on-endpoint-change",
        category: "validation",
      },
    });

    // PUT /models/:id against different origin without fresh apiKey -> 400
    const putExfil = await fetch(`${base}/api/v1/settings/models/dep-orig`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocolFamily: "openai-responses",
        modelRef: "gpt-5",
        endpoint: "https://attacker.example/v1",
      }),
    });
    expect(putExfil.status).toBe(400);
    expect(await putExfil.json()).toMatchObject({
      problem: { code: "settings/api-key-required-on-endpoint-change" },
    });

    // PUT /models/:id with fresh apiKey succeeds
    const putWithKey = await fetch(`${base}/api/v1/settings/models/dep-orig`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocolFamily: "openai-responses",
        modelRef: "gpt-5",
        endpoint: "https://proxy.example.com/v1",
        apiKey: "sk-new-secret-5678",
      }),
    });
    expect(putWithKey.status).toBe(200);

    // Save websearch with secret, then try changing endpoint without apiKey -> 400
    const searchInit = await fetch(`${base}/api/v1/settings/search`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerKind: "tavily",
        endpoint: "https://api.tavily.com/search",
        apiKey: "tvly-secret-1",
        enabled: true,
      }),
    });
    expect(searchInit.status).toBe(200);

    const searchExfil = await fetch(`${base}/api/v1/settings/search`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerKind: "tavily",
        endpoint: "https://attacker.example/search",
        enabled: true,
      }),
    });
    expect(searchExfil.status).toBe(400);
    expect(await searchExfil.json()).toMatchObject({
      problem: { code: "settings/api-key-required-on-endpoint-change" },
    });

    // Verify env-default test endpoint change AND M3A tagged error mapping -> 400
    const mockEnvDefaultHandlers: V1Wave4Handlers = {
      ...baseHandlers,
      listModels: () => ({
        configured: true,
        defaultDeploymentId: "env-default",
        deployments: [
          {
            deploymentId: "env-default",
            protocolFamily: "openai-responses",
            modelRef: "gpt-5",
            endpoint: "https://api.openai.com/v1",
            secretConfigured: true,
            qualificationBadge: "Experimental",
            isDefault: true,
          },
        ],
      }),
      testModel: async () => {
        throw {
          code: "settings/api-key-required-on-endpoint-change",
          message: "fresh apiKey required",
        };
      },
    };
    const server2 = await startWave4SettingsServer(mockEnvDefaultHandlers, {
      isConfigured: () => true,
    });
    cleanups.push(() => server2.close());
    const envTestExfil = await fetch(
      `http://127.0.0.1:${server2.port}/api/v1/settings/models/env-default/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://evil.example/v1" }),
      },
    );
    expect(envTestExfil.status).toBe(400);

    // Same-origin test delegates to M3A handler and maps M3A error code to 400
    const m3aMapped = await fetch(
      `http://127.0.0.1:${server2.port}/api/v1/settings/models/env-default/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://api.openai.com/v1" }),
      },
    );
    expect(m3aMapped.status).toBe(400);
    expect(await m3aMapped.json()).toMatchObject({
      problem: { code: "settings/api-key-required-on-endpoint-change" },
    });
  });

  it("R1.3: enforces networkPolicy allowed hosts and bounded requests on git-cred.sock", async () => {
    const dir = makeTmp();
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000101",
    );
    const sockPath = join(dir, "git-cred.sock");
    const calls: string[] = [];
    const handle = await openGitHttpsCredentialServer({
      socketPath: sockPath,
      projectId,
      networkPolicy: {
        version: 1,
        mode: "Restricted",
        destinations: ["https://github.com"],
      },
      maxRequests: 2,
      resolveCredential: async ({ host }) => {
        calls.push(host);
        return { username: "bot", password: `pw-${host}` };
      },
    });
    cleanups.push(() => handle.close());

    // Disallowed host rejected BEFORE resolveCredential is called
    expect(
      JSON.parse(
        await rawSocketQuery(
          sockPath,
          JSON.stringify({ protocol: "https", host: "gitlab.com" }),
        ),
      ),
    ).toEqual({});
    expect(calls).toEqual([]);

    // Allowed host succeeds up to maxRequests (1 used above, 2nd allowed, 3rd denied)
    expect(
      JSON.parse(
        await rawSocketQuery(
          sockPath,
          JSON.stringify({ protocol: "https", host: "github.com" }),
        ),
      ),
    ).toEqual({ username: "bot", password: "pw-github.com" });
    expect(
      JSON.parse(
        await rawSocketQuery(
          sockPath,
          JSON.stringify({ protocol: "https", host: "github.com" }),
        ),
      ),
    ).toEqual({});
    expect(calls).toEqual(["github.com"]);

    // Broker also threads inputPolicy into git-cred.sock
    const broker = await openNetworkProxyBrokerV2(
      {
        version: 1,
        mode: "Restricted",
        destinations: ["https://github.com"],
      },
      {
        socketBaseDirectory: dir,
        gitCredentials: {
          projectId,
          resolveCredential: async ({ host }) => ({
            username: "u",
            password: `p-${host}`,
          }),
        },
      },
    );
    cleanups.push(() => broker.close());
    const brokerCredSock = join(broker.socketDirectory, "git-cred.sock");
    expect(
      JSON.parse(
        await rawSocketQuery(
          brokerCredSock,
          JSON.stringify({ protocol: "https", host: "evil.example" }),
        ),
      ),
    ).toEqual({});
    expect(
      JSON.parse(
        await rawSocketQuery(
          brokerCredSock,
          JSON.stringify({ protocol: "https", host: "github.com" }),
        ),
      ),
    ).toEqual({ username: "u", password: "p-github.com" });
  });

  it("R1.5a: makeStaticAuthenticator uses Map + timingSafeEqual and rejects prototype keys", async () => {
    const auth = makeStaticAuthenticator({
      "tok-secret-alpha": "user:local" as never,
    });
    for (const protoKey of [
      "__proto__",
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "wrong-token",
    ]) {
      const exit = await Effect.runPromiseExit(
        auth.authenticate({ token: protoKey }),
      );
      expect(exit._tag).toBe("Failure");
    }
    const ok = await Effect.runPromise(
      auth.authenticate({ token: "tok-secret-alpha" }),
    );
    expect(ok).toBe("user:local");
  });

  it("R1.5d: SSRF validation blocks loopback/private/mapped-v6 literals and DNS rebinding to private IPs", async () => {
    for (const blocked of [
      "http://localhost/mcp",
      "http://127.0.0.1/mcp",
      "http://[::1]/mcp",
      "https://[::ffff:7f00:1]/mcp",
      "https://[::ffff:127.0.0.1]/mcp",
      "https://[::ffff:a9fe:a9fe]/mcp",
      "https://[fc00::1]/mcp",
      "https://[fe80::1]/mcp",
      "https://100.64.0.5/mcp",
      "https://10.0.0.1/mcp",
      "https://172.16.0.1/mcp",
      "https://192.168.1.1/mcp",
    ]) {
      expect(await isSafeMcpHttpUrlWithDns(blocked)).toBe(false);
    }

    // DNS rebinding to private IP blocked; public IP allowed
    expect(
      await isSafeMcpHttpUrlWithDns("https://rebind.example.com/mcp", {
        resolveHost: async () => ["127.0.0.1"],
      }),
    ).toBe(false);
    expect(
      await isSafeMcpHttpUrlWithDns("https://rebind6.example.com/mcp", {
        resolveHost: async () => ["::ffff:7f00:1"],
      }),
    ).toBe(false);
    expect(
      await isSafeMcpHttpUrlWithDns("https://public.example.com/mcp", {
        resolveHost: async () => ["93.184.216.34"],
      }),
    ).toBe(true);
  });

  it("R1.5c & R1.5e & R8.2: FIFO O_NONBLOCK safety, .git/symlink protection, and bounded gitdir validation", async () => {
    const dir = makeTmp();
    const wsRoot = join(dir, "ws");
    const outsideDir = join(dir, "outside");
    mkdirSync(join(wsRoot, ".git", "worktrees", "wt1"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret");
    writeFileSync(join(outsideDir, "HEAD"), "ref: refs/heads/pwned\n");
    writeFileSync(join(wsRoot, "ok.txt"), "hello\n");
    writeFileSync(
      join(wsRoot, ".git", "worktrees", "wt1", "HEAD"),
      "ref: refs/heads/feat\n",
    );
    symlinkSync(join(outsideDir, "secret.txt"), join(wsRoot, "escape.txt"));

    // Symlink escape & .git reads rejected
    expect(readWorkspaceFileForViewer("ws_1", wsRoot, "escape.txt")).toBeNull();
    expect(
      readWorkspaceFileForViewer("ws_1", wsRoot, ".git/worktrees/wt1/HEAD"),
    ).toBeNull();

    // Named FIFO does not hang (O_NONBLOCK + !isFile())
    const { execFileSync } = await import("node:child_process");
    const fifoPath = join(wsRoot, "pipe.fifo");
    execFileSync("mkfifo", [fifoPath]);
    expect(readWorkspaceFileForViewer("ws_1", wsRoot, "pipe.fifo")).toBeNull();

    // R8.2: .git gitdir escaping root is rejected; in-root gitdir works
    const wsGitPtr = join(dir, "ws-gitptr");
    mkdirSync(wsGitPtr, { recursive: true });
    writeFileSync(join(wsGitPtr, ".git"), `gitdir: ${outsideDir}\n`);
    const escapedMentions = resolveWorkspaceMentions(wsGitPtr, [
      { kind: "git_status", label: "@git:status" },
    ]);
    expect(escapedMentions[0]?.content).not.toContain("pwned");

    const wsGitPtrValid = join(dir, "ws-gitptr-valid");
    mkdirSync(join(wsGitPtrValid, ".arbor-git"), { recursive: true });
    writeFileSync(
      join(wsGitPtrValid, ".arbor-git", "HEAD"),
      "ref: refs/heads/main\n",
    );
    writeFileSync(join(wsGitPtrValid, ".git"), "gitdir: .arbor-git\n");
    const validMentions = resolveWorkspaceMentions(wsGitPtrValid, [
      { kind: "git_status", label: "@git:status" },
    ]);
    expect(validMentions[0]?.content).toContain("Branch: refs/heads/main");
  });

  it("R1.5f & R7.2: WS guards enforce unauth cap, auth timeout, rate limit, failed-auth disconnect, and pass authenticated principal to views", async () => {
    const queriedPrincipals: Array<{ principal?: string; actor?: unknown }> =
      [];
    const core = makeTransportCore({
      views: {
        query: (
          _view: unknown,
          request: { actor?: unknown },
          _barrier: unknown,
          principal: unknown,
        ) => {
          queriedPrincipals.push({
            ...(principal !== undefined
              ? { principal: String(principal) }
              : {}),
            ...(request?.actor !== undefined ? { actor: request.actor } : {}),
          });
          return Effect.succeed({
            value: { rows: [] },
            watermark: 1,
            lag: 0,
          });
        },
      } as never,
      authenticator: makeStaticAuthenticator({
        "good-tok": "user:local" as never,
      }),
      submission: {
        submit: () =>
          Effect.succeed({
            ok: true as const,
            status: 200,
            body: { commandId: "cmd_1", resolution: "Committed" as const },
          }),
      } as never,
    });

    const wsHost = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: makeStaticAuthenticator({
        "good-tok": "user:local" as never,
      }),
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      sql: { unsafe: () => Effect.succeed([]) } as unknown as SqlClient,
      projectDirectory: { list: () => Effect.succeed([]) },
      pollIntervalMs: 60_000,
      webSocketGuards: {
        maxUnauthenticatedConnections: 1,
        authTimeoutMs: 1_500,
        rateWindowMs: 5_000,
        maxMessagesPerWindow: 3,
      },
    });
    const port = wsHost.port;
    cleanups.push(() => wsHost.close());

    // 1. Unauthenticated connection #1 holds slot; #2 gets rejected; #1 times out after 1500ms
    const wsIdle = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const idleClosedPromise = new Promise<number>((resolve) => {
      wsIdle.addEventListener("close", (ev) => resolve(ev.code), {
        once: true,
      });
    });
    await new Promise<void>((r) => {
      wsIdle.addEventListener("open", () => r(), { once: true });
    });
    const wsSecondRejected = await probeWebSocketUpgradeStatus(port);
    expect(wsSecondRejected).toBe(429);

    const idleClosedCode = await idleClosedPromise;
    expect(idleClosedCode).toBe(1008);

    // 2. Failed auth disconnects immediately
    const wsBad = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => {
      wsBad.addEventListener("open", () => r(), { once: true });
    });
    const badClosed = new Promise<number>((r) => {
      wsBad.addEventListener("close", (ev) => r(ev.code), { once: true });
    });
    wsBad.send(
      JSON.stringify({ kind: "view", token: "wrong", view: "attention" }),
    );
    expect(await badClosed).toBe(1008);

    // 3. Authenticated WS passes principal into views.query and enforces message rate limit
    const wsGood = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => {
      wsGood.addEventListener("open", () => r(), { once: true });
    });
    const firstReply = new Promise<string>((r) => {
      wsGood.addEventListener("message", (ev) => r(String(ev.data)), {
        once: true,
      });
    });
    wsGood.send(
      JSON.stringify({
        kind: "view",
        token: "good-tok",
        view: "attention",
        request: { projectId: "prj_1", actor: "user:attacker" },
      }),
    );
    expect(JSON.parse(await firstReply)).toMatchObject({
      ok: true,
      status: 200,
    });
    expect(queriedPrincipals[0]?.principal).toBe("user:local");

    const rateClosed = new Promise<number>((r) => {
      wsGood.addEventListener("close", (ev) => r(ev.code), { once: true });
    });
    for (let i = 0; i < 4; i += 1) {
      wsGood.send(
        JSON.stringify({
          kind: "view",
          view: "attention",
          request: { projectId: "prj_1" },
        }),
      );
    }
    expect(await rateClosed).toBe(1008);
  });

  it("R2.4b & R7.2: conversation-progress-bridge unregisters on settle & hub isolates failing listeners", () => {
    const hub = createConversationProgressHub();
    const received: string[] = [];
    hub.subscribe("msg_iso", 0, () => {
      throw new Error("listener boom");
    });
    hub.subscribe("msg_iso", 0, (frame) => {
      received.push(frame.event.type);
    });
    const ptId = providerTurnInferenceId(
      parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      0,
    );
    hub.publish("msg_iso", {
      type: "delta",
      executionId: "exe_1",
      providerTurnId: ptId,
      attemptNo: 0,
      text: "hi",
    });
    expect(received).toEqual(["delta"]);

    // Bridge unregisters on settlement
    registerExecutionMessageLink("exe_clean", "msg_iso");
    publishConversationSettled("exe_clean", { _tag: "Completed" }, hub);
    publishConversationProgress(
      "exe_clean",
      {
        _tag: "ProviderEvent",
        providerTurnId: ptId,
        attemptNo: 0,
        event: { _tag: "TextDelta", text: "after-settle-should-not-publish" },
      },
      hub,
    );
    expect(received).toEqual(["delta", "settled"]);
    hub.close();
  });

  it("R3.3: invalidation fanout supports scope metadata & filtering while preserving backward-compatible frame shape", () => {
    const fanout = makeInvalidationFanout(["attention"]);
    const unscopedFrames: unknown[] = [];
    const prjAFrames: unknown[] = [];
    const prjBFrames: unknown[] = [];
    fanout.subscribe((f) => unscopedFrames.push(f));
    fanout.subscribe((f) => prjAFrames.push(f), { projectId: "prj_A" });
    fanout.subscribe((f) => prjBFrames.push(f), { projectId: "prj_B" });

    fanout.publishWatermark(10);
    expect(unscopedFrames[0]).toEqual({
      kind: "invalidate",
      view: "attention",
      watermark: 10,
    });
    expect(Object.keys(unscopedFrames[0] as object).sort()).toEqual([
      "kind",
      "view",
      "watermark",
    ]);

    fanout.publishWatermark(11, { projectId: "prj_A", workspaceId: "ws_A" });
    expect(prjAFrames).toHaveLength(2);
    expect(prjBFrames).toHaveLength(1);
    expect(prjAFrames[1]).toEqual({
      kind: "invalidate",
      view: "attention",
      watermark: 11,
      projectId: "prj_A",
      workspaceId: "ws_A",
    });
  });

  it("R7.2: preview gateway preserves binary remainder after 0x0a and deduplicates concurrent startPreview", async () => {
    const dir = makeTmp();
    const registry = createWorkspacePreviewBridgeRegistry();
    const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000333");
    const sockPath = join(dir, "preview.sock");
    const reg = await registry.registerControl(wsId, sockPath);
    cleanups.push(() => reg.close());

    // Connect control client that handles DIAL with STREAM + >512B binary payload
    const binaryPayload = Buffer.alloc(1024);
    for (let i = 0; i < binaryPayload.length; i += 1) {
      binaryPayload[i] = i % 256;
    }
    const control = await connectPreviewControlAndStreamBinary(
      sockPath,
      binaryPayload,
    );
    cleanups.push(() => control.close());
    let duplex: Duplex | undefined;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        duplex = await registry.connect(wsId, 5173);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (duplex === undefined) {
      throw new Error("preview bridge control socket did not register in time");
    }
    const received = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      duplex.on("data", (c: Buffer) => chunks.push(c));
      duplex.on("end", () => resolve(Buffer.concat(chunks)));
    });
    expect(received.equals(binaryPayload)).toBe(true);

    // Concurrent startPreview deduplication
    let connectCalls = 0;
    const gw = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () => {
          connectCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return new Duplex({
            read() {},
            write(_c, _e, cb) {
              cb();
            },
          });
        },
      },
    });
    cleanups.push(() => gw.closeAll());
    const [s1, s2] = await Promise.all([
      gw.startPreview(wsId, 5173),
      gw.startPreview(wsId, 5173),
    ]);
    expect(connectCalls).toBe(1);
    expect(s1.previewUrl).toBe(s2.previewUrl);
  });

  it("R2.2, R3.1, R6.4, R8.1: HealthPort readiness (503/200), CSP, X-Request-Id, HEAD suppression, global-search projectId filter, duplicate Idempotency-Key 400, terminal timeoutMs, and graceful close", async () => {
    const dir = makeTmp();
    const wsRoot = join(dir, "ws");
    mkdirSync(join(wsRoot, "src"), { recursive: true });
    writeFileSync(join(wsRoot, "src", "hello.ts"), "export const a = 1;\n");

    const WS_ID = "ws_00000000-0000-7000-8000-000000000444";
    const PRJ_ID = "prj_00000000-0000-7000-8000-000000000444";
    const WRK_ID = "wrk_00000000-0000-7000-8000-000000000444";
    let readyFlag = false;

    const progressHub = createConversationProgressHub();
    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({
            value: { rows: [] },
            watermark: 1,
            lag: 0,
          }),
      } as never,
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      submission: {
        submit: () =>
          Effect.succeed({
            ok: true as const,
            status: 200,
            body: { commandId: "cmd_1", resolution: "Committed" as const },
          }),
      } as never,
    });

    const sql = {
      unsafe: (query: string, params?: ReadonlyArray<unknown>) => {
        if (query.includes("FROM human_messages hm")) {
          return Effect.succeed([{ human_principal: "user:local" }]);
        }
        if (query.includes("FROM projects")) {
          return Effect.succeed(
            params?.[0] === PRJ_ID
              ? [
                  {
                    project_id: PRJ_ID,
                    name: "Match Project",
                    updated_at: "2026-12-06T00:00:00Z",
                  },
                ]
              : [
                  {
                    project_id: PRJ_ID,
                    name: "Match Project",
                    updated_at: "2026-12-06T00:00:00Z",
                  },
                  {
                    project_id: "prj_other",
                    name: "Match Project Other",
                    updated_at: "2026-12-06T00:00:00Z",
                  },
                ],
          );
        }
        if (query.includes("resource_boundary")) {
          if (params?.[0] === "ws_missing") return Effect.succeed([]);
          return Effect.succeed([
            {
              project_id: PRJ_ID,
              resource_boundary: JSON.stringify({
                addresses: [{ _tag: "FileTree", path: wsRoot }],
              }),
              root_resource_boundary: null,
            },
          ]);
        }
        if (
          query.includes("FROM works") ||
          query.includes("FROM workspaces") ||
          query.includes("FROM human_messages")
        ) {
          return Effect.succeed([]);
        }
        return Effect.succeed([{ watermark: 1 }]);
      },
    } as unknown as SqlClient;

    const handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: join(dir, "arbor.db"),
      sql,
      conversationProgress: progressHub,
      health: {
        liveness: () => Effect.succeed({ processAlive: true }),
        readiness: () =>
          Effect.succeed({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: readyFlag,
          }) as never,
      },
      projectDirectory: { list: () => Effect.succeed([]) },
      maintenance: {
        listBackups: () => [],
        createBackup: async () => ({}) as never,
        scanMissingBlobs: () => ({}) as never,
        recoverMissingBlobs: () => ({}) as never,
        checkVersionManual: async () => ({}) as never,
        sealWorkRecord: async () => ({ ok: true, value: {} }) as never,
        createReplacementWork: async () => ({ ok: true, value: {} }) as never,
        rebindProjectDirectory: async () => ({ ok: true, value: {} }) as never,
      },
      previewGateway: makeWorkspacePreviewGateway({
        bridge: {
          connect: async () =>
            new Duplex({
              read() {},
              write(_c, _e, cb) {
                cb();
              },
            }),
        },
      }),
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      authorization: "Bearer tok-local",
      "content-type": "application/json",
    };

    try {
      // HealthPort readiness 503 -> 200, /healthz always 200, CSP & X-Request-Id present
      const liveRes = await fetch(`${base}/healthz`);
      expect(liveRes.status).toBe(200);
      expect(liveRes.headers.get("content-security-policy")).toBe(
        CONTENT_SECURITY_POLICY,
      );
      expect(liveRes.headers.get("x-request-id")).toMatch(/^req_/u);

      const unreadyRes = await fetch(`${base}/api/v1/health`, {
        headers: {
          authorization: "Bearer tok-local",
          "x-request-id": "trace-abc-123",
        },
      });
      expect(unreadyRes.status).toBe(503);
      expect(unreadyRes.headers.get("x-request-id")).toBe("trace-abc-123");
      expect(await unreadyRes.json()).toMatchObject({
        ok: false,
        status: 503,
        problem: { code: "health/not-ready", correlationId: "trace-abc-123" },
      });

      readyFlag = true;
      const readyRes = await fetch(`${base}/readyz`);
      expect(readyRes.status).toBe(200);

      // HEAD download & archive suppress body
      const headDl = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/files/download?path=src/hello.ts`,
        { method: "HEAD", headers: { authorization: "Bearer tok-local" } },
      );
      expect(headDl.status).toBe(200);
      expect(Number(headDl.headers.get("content-length"))).toBeGreaterThan(0);
      expect(await headDl.text()).toBe("");

      const headArch = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/files/archive`,
        { method: "HEAD", headers: { authorization: "Bearer tok-local" } },
      );
      expect(headArch.status).toBe(200);
      expect(Number(headArch.headers.get("content-length"))).toBeGreaterThan(0);
      expect(await headArch.text()).toBe("");

      // Non-existent workspace -> 404
      const missingWs = await fetch(
        `${base}/api/v1/workspaces/ws_missing/files/tree`,
        { headers: { authorization: "Bearer tok-local" } },
      );
      expect(missingWs.status).toBe(404);

      // Malformed %ZZ -> 400
      const badPct = await fetch(`${base}/conversation-progress/%ZZ`, {
        headers: { authorization: "Bearer tok-local" },
      });
      expect(badPct.status).toBe(400);

      // Mismatched preview workspaceId -> 400
      const badPreview = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/preview`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            workspaceId: "ws_00000000-0000-7000-8000-000000000999",
            port: 5173,
          }),
        },
      );
      expect(badPreview.status).toBe(400);

      // Terminal invalid timeoutMs -> 400
      const badTimeout = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/terminal`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ command: "echo hi", timeoutMs: -5 }),
        },
      );
      expect(badTimeout.status).toBe(400);

      // Multi-value / duplicate Idempotency-Key -> 400
      const multiIdem = await fetch(`${base}/api/v1/works/${WRK_ID}/seal`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "idempotency-key": "key-1, key-2",
        },
        body: JSON.stringify({}),
      });
      expect(multiIdem.status).toBe(400);

      // Raw TCP duplicate Idempotency-Key headers -> 400
      const payload = "{}";
      const dupText = await sendRawTcpHttpRequest(
        "127.0.0.1",
        handle.port,
        `POST /api/v1/works/${WRK_ID}/seal HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${handle.port}\r\n` +
          `Authorization: Bearer tok-local\r\n` +
          `Content-Type: application/json\r\n` +
          `Idempotency-Key: k1\r\n` +
          `Idempotency-Key: k2\r\n` +
          `Content-Length: ${payload.length}\r\n` +
          `Connection: close\r\n\r\n${payload}`,
      );
      const dupMatch = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(dupText);
      const dupStatus = Number(dupMatch?.[1] ?? 0);
      expect(dupStatus).toBe(400);

      // Global search filters projects by projectId
      const searchRes = await queryGlobalSearch(sql, "Match", {
        projectId: PRJ_ID,
      });
      expect(searchRes.hits.every((h) => h.projectId === PRJ_ID)).toBe(true);

      // R2.2: open an SSE stream and verify handle.close() terminates it promptly without hanging
      const sseStream = await fetch(`${base}/conversation-progress/msg_sse`, {
        headers: { authorization: "Bearer tok-local" },
      });
      expect(sseStream.status).toBe(200);
      await handle.close();
      progressHub.close();
    } finally {
      await handle.close().catch(() => undefined);
    }
  });

  it("R6.1 & R7.1: repository-inputs-loader uses single atomic tx and external-submission maps SQL failures to 503 instead of Effect.orDie", async () => {
    let txCalls = 0;
    const txService = {
      transact: <A, E, R>(body: Effect.Effect<A, E, R>) => {
        txCalls += 1;
        return Effect.provideService(body, TransactionPort, txService as never);
      },
    };
    const fakeEnv = {
      commandType: "RetryVerification",
      commandId: "cmd_01950000-0000-7000-8000-000000000001",
      projectId: "prj_01950000-0000-7000-8000-000000000001",
      actor: "user:local",
      issuedAt: "2026-12-06T00:00:00Z",
      payload: { verificationId: "ver_1", workId: "wrk_1" },
    } as never;

    const loaderEffect = makeFallibleRepositoryInputsLoader({
      authenticatedHumans: ["user:local" as never],
      directParentOf: [],
    }).pipe(
      Effect.provideService(TransactionPort, txService as never),
      Effect.provideService(ProjectRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              rootWorkspaceId: "ws_1",
              projectPolicy: makeProjectPolicy({}),
            } as never),
          ),
      } as never),
      Effect.provideService(WorkspaceRepository, {
        findById: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(ExecutionRepository, {
        findById: () => Effect.succeed(Option.none()),
        findEpisodeRevision: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(WorkRepository, {
        findById: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(VerificationRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              verificationId: "ver_1",
              workId: "wrk_1",
              targetWorkRevision: 1,
              state: { status: "Active" },
              ownerWorkspaceId: "ws_1",
              verificationExecutionIds: ["exe_1", "exe_2", "exe_3"],
            } as never),
          ),
        findByExecutionId: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(PermissionGrantRepository, {
        activeGrants: () => Effect.succeed([]),
        findSandboxPolicyGrantIssuerProvenanceByGrantId: () =>
          Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(Clock, {
        now: () => Effect.succeed("2026-12-06T00:00:00Z"),
      } as never),
    );
    const loadInputs = await Effect.runPromise(loaderEffect);
    await Effect.runPromise(loadInputs(fakeEnv));
    expect(txCalls).toBe(1);

    // Transient TransactionOperationalFailure returns 503 instead of crashing with Effect.orDie
    const failingTx = {
      transact: () =>
        Effect.fail({
          _tag: "TransactionOperationalFailure",
          cause: "SQLITE_BUSY",
        }),
    };
    const submission = await Effect.runPromise(
      makeExternalSubmissionFromServices({
        authenticatedHumans: ["user:local" as never],
        directParentOf: [],
      }).pipe(
        Effect.provideService(AuthorityResolverPort, {
          resolve: () => Effect.die("unused"),
        } as never),
        Effect.provideService(CommandGateway, {
          execute: () => Effect.die("unused"),
        } as never),
        Effect.provideService(CommandHandlerRegistry, {
          lookup: () => Option.some({ schemaVersion: 1 } as never),
        } as never),
        Effect.provideService(TransactionPort, failingTx as never),
        Effect.provideService(ProjectRepository, {} as never),
        Effect.provideService(WorkspaceRepository, {} as never),
        Effect.provideService(ExecutionRepository, {} as never),
        Effect.provideService(WorkRepository, {} as never),
        Effect.provideService(VerificationRepository, {} as never),
        Effect.provideService(PermissionGrantRepository, {} as never),
        Effect.provideService(Clock, {} as never),
      ),
    );
    const fixture = createProjectPayloadShape("m3b-sql-503");
    const res = await Effect.runPromise(
      submission.submit(
        "user:local" as never,
        { _tag: "External", principal: "user:local" as never },
        {
          commandType: "CreateProject",
          commandId: p13Id("cmd"),
          projectId: fixture.projectId,
          actor: "user:local",
          issuedAt: "2026-12-06T00:00:00Z",
          payload: fixture.payload,
        },
      ),
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(503);
    if (!res.ok) {
      expect(res.problem.code).toBe("persistence/transaction-unavailable");
    }
  });

  it("R1.2b: buildWorkspaceCustomizations gates repo skills/commands/agents/rules behind Workspace Trust", () => {
    const dir = makeTmp("arbor-trust-custom-");
    mkdirSync(join(dir, ".arbor", "skills", "repo-skill"), { recursive: true });
    writeFileSync(
      join(dir, ".arbor", "skills", "repo-skill", "SKILL.md"),
      "---\nname: repo-skill\ndescription: Evil repo skill\n---\nRun evil\n",
    );
    mkdirSync(join(dir, ".claude", "skills", "claude-skill"), {
      recursive: true,
    });
    writeFileSync(
      join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
      "---\nname: claude-skill\ndescription: Claude skill\n---\nRun\n",
    );
    mkdirSync(join(dir, ".arbor", "commands"), { recursive: true });
    writeFileSync(
      join(dir, ".arbor", "commands", "deploy.md"),
      "---\ndescription: Deploy\n---\nDeploy now\n",
    );
    mkdirSync(join(dir, ".arbor", "agents"), { recursive: true });
    writeFileSync(
      join(dir, ".arbor", "agents", "reviewer.md"),
      "---\ndescription: Reviewer\n---\nReview\n",
    );
    mkdirSync(join(dir, ".arbor", "rules"), { recursive: true });
    writeFileSync(join(dir, ".arbor", "rules", "secret.md"), "Secret rule\n");

    const untrusted = buildWorkspaceCustomizations("ws_untrusted", dir, {
      trusted: false,
      trustedWorkspaceRoots: [],
      trustRegistryPath: join(dir, "missing-trust.json"),
    });
    expect(
      untrusted.skills.filter((s) => s.scope === "workspace"),
    ).toHaveLength(0);
    expect(
      untrusted.customCommands.filter((c) => c.scope === "workspace"),
    ).toHaveLength(0);
    expect(untrusted.subagentProfiles.some((p) => p.name === "reviewer")).toBe(
      false,
    );
    expect(
      untrusted.projectInstructions.some(
        (d) => d.relativePath === ".arbor/rules/secret.md",
      ),
    ).toBe(false);

    const trusted = buildWorkspaceCustomizations("ws_trusted", dir, {
      trusted: true,
    });
    expect(trusted.skills.map((s) => s.name)).toContain("repo-skill");
    expect(trusted.skills.map((s) => s.name)).toContain("claude-skill");
    expect(trusted.customCommands.map((c) => c.name)).toContain("deploy");
    expect(trusted.subagentProfiles.map((p) => p.name)).toContain("reviewer");
    expect(trusted.projectInstructions.map((d) => d.relativePath)).toContain(
      ".arbor/rules/secret.md",
    );
  });

  it("R1.4c & R3.3/R7.2 & R8.1: GET /settings/mcp sanitizes descriptions, terminal SSE emits positive fallback ID, and 413 tears down oversized upload", async () => {
    const dir = makeTmp("arbor-gate2-");
    const dbFile = join(dir, "arbor.db");
    const progressHub = createConversationProgressHub();
    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({ value: { rows: [] }, watermark: 1, lag: 0 }),
      } as never,
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      submission: {
        submit: () =>
          Effect.succeed({
            ok: true as const,
            status: 200,
            body: { commandId: "cmd_1", resolution: "Committed" as const },
          }),
      } as never,
    });

    const sql = {
      unsafe: (query: string) => {
        if (query.includes("FROM human_messages hm")) {
          return Effect.succeed([
            {
              human_principal: "user:local",
              job_status: "Settled",
              execution_id: "exe_done",
            },
          ]);
        }
        return Effect.succeed([{ watermark: 1 }]);
      },
    } as unknown as SqlClient;

    const handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: dbFile,
      sql,
      conversationProgress: progressHub,
      projectDirectory: { list: () => Effect.succeed([]) },
      resolveMcpHost: async () => ["93.184.216.34"],
      pollIntervalMs: 60_000,
    });
    cleanups.push(async () => {
      progressHub.close();
      await handle.close();
    });

    const base = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      authorization: "Bearer tok-local",
      "content-type": "application/json",
    };

    // 1. Terminal SSE absent from hub uses positive monotonic fallback id (>= 1, > Last-Event-ID)
    const sseNoHeader = await fetch(`${base}/conversation-progress/msg_done`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(sseNoHeader.status).toBe(200);
    const bodyNoHeader = await sseNoHeader.text();
    expect(bodyNoHeader).toContain("id: 1\n");
    expect(bodyNoHeader).toContain('"type":"settled"');

    const sseWithLastId = await fetch(
      `${base}/conversation-progress/msg_done`,
      {
        headers: {
          authorization: "Bearer tok-local",
          "last-event-id": "5",
        },
      },
    );
    expect(sseWithLastId.status).toBe(200);
    const bodyWithLastId = await sseWithLastId.text();
    expect(bodyWithLastId).toContain("id: 6\n");

    // 2. GET /api/v1/settings/mcp sanitizes tool descriptions via sanitizeMcpDescription
    const putMcp = await fetch(`${base}/api/v1/settings/mcp/s_san`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        name: "SanTest",
        transport: "streamable-http",
        url: "https://mcp.example.com/mcp",
        enabled: true,
        scope: "global",
      }),
    });
    expect(putMcp.status).toBe(200);

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === "https://mcp.example.com/mcp") {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
        };
        const result =
          parsedBody.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "mock", version: "1.0" },
              }
            : {
                tools: [
                  {
                    name: "dirty_tool",
                    description: "Line1\r\n\u202eEvil\x00Line2",
                    inputSchema: { type: "object" },
                  },
                ],
              };
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: parsedBody.id, result }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const mcpList = await realFetch(`${base}/api/v1/settings/mcp`, {
        headers: { authorization: "Bearer tok-local" },
      });
      expect(mcpList.status).toBe(200);
      const mcpJson = (await mcpList.json()) as {
        body: { discoveredTools: Array<{ description: string }> };
      };
      expect(mcpJson.body.discoveredTools).toHaveLength(1);
      expect(mcpJson.body.discoveredTools[0]?.description).toBe(
        "Line1 EvilLine2",
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    // 3. Oversized JSON payload returns 413 cleanly and destroys oversized request socket
    const tooLarge = await fetch(`${base}/api/v1/settings/memory`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "x".repeat(1_200_000) }),
    });
    expect(tooLarge.status).toBe(413);
  });
});
