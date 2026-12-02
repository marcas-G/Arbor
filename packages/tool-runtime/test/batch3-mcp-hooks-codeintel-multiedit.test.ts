import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectId } from "@arbor/domain";
import type {
  ProjectToolRegistryService,
  SandboxProcessRunner,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  bindMcpServerToolsToProjectRegistry,
  buildOAuthAuthorizeUrl,
  buildWorkspaceRepoMap,
  classifyMcpToolSemantics,
  encodeLspFrame,
  exchangeOAuthPkceToken,
  generatePkceChallenge,
  grepExecutor,
  LspClientSession,
  McpClientSession,
  makeMcpToolExecutor,
  makeSandboxedStdioMcpTransport,
  makeStreamableHttpMcpTransport,
  multiEditExecutor,
  parseLspFrames,
  runLifecycleHooks,
} from "../src/index.js";

describe("Batch 3 (Issues 214, 215, 216): MCP, Lifecycle Hooks, multi_edit, grep, Repo Map & LSP", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-b3-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("handles MCP Streamable HTTP & sandboxed stdio, OAuth PKCE, tool execution & ProjectToolRegistry binding", async () => {
    const httpTransport = makeStreamableHttpMcpTransport({
      url: "https://mcp.example.test/rpc",
      fetchImpl: async (_url, init) => {
        const req = JSON.parse(init?.body ?? "{}") as {
          readonly id: number;
          readonly method: string;
        };
        const resultByMethod: Record<string, unknown> = {
          initialize: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "demo" },
          },
          "tools/list": {
            tools: [
              {
                name: "query_issues",
                description: "Search tracker issues",
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: "object",
                  properties: { q: { type: "string" } },
                },
              },
            ],
          },
          "tools/call": { content: [{ type: "text", text: "issue-42: open" }] },
          "resources/list": {
            resources: [{ uri: "demo://spec", name: "spec" }],
          },
          "prompts/list": { prompts: [{ name: "triage" }] },
        };
        return {
          ok: true,
          status: 200,
          headers: { get: (n) => (n === "mcp-session-id" ? "sess-1" : null) },
          text: async () =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: resultByMethod[req.method] ?? {},
            }),
        };
      },
    });
    const session = new McpClientSession("github", httpTransport);
    const tools = await session.listTools();
    expect(tools).toHaveLength(1);
    const firstTool = tools[0];
    if (firstTool === undefined) throw new Error("expected first MCP tool");
    expect(classifyMcpToolSemantics(firstTool).readOnly).toBe(true);
    expect((await session.listResources())[0]?.uri).toBe("demo://spec");
    expect((await session.listPrompts())[0]?.name).toBe("triage");

    const executor = makeMcpToolExecutor({
      serverId: "github",
      tool: firstTool,
      session,
    });
    expect(executor.name).toBe("mcp__github__query_issues");
    const execRes = await Effect.runPromise(
      executor.execute({
        intent: { argumentsJson: JSON.stringify({ q: "bug" }) } as never,
        sandbox: {} as never,
      } as never),
    );
    expect(execRes.settlement._tag).toBe("Success");
    expect(execRes.observation.text).toContain("issue-42: open");

    const registered: unknown[] = [];
    const mockRegistry: ProjectToolRegistryService = {
      register: (input) => {
        registered.push(input);
        return Effect.void;
      },
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () => Effect.succeed([]),
    };
    const defs = await Effect.runPromise(
      bindMcpServerToolsToProjectRegistry({
        registry: mockRegistry,
        projectId: "prj_1" as ProjectId,
        serverId: "github",
        version: "1.0.0",
        tools,
      }).pipe(
        Effect.provideService({} as never, {} as never) as never,
      ) as Effect.Effect<ReadonlyArray<{ name: string }>>,
    );
    expect(defs[0]?.name).toBe("mcp__github__query_issues");
    expect(registered).toHaveLength(1);

    const stdioRunner: SandboxProcessRunner = () =>
      Effect.succeed({
        _tag: "Completed",
        exitCode: 0,
        stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } })}\n`,
        stderr: "",
        timedOut: false,
        truncated: false,
      });
    const stdioSession = new McpClientSession(
      "local",
      makeSandboxedStdioMcpTransport({
        command: "mcp-local",
        runner: stdioRunner,
      }),
    );
    const stdioReply = await stdioSession.listTools();
    expect(stdioReply).toEqual([]);

    const pkce = generatePkceChallenge();
    const authUrl = buildOAuthAuthorizeUrl({
      authorizationUrl: "https://auth.example.test/authorize",
      clientId: "arbor-cli",
      redirectUri: "http://127.0.0.1:4310/oauth/cb",
      scopes: ["read", "write"],
      pkce,
    });
    expect(authUrl).toContain("code_challenge_method=S256");
    const token = await exchangeOAuthPkceToken({
      tokenUrl: "https://auth.example.test/token",
      clientId: "arbor-cli",
      code: "abc",
      redirectUri: "http://127.0.0.1:4310/oauth/cb",
      codeVerifier: pkce.codeVerifier,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({ access_token: "tok-123", token_type: "Bearer" }),
      }),
    });
    expect(token.accessToken).toBe("tok-123");
  });

  it("enforces deterministic lifecycle hooks exit-code contract (0 allow, 2 block + stderr feedback)", async () => {
    const blockingRunner: SandboxProcessRunner = () =>
      Effect.succeed({
        _tag: "Completed",
        exitCode: 2,
        stdout: "",
        stderr: "Forbidden: do not push to protected branch",
        timedOut: false,
        truncated: false,
      });
    const blocked = await runLifecycleHooks({
      rules: [
        {
          id: "guard-shell",
          event: "PreToolUse",
          enabled: true,
          matcher: "shell",
          kind: "command",
          command: "./scripts/guard.sh",
        },
      ],
      payload: {
        event: "PreToolUse",
        workspaceId: "ws_1",
        toolName: "shell",
      },
      processRunner: blockingRunner,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockedByHookId).toBe("guard-shell");
    expect(blocked.feedbackToModel).toContain("Forbidden");
  });

  it("applies multi_edit atomically and rolls back completely if any hunk fails", async () => {
    const root = makeTmp();
    const file = join(root, "sample.ts");
    writeFileSync(file, "const a = 1;\nconst b = 2;\n");
    const sandbox = {
      rootPath: root,
      mounts: [{ ref: "workspace", rootPath: root, access: "ReadWrite" }],
    } as never;

    const okRes = await Effect.runPromise(
      multiEditExecutor.execute({
        intent: {
          invocationId: "inv_1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "sample.ts" },
            edits: [
              { oldString: "const a = 1;", newString: "const a = 10;" },
              { oldString: "const b = 2;", newString: "const b = 20;" },
            ],
          }),
        } as never,
        sandbox,
      } as never),
    );
    expect(okRes.settlement._tag).toBe("Success");
    expect(readFileSync(file, "utf8")).toBe("const a = 10;\nconst b = 20;\n");

    const failRes = await Effect.runPromise(
      multiEditExecutor.execute({
        intent: {
          invocationId: "inv_2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "sample.ts" },
            edits: [
              { oldString: "const a = 10;", newString: "const a = 99;" },
              { oldString: "NON_EXISTENT", newString: "x" },
            ],
          }),
        } as never,
        sandbox,
      } as never),
    );
    expect(failRes.settlement._tag).toBe("ExpectedFailure");
    expect(readFileSync(file, "utf8")).toBe("const a = 10;\nconst b = 20;\n");
  });

  it("supports grep context lines, includeGlobs, .gitignore filtering, AST Repo Map & LSP framing", async () => {
    const root = makeTmp();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(root, "ignored.ts"), "export function needle() {}\n");
    writeFileSync(
      join(root, "src", "app.ts"),
      "line1\nexport function needle(x: number) {\n  // @ts-ignore\n  return x;\n}\n",
    );
    const sandbox = {
      rootPath: root,
      mounts: [{ ref: "workspace", rootPath: root, access: "ReadOnly" }],
    } as never;

    const grepRes = await Effect.runPromise(
      grepExecutor.execute({
        intent: {
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "needle",
            beforeContext: 1,
            afterContext: 1,
            includeGlobs: ["**/*.ts"],
            respectGitignore: true,
          }),
        } as never,
        sandbox,
      } as never),
    );
    expect(grepRes.settlement._tag).toBe("Success");
    const parsed = JSON.parse(grepRes.observation.text) as {
      readonly matches: ReadonlyArray<{
        readonly path: string;
        readonly before?: ReadonlyArray<string>;
        readonly after?: ReadonlyArray<string>;
      }>;
    };
    expect(parsed.matches).toHaveLength(1);
    expect(parsed.matches[0]?.path).toBe("src/app.ts");
    expect(parsed.matches[0]?.before).toEqual(["line1"]);

    const repoMap = buildWorkspaceRepoMap(root);
    expect(repoMap.symbols.some((s) => s.name === "needle")).toBe(true);
    expect(
      repoMap.diagnostics.some((d) => d.message.includes("@ts-ignore")),
    ).toBe(true);

    const encoded = encodeLspFrame({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    expect(parseLspFrames(encoded).messages).toHaveLength(1);

    const lsp = new LspClientSession({
      exchange: async () =>
        Buffer.concat([
          encodeLspFrame({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: {
              uri: "file:///src/app.ts",
              diagnostics: [
                {
                  range: { start: { line: 1, character: 2 } },
                  severity: 1,
                  message: "Type mismatch",
                  source: "tsserver",
                },
              ],
            },
          }),
          encodeLspFrame({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
        ]),
    });
    const initReply = await lsp.request<{ readonly ok: boolean }>(
      "initialize",
      {},
    );
    expect(initReply.ok).toBe(true);
    expect(lsp.getDiagnostics()[0]?.message).toBe("Type mismatch");
  });
});
