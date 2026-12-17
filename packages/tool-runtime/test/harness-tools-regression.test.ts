import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Actor,
  ArtifactId,
  ExecutionId,
  LeaseGeneration,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  ArtifactService,
  Clock,
  ProjectEnvironmentPort,
  ResourceAdmission,
  SandboxPort,
  ToolDefinitionStore,
  type ToolExecutionContext,
  type ToolIntent,
  ToolInvocationStore,
  ToolRuntimePort,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_TOOLS,
  classifyShellCommand,
  createShellExecutor,
  editExecutor,
  globExecutor,
  grepExecutor,
  listExecutor,
  makeFetchExecutor,
  readExecutor,
  ToolRuntimeLive,
  validatePublicHttpUrl,
  validateResolvedAddresses,
  websearchExecutor,
} from "../src/index.js";
import {
  DEFAULT_TOOL_OBSERVATION_LIMIT,
  getFullObservationText,
} from "../src/runtime/errors.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const tempRoots: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

const requireToolDef = (name: string) => {
  const found = BUILTIN_TOOLS.find((d) => d.name === name);
  if (found === undefined)
    throw new Error(`missing builtin definition: ${name}`);
  return found;
};

const makeShellRuntimeLayer = (input: {
  readonly root: string;
  readonly projectId: ProjectId;
  readonly exitCode: number;
  readonly stdout: string;
  readonly storedArtifacts?: Array<{ bytes: Uint8Array; kind: string }>;
  readonly settledRefs?: Array<string | null>;
}) => {
  const baseShell = createShellExecutor();
  const shell = {
    ...baseShell,
    execute: (execInput: Parameters<typeof baseShell.execute>[0]) =>
      baseShell.execute({
        ...execInput,
        runProcess: () =>
          Effect.succeed({
            _tag: "Completed" as const,
            exitCode: input.exitCode,
            stdout: input.stdout,
            stderr: "",
            timedOut: false,
            truncated: false,
          }),
      }),
  };
  const def = requireToolDef("shell");
  return ToolRuntimeLive([shell], {
    processExecutionMode: "NativeOsSupportedOnly",
    nativeOsSupportedTupleAvailable: true,
    testOnlyAllowTrustedLocalProcessExecution: true,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ToolDefinitionStore, {
          definition: () => Effect.succeed(Option.some(def)),
          all: () => Effect.succeed([def]),
        } as never),
        Layer.succeed(SandboxPort, {
          open: () => Effect.succeed(fsToolSandbox(input.root, "ReadWrite")),
          close: () => Effect.void,
        } as never),
        Layer.succeed(ResourceAdmission, {
          admit: () => Effect.succeed({ _tag: "Admitted" as const }),
        } as never),
        Layer.succeed(ToolInvocationStore, {
          findById: () => Effect.succeed(Option.none()),
          findUnsettled: () => Effect.succeed([]),
          recordIntent: () => Effect.succeed("Recorded" as const),
          recordNoEffectDenial: (
            record: unknown,
            reasonCode: unknown,
            settledAt: string,
          ) =>
            Effect.succeed({
              ...(record as object),
              effectAdmissionState: "NotAdmitted",
              settledAt,
              settlement: { _tag: "Denied", reasonCode },
              resultRef: null,
            }),
          admitEffect: () => Effect.succeed({ _tag: "Admitted" as const }),
          settle: (_id: unknown, _s: unknown, ref: string | null) => {
            input.settledRefs?.push(ref);
            return Effect.succeed(true);
          },
        } as never),
        Layer.succeed(WorkspaceRepository, {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              Option.some({
                workspaceId: id,
                projectId: input.projectId,
                parentWorkspaceId: null,
                resourceBoundaryRevision: 0,
                resourceBoundary: {
                  addresses: [{ _tag: "GitWorktree", path: input.root }],
                },
              }),
            ),
        } as never),
        Layer.succeed(ProjectEnvironmentPort, {
          resolve: (_pid: unknown, addresses: ReadonlyArray<unknown>) =>
            Effect.succeed({
              regions: addresses.map((address) => ({
                resourceSpaceId: "rs_1",
                normalizedRegion: address,
              })),
              observedEnvironmentRevision: "env-1",
            }),
        } as never),
        Layer.succeed(TransactionPort, {
          transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
        } as never),
        Layer.succeed(Clock, {
          now: () => Effect.succeed("2026-12-02T00:00:00.000Z"),
        } as never),
        ...(input.storedArtifacts === undefined
          ? []
          : [
              Layer.succeed(ArtifactService, {
                store: (bytes: Uint8Array, kind: string) => {
                  input.storedArtifacts?.push({ bytes, kind });
                  return Effect.succeed({
                    artifactId: parse(ArtifactId)(
                      "art_00000000-0000-7000-8000-000000000101",
                    ),
                  });
                },
              } as never),
            ]),
      ),
    ),
  );
};

const makeShellContext = (input: {
  readonly projectId: ProjectId;
  readonly suffix: string;
  readonly verifier?: boolean;
}): ToolExecutionContext => {
  const def = requireToolDef("shell");
  const workspaceId = parse(WorkspaceId)(
    `ws_00000000-0000-7000-8000-00000000000${input.suffix}`,
  );
  const executionId = parse(ExecutionId)(
    `exe_00000000-0000-7000-8000-00000000000${input.suffix}`,
  );
  const sessionId = parse(SessionId)(
    `ses_00000000-0000-7000-8000-00000000000${input.suffix}`,
  );
  const principal = parse(Principal)("principal:local-user");
  return {
    executionId,
    ...(input.verifier === true
      ? {
          independentVerificationTarget: {
            verificationId: parse(VerificationId)(
              "ver_00000000-0000-7000-8000-000000000001",
            ),
            workId: parse(WorkId)("wrk_00000000-0000-7000-8000-000000000001"),
            targetWorkRevision: parse(WorkRevision)(1),
          },
        }
      : {}),
    workspaceId,
    sessionId,
    projectId: input.projectId,
    actor: parse(Actor)(
      input.verifier === true ? "agent:verifier" : "agent:worker",
    ),
    authenticatedPrincipal: principal,
    authority: {
      principal,
      workspaceId,
      executionId,
      toolName: "shell",
      toolVersion: def.version,
      sourceRevision: "fixture-authority-revision",
      resourceSpaceIds: ["rs_1"],
      allowedCapabilities: def.capabilityMetadata,
      controlBasisDigest: "0".repeat(64),
      expiresAt: "2027-01-01T00:00:00.000Z",
      delegationDepth: 0,
    },
    controlBasisDigest: "0".repeat(64),
    executionFence: {
      executionId,
      workerId: "w1",
      workerIncarnationId: "inc1",
      fencingGeneration: parse(LeaseGeneration)(1),
    },
    requestedAt: "2026-12-02T00:00:00.000Z",
  };
};

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("S-04: 24 KB head+tail valid JSON + full ArtifactService + line numbers + safe errors", () => {
  it("keeps shell output valid JSON <= 24 KB with 25%/75% head+tail and stores full raw output on ExpectedFailure", async () => {
    const root = makeTempDir("arbor-s04-shell-");
    const sandbox = fsToolSandbox(root, "ReadWrite");
    const headMarker = "HEAD_BANNER_START_12345";
    const tailMarker =
      "FAIL src/app.test.ts:42 AssertionError: expected 1 to be 2";
    const bigStdout = `${headMarker}\n${"log line ".repeat(5_000)}\n${tailMarker}`;
    const shell = createShellExecutor();
    const intent: ToolIntent = {
      invocationId: parse(ToolInvocationId)(
        "tin_00000000-0000-7000-8000-000000000101",
      ),
      callRef: "call-1",
      toolName: "shell",
      toolVersion: "2",
      argumentsJson: JSON.stringify({
        command: "pnpm test",
        cwd: { mount: "workspace", path: "." },
      }),
      approvalId: null,
    };
    const result = await Effect.runPromise(
      shell.execute({
        intent,
        definition: requireToolDef("shell"),
        context: {} as ToolExecutionContext,
        sandbox,
        regions: [],
        runProcess: () =>
          Effect.succeed({
            _tag: "Completed" as const,
            exitCode: 1,
            stdout: bigStdout,
            stderr: "stderr summary",
            timedOut: false,
            truncated: false,
          }),
      }),
    );

    expect(result.settlement._tag).toBe("ExpectedFailure");
    expect(result.observation.truncated).toBe(true);
    expect(result.observation.text.length).toBeLessThanOrEqual(
      DEFAULT_TOOL_OBSERVATION_LIMIT,
    );
    const parsed = JSON.parse(result.observation.text) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      truncated: boolean;
    };
    expect(parsed.exitCode).toBe(1);
    expect(parsed.truncated).toBe(true);
    expect(parsed.stdout).toContain(headMarker);
    expect(parsed.stdout).toContain(tailMarker);
    expect(parsed.stdout).toContain("...[truncated ");

    const fullRaw = JSON.parse(getFullObservationText(result.observation)) as {
      stdout: string;
    };
    expect(fullRaw.stdout).toBe(bigStdout);
  });

  it("adds 1-based line numbers to read output while staying backward-compatible and valid JSON on large files", async () => {
    const root = makeTempDir("arbor-s04-read-");
    const lines = Array.from(
      { length: 1_500 },
      (_, i) => `line-${i + 1}-${"x".repeat(30)}`,
    );
    writeFileSync(join(root, "big.txt"), lines.join("\n"));
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const smallRes = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "big.txt" },
            offset: 0,
            limit: 40,
          }),
        },
        sandbox,
      ),
    );
    expect(smallRes.settlement._tag).toBe("Success");
    const smallJson = JSON.parse(smallRes.observation.text);
    expect(smallJson.text).toBeUndefined();
    expect(smallJson.numberedText).toContain("1: line-1-");
    expect(smallJson.numberedText).toContain("2: li");
    expect(smallJson.startLine).toBe(1);
    expect(smallJson.totalLines).toBe(1_500);

    const largeRes = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "big.txt" },
          }),
        },
        sandbox,
      ),
    );
    expect(largeRes.settlement._tag).toBe("Success");
    expect(largeRes.observation.truncated).toBe(true);
    expect(largeRes.observation.text.length).toBeLessThanOrEqual(
      DEFAULT_TOOL_OBSERVATION_LIMIT,
    );
    const largeJson = JSON.parse(largeRes.observation.text);
    expect(largeJson.text).toBeUndefined();
    expect(largeJson.numberedText).toContain("1: line-1-");
    expect(largeJson.numberedText).toContain("1500: line-1500-");
    const fullRead = JSON.parse(getFullObservationText(largeRes.observation));
    expect(fullRead.text).toBe(lines.join("\n"));
  });

  it("keeps fetch, list, and websearch outputs valid JSON <= 24 KB on large payloads", async () => {
    const root = makeTempDir("arbor-s04-list-");
    for (let i = 0; i < 200; i += 1) {
      writeFileSync(
        join(root, `file-${String(i).padStart(3, "0")}-${"a".repeat(140)}.txt`),
        "x",
      );
    }
    const sandbox = fsToolSandbox(root, "ReadOnly");
    const listRes = await Effect.runPromise(
      executeFsTool(
        listExecutor,
        {
          toolName: "list",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            depth: 1,
          }),
        },
        sandbox,
      ),
    );
    expect(listRes.observation.text.length).toBeLessThanOrEqual(
      DEFAULT_TOOL_OBSERVATION_LIMIT,
    );
    expect(() => JSON.parse(listRes.observation.text)).not.toThrow();

    const bigBody = `FETCH_HEAD ${"w".repeat(60_000)} FETCH_TAIL`;
    const fetchExec = makeFetchExecutor({
      download: async () => ({
        finalUrl: "https://example.com/big",
        contentType: "text/plain",
        bytes: new TextEncoder().encode(bigBody),
      }),
    });
    const fetchRes = await Effect.runPromise(
      fetchExec.execute({
        intent: {
          invocationId: parse(ToolInvocationId)(
            "tin_00000000-0000-7000-8000-000000000102",
          ),
          callRef: "call-fetch",
          toolName: "fetch",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            url: "https://example.com/big",
            maxChars: 80_000,
          }),
          approvalId: null,
        },
        definition: requireToolDef("fetch"),
        context: {} as ToolExecutionContext,
        sandbox,
        regions: [],
      }),
    );
    expect(fetchRes.observation.text.length).toBeLessThanOrEqual(
      DEFAULT_TOOL_OBSERVATION_LIMIT,
    );
    const parsedFetch = JSON.parse(fetchRes.observation.text);
    expect(parsedFetch.content).toContain("FETCH_HEAD");
    expect(parsedFetch.content).toContain("FETCH_TAIL");

    const wsRes = await Effect.runPromise(
      websearchExecutor.execute({
        intent: {
          invocationId: parse(ToolInvocationId)(
            "tin_00000000-0000-7000-8000-000000000103",
          ),
          callRef: "call-ws",
          toolName: "websearch",
          toolVersion: "1",
          argumentsJson: JSON.stringify({ query: "arbor", maxResults: 5 }),
          approvalId: null,
        },
        definition: requireToolDef("websearch"),
        context: {} as ToolExecutionContext,
        sandbox,
        regions: [],
        webSearch: {
          search: () =>
            Effect.succeed({
              providerKind: "tavily" as const,
              results: Array.from({ length: 5 }, (_, idx) => ({
                title: `Result ${idx}`,
                url: `https://example.com/${idx}`,
                snippet: `SNIP_${idx}_${"s".repeat(10_000)}`,
              })),
            }),
        },
      }),
    );
    expect(wsRes.observation.text.length).toBeLessThanOrEqual(
      DEFAULT_TOOL_OBSERVATION_LIMIT,
    );
    expect(() => JSON.parse(wsRes.observation.text)).not.toThrow();
  });

  it("preserves safe actionable filesystem error messages without leaking host paths", async () => {
    const root = makeTempDir("arbor-s04-fserr-");
    writeFileSync(join(root, "doc.txt"), "alpha beta alpha");
    const sandbox = fsToolSandbox(root, "ReadWrite");

    const missingRes = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "does-not-exist.txt" },
          }),
        },
        sandbox,
      ),
    );
    expect(missingRes.settlement._tag).toBe("ExpectedFailure");
    expect(missingRes.observation.text).toBe("sandbox target does not exist");
    expect(missingRes.observation.text).not.toContain(root);

    const ambiguousEdit = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "doc.txt" },
            oldString: "alpha",
            newString: "gamma",
          }),
        },
        sandbox,
      ),
    );
    expect(ambiguousEdit.settlement._tag).toBe("ExpectedFailure");
    expect(ambiguousEdit.observation.text).toContain(
      "edit string is missing or ambiguous",
    );
    expect(ambiguousEdit.observation.text).toContain("matched");
  });

  it("persists full unabridged raw output to ArtifactService on ExpectedFailure", async () => {
    const root = makeTempDir("arbor-s04-artifact-");
    const storedArtifacts: Array<{ bytes: Uint8Array; kind: string }> = [];
    const settledRefs: Array<string | null> = [];
    const bigStdout = `START\n${"z".repeat(40_000)}\nEND_STACK_TRACE`;
    const def = requireToolDef("shell");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000001",
    );
    const layer = makeShellRuntimeLayer({
      root,
      projectId,
      exitCode: 1,
      stdout: bigStdout,
      storedArtifacts,
      settledRefs,
    });
    const invocationId = parse(ToolInvocationId)(
      "tin_00000000-0000-7000-8000-000000000201",
    );
    const context = makeShellContext({ projectId, suffix: "1" });

    const obs = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ToolRuntimePort;
        return yield* runtime.invoke(
          {
            invocationId,
            callRef: "call-art-1",
            toolName: "shell",
            toolVersion: def.version,
            argumentsJson: JSON.stringify({
              command: "git status",
              cwd: { mount: "workspace", path: "." },
            }),
            approvalId: null,
          },
          context,
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(obs._tag).toBe("ExpectedFailure");
    expect(storedArtifacts).toHaveLength(1);
    const persisted = JSON.parse(
      new TextDecoder().decode(storedArtifacts[0]?.bytes),
    );
    expect(persisted.stdout).toBe(bigStdout);
    expect(settledRefs[0]).toBe("art_00000000-0000-7000-8000-000000000101");
  });
});

describe("3.3: shell-risk-classifier bypasses, Ask false positives, and Verifier shell exemption", () => {
  it("blocks newline and compound hard-denied commands even in Bypass mode", () => {
    for (const command of [
      "true\nsudo id",
      "true && rm -rf /",
      "echo hi; sudo ls",
      "echo $(sudo whoami)",
      "FOO=1 sudo rm -rf /",
      "true\r\nshutdown now",
    ]) {
      expect(
        classifyShellCommand(command, { mode: "Bypass" }).decision,
        command,
      ).toBe("Deny");
      expect(
        classifyShellCommand(command, { mode: "Ask" }).decision,
        command,
      ).toBe("Deny");
    }
  });

  it("blocks git diff --output=... from Ask read-only exemption", () => {
    expect(
      classifyShellCommand("git diff --output=overwrite.ts", { mode: "Ask" })
        .decision,
    ).toBe("RequireApproval");
    expect(
      classifyShellCommand("git diff --output overwrite.ts", { mode: "Ask" })
        .decision,
    ).toBe("RequireApproval");
    expect(
      classifyShellCommand("git diff HEAD~1", { mode: "Ask" }).decision,
    ).toBe("Allow");
  });

  it("allows read-only and local build/test shell commands in Ask mode and gates mutating/dangerous-env commands (V3.1-D4)", () => {
    for (const command of [
      "git status --short",
      "git branch -a",
      "git show HEAD",
      "git rev-parse HEAD",
      'rg "pattern" src/',
      'grep -n "pattern" src/index.ts',
      "jq '.name' package.json",
      'find src -name "*.ts"',
      "npm run test",
      "pnpm run test",
      "pnpm run build",
      'pytest -k "foo"',
      "CI=1 pnpm test",
      "NODE_ENV=test npx vitest run",
    ]) {
      expect(
        classifyShellCommand(command, { mode: "Ask" }).decision,
        command,
      ).toBe("Allow");
    }
    for (const command of [
      "find . -delete",
      "find . -exec rm {} ;",
      "LD_PRELOAD=/tmp/x.so pnpm test",
    ]) {
      expect(
        classifyShellCommand(command, { mode: "Ask" }).decision,
        command,
      ).toBe("RequireApproval");
    }
  });

  it("exempts Independent Verifier from manual approval on piped/local test shell commands but not outbound writes", async () => {
    const root = makeTempDir("arbor-s10-verifier-");
    const def = requireToolDef("shell");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000002",
    );
    const layer = makeShellRuntimeLayer({
      root,
      projectId,
      exitCode: 0,
      stdout: "2 passed",
    });
    const baseContext = makeShellContext({
      projectId,
      suffix: "2",
      verifier: true,
    });

    const runCmd = (id: string, command: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const runtime = yield* ToolRuntimePort;
          return yield* runtime.invoke(
            {
              invocationId: parse(ToolInvocationId)(id),
              callRef: id,
              toolName: "shell",
              toolVersion: def.version,
              argumentsJson: JSON.stringify({
                command,
                cwd: { mount: "workspace", path: "." },
              }),
              approvalId: null,
            },
            baseContext,
          );
        }).pipe(Effect.provide(layer)),
      );

    const pipedTest = await runCmd(
      "tin_00000000-0000-7000-8000-000000000301",
      "npm run test | tail -n 20",
    );
    expect(pipedTest._tag).toBe("Success");

    const outbound = await runCmd(
      "tin_00000000-0000-7000-8000-000000000302",
      "git push origin main",
    );
    expect(outbound._tag).toBe("ApprovalRequired");
  });
});

describe("3.3: filesystem-walk default ignores & 128-bit IPv6 SSRF protection", () => {
  it("skips .git, node_modules, dist, .next, build by default in grep/glob unless explicitly targeted", async () => {
    const root = makeTempDir("arbor-walk-ignore-");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, ".git", "objects"), { recursive: true });
    mkdirSync(join(root, "dist"), { recursive: true });
    mkdirSync(join(root, ".next"), { recursive: true });
    mkdirSync(join(root, "build"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), "export const NEEDLE = 1;");
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "NEEDLE");
    writeFileSync(join(root, ".git", "objects", "ref"), "NEEDLE");
    writeFileSync(join(root, "dist", "bundle.js"), "NEEDLE");
    writeFileSync(join(root, ".next", "chunk.js"), "NEEDLE");
    writeFileSync(join(root, "build", "out.js"), "NEEDLE");
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const grepRes = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "NEEDLE",
          }),
        },
        sandbox,
      ),
    );
    const grepJson = JSON.parse(grepRes.observation.text);
    expect(grepJson.matches.map((m: { path: string }) => m.path)).toEqual([
      "src/app.ts",
    ]);

    const globRes = await Effect.runPromise(
      executeFsTool(
        globExecutor,
        {
          toolName: "glob",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            pattern: "**/*",
          }),
        },
        sandbox,
      ),
    );
    const globJson = JSON.parse(globRes.observation.text);
    expect(globJson.matches).toEqual(["src/app.ts"]);

    const explicitDist = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "dist" },
            query: "NEEDLE",
          }),
        },
        sandbox,
      ),
    );
    const explicitJson = JSON.parse(explicitDist.observation.text);
    expect(explicitJson.matches.map((m: { path: string }) => m.path)).toEqual([
      "dist/bundle.js",
    ]);
  });

  it("blocks private/loopback/6to4/mapped IPv6 addresses via 128-bit BigInt parsing", () => {
    for (const addr of [
      "::ffff:7f00:1",
      "0:0:0:0:0:0:0:1",
      "2002:7f00:1::",
      "::ffff:127.0.0.1",
      "::ffff:a00:1",
      "::ffff:a9fe:a9fe",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "64:ff9b::7f00:1",
      "2001:db8::1",
      "::7f00:1",
    ]) {
      expect(validateResolvedAddresses([addr]), addr).toBe(false);
    }
    expect(
      validateResolvedAddresses(["2606:2800:220:1:248:1893:25c8:1946"]),
    ).toBe(true);
    expect(validateResolvedAddresses(["::ffff:93.184.216.34"])).toBe(true);
    expect(validatePublicHttpUrl("http://[::ffff:7f00:1]/")).toBeUndefined();
    expect(validatePublicHttpUrl("http://[0:0:0:0:0:0:0:1]/")).toBeUndefined();
    expect(validatePublicHttpUrl("http://[2002:7f00:1::]/")).toBeUndefined();
  });
});
