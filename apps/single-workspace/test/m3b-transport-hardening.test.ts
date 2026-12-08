import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectId, parse } from "@arbor/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { openGitSmartHttpProxyServer } from "../src/transport/git-smart-http-proxy.js";
import { openNetworkProxyBrokerV2 } from "../src/transport/network-proxy-broker-v2.js";
import {
  makeV1Wave4Handlers,
  startWave4SettingsServer,
  type V1Wave4Handlers,
} from "../src/transport/v1-external-service-handlers.js";
import { isSafeMcpHttpUrlWithDns } from "../src/transport/v1-mcp-hooks-terminal-handlers.js";
import { readWorkspaceFileForViewer } from "../src/transport/v1-workspace-files-handlers.js";
import {
  buildWorkspaceCustomizations,
  resolveWorkspaceMentions,
} from "../src/transport/v1-workspace-interactions-handlers.js";
import {
  createM3bTestHarness,
  rawSocketQuery,
} from "./m3b-transport-hardening.support.js";

const { makeTmp, addCleanup, cleanup } = createM3bTestHarness();
afterEach(cleanup);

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
    addCleanup(() => server.close());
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
    addCleanup(() => server2.close());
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

  it("R1.3 / DRP-5: enforces networkPolicy allowed hosts, strict git routes, and bounded requests on git-proxy.sock", async () => {
    const dir = makeTmp();
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000101",
    );
    const sockPath = join(dir, "git-proxy.sock");
    const calls: string[] = [];
    const handle = await openGitSmartHttpProxyServer({
      socketPath: sockPath,
      projectId,
      allowedHosts: ["github.com", "gitlab.com"],
      networkPolicy: {
        version: 1,
        mode: "Restricted",
        destinations: ["https://github.com"],
      },
      maxRequests: 3,
      resolveCredential: async ({ host }) => {
        calls.push(host);
        return { username: "bot", password: `pw-${host}` };
      },
      upstreamRequest: async (req) => ({
        statusCode: 200,
        headers: {
          "content-type": "application/x-git-upload-pack-advertisement",
        },
        body: Buffer.from(`ok:${req.headers.authorization}`),
      }),
    });
    addCleanup(() => handle.close());

    const sendSocketHttp = async (socketFile: string, path: string) => {
      const raw = await rawSocketQuery(
        socketFile,
        `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r`,
      );
      const status = Number.parseInt(
        /^HTTP\/1\.[01]\s+(\d{3})/u.exec(raw)?.[1] ?? "0",
        10,
      );
      const splitIdx = raw.indexOf("\r\n\r\n");
      const body = splitIdx >= 0 ? raw.slice(splitIdx + 4) : raw;
      return { status, body };
    };

    // Disallowed host rejected BEFORE resolveCredential is called
    expect(
      (
        await sendSocketHttp(
          sockPath,
          "/gitlab.com/org/repo.git/info/refs?service=git-upload-pack",
        )
      ).status,
    ).toBe(403);
    expect(calls).toEqual([]);

    // Non-Git REST route rejected BEFORE resolveCredential is called
    expect(
      (await sendSocketHttp(sockPath, "/github.com/api/v3/user")).status,
    ).toBe(403);
    expect(calls).toEqual([]);

    // Allowed host succeeds within maxRequests, next exceeds bound
    const ok = await sendSocketHttp(
      sockPath,
      "/github.com/org/repo.git/info/refs?service=git-upload-pack",
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toContain("Basic Ym90OnB3LWdpdGh1Yi5jb20=");
    expect(
      (
        await sendSocketHttp(
          sockPath,
          "/github.com/org/repo.git/info/refs?service=git-upload-pack",
        )
      ).status,
    ).toBe(403);
    expect(calls).toEqual(["github.com"]);

    // Broker also threads inputPolicy into git-proxy.sock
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
          hosts: ["github.com", "evil.example"],
          resolveCredential: async ({ host }) => ({
            username: "u",
            password: `p-${host}`,
          }),
        },
      },
    );
    addCleanup(() => broker.close());
    expect(broker.gitProxyHosts).toEqual(["github.com"]);
    const brokerGitSock = join(broker.socketDirectory, "git-proxy.sock");
    expect(
      (
        await sendSocketHttp(
          brokerGitSock,
          "/evil.example/org/repo.git/info/refs?service=git-upload-pack",
        )
      ).status,
    ).toBe(403);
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
});
