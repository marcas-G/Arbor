import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Actor,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import type { SandboxHandle, ToolExecutionContext } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODE_INTELLIGENCE_DEFINITION,
  codeIntelligenceExecutor,
  collectLightweightDiagnostics,
  extractSymbolsFromSource,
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
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const projectId = parse(ProjectId)("prj_018f6b19-0000-7000-8000-00000000007b");
const workspaceId = parse(WorkspaceId)(
  "ws_018f6b19-0000-7000-8000-00000000007b",
);
const executionId = parse(ExecutionId)(
  "exe_018f6b19-0000-7000-8000-00000000007b",
);
const sessionId = parse(SessionId)("ses_018f6b19-0000-7000-8000-00000000007b");
const principal = parse(Principal)("worker:wave7b");
const actor = parse(Actor)("worker:wave7b");

const invokeCodeIntel = async (
  rootDir: string,
  callRef: string,
  args: Record<string, unknown>,
) => {
  const invocationId = parse(ToolInvocationId)(
    `tin_018f6b19-0000-7000-8000-${callRef.padStart(12, "0")}`,
  );
  const context: ToolExecutionContext = {
    executionId,
    workspaceId,
    sessionId,
    projectId,
    actor,
    authenticatedPrincipal: principal,
    authority: {
      principal,
      workspaceId,
      executionId,
      toolName: CODE_INTELLIGENCE_DEFINITION.name,
      toolVersion: CODE_INTELLIGENCE_DEFINITION.version,
      sourceRevision: "rev-w7b",
      resourceSpaceIds: ["filesystem"],
      allowedCapabilities: [...CODE_INTELLIGENCE_DEFINITION.capabilityMetadata],
      controlBasisDigest: "basis-w7b",
      expiresAt: "2999-01-01T00:00:00.000Z",
      delegationDepth: 0,
    },
    controlBasisDigest: "basis-w7b",
    executionFence: {
      executionId,
      workerId: "worker:wave7b",
      workerIncarnationId: "inc:wave7b",
      fencingGeneration: 0 as never,
    },
    requestedAt: "2026-12-09T00:00:00.000Z",
  };
  const sandbox: SandboxHandle = {
    handleId: "sbx_w7b",
    rootPath: rootDir,
    mounts: [{ ref: "workspace", rootPath: rootDir }],
    writableRegions: [],
  } as unknown as SandboxHandle;

  return await Effect.runPromise(
    codeIntelligenceExecutor.execute({
      intent: {
        callRef,
        toolName: CODE_INTELLIGENCE_DEFINITION.name,
        toolVersion: CODE_INTELLIGENCE_DEFINITION.version,
        argumentsJson: JSON.stringify(args),
        invocationId,
        approvalId: null,
      },
      definition: CODE_INTELLIGENCE_DEFINITION,
      context,
      sandbox,
      regions: [],
    }),
  );
};

describe("Wave 7B: structural AST code_intelligence, diagnostics & cross-file definition/references", () => {
  it("extracts TS classes, methods with containerName, endLine, Python/Go/Rust methods while ignoring comments/strings", () => {
    const tsSource = [
      "// export function fakeInComment() {}",
      'const ignored = "export class FakeInString {}";',
      "export class PaymentEngine {",
      "  async settle(orderId: string): Promise<void> {",
      "    if (orderId) {",
      "      return;",
      "    }",
      "  }",
      "}",
      "export const runBatch = (n: number) => {",
      "  return n + 1;",
      "};",
    ].join("\n");

    const tsSymbols = extractSymbolsFromSource("src/pay.ts", tsSource);
    expect(
      tsSymbols.map((s) => ({
        name: s.name,
        kind: s.kind,
        container: s.containerName,
        line: s.line,
        endLine: s.endLine,
      })),
    ).toEqual([
      {
        name: "PaymentEngine",
        kind: "class",
        container: undefined,
        line: 3,
        endLine: 9,
      },
      {
        name: "settle",
        kind: "method",
        container: "PaymentEngine",
        line: 4,
        endLine: 8,
      },
      {
        name: "runBatch",
        kind: "const",
        container: undefined,
        line: 10,
        endLine: 12,
      },
    ]);

    const pySymbols = extractSymbolsFromSource(
      "worker.py",
      [
        "class Worker:",
        "    def run_task(self):",
        "        pass",
        "def top_helper():",
        "    return 1",
      ].join("\n"),
    );
    expect(
      pySymbols.map((s) => `${s.kind}:${s.containerName ?? ""}:${s.name}`),
    ).toEqual([
      "class::Worker",
      "method:Worker:run_task",
      "function::top_helper",
    ]);

    const goSymbols = extractSymbolsFromSource(
      "server.go",
      [
        "type Server struct {",
        "  port int",
        "}",
        "func (s *Server) Start() error {",
        "  return nil",
        "}",
      ].join("\n"),
    );
    expect(
      goSymbols.map((s) => `${s.kind}:${s.containerName ?? ""}:${s.name}`),
    ).toEqual(["class::Server", "method:Server:Start"]);

    const rsSymbols = extractSymbolsFromSource(
      "lib.rs",
      [
        "pub struct Cache {",
        "  size: usize,",
        "}",
        "impl Cache {",
        "  pub fn get(&self) -> usize {",
        "    self.size",
        "  }",
        "}",
      ].join("\n"),
    );
    expect(
      rsSymbols.map((s) => `${s.kind}:${s.containerName ?? ""}:${s.name}`),
    ).toEqual(["class::Cache", "method:Cache:get"]);
  });

  it("reports structural delimiter balance diagnostics alongside conflict markers and @ts-ignore", () => {
    const brokenTs = [
      "// { ignored brace in comment",
      'const s = "}";',
      "export function broken() {",
      "  return 1;",
    ].join("\n");
    const diags = collectLightweightDiagnostics("src/broken.ts", brokenTs);
    expect(
      diags.some(
        (d) =>
          d.severity === "error" &&
          d.source === "arbor-ast" &&
          d.message.includes("Unclosed delimiter '{'"),
      ),
    ).toBe(true);
  });

  it("resolves cross-file definitions and references while skipping comment and string occurrences", async () => {
    const rootDir = makeTempDir("arbor-w7b-ast-");
    mkdirSync(join(rootDir, "src"), { recursive: true });
    writeFileSync(
      join(rootDir, "src", "math.ts"),
      [
        "export function computeDigest(seed: string): string {",
        "  return seed;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(rootDir, "src", "caller.ts"),
      [
        'import { computeDigest } from "./math.js";',
        "// computeDigest in comment should be skipped",
        'const label = "computeDigest inside string should be skipped";',
        "export function runCaller(): string {",
        '  return computeDigest("abc");',
        "}",
      ].join("\n"),
    );

    const defRes = await invokeCodeIntel(rootDir, "000000000101", {
      action: "definition",
      symbol: "computeDigest",
    });
    expect(defRes.settlement._tag).toBe("Success");
    if (defRes.settlement._tag === "Success") {
      const payload = JSON.parse(defRes.observation.text) as {
        definitions: Array<{ path: string; line: number; endLine?: number }>;
      };
      expect(payload.definitions).toHaveLength(1);
      expect(payload.definitions[0]).toMatchObject({
        path: "src/math.ts",
        line: 1,
        endLine: 3,
      });
    }

    const refRes = await invokeCodeIntel(rootDir, "000000000102", {
      action: "references",
      symbol: "computeDigest",
    });
    expect(refRes.settlement._tag).toBe("Success");
    if (refRes.settlement._tag === "Success") {
      const payload = JSON.parse(refRes.observation.text) as {
        definitions: Array<{ path: string }>;
        references: Array<{
          path: string;
          line: number;
          isDefinition: boolean;
        }>;
      };
      expect(payload.definitions).toHaveLength(1);
      expect(payload.references).toEqual([
        expect.objectContaining({
          path: "src/caller.ts",
          line: 1,
          isDefinition: false,
        }),
        expect.objectContaining({
          path: "src/caller.ts",
          line: 5,
          isDefinition: false,
        }),
        expect.objectContaining({
          path: "src/math.ts",
          line: 1,
          isDefinition: true,
        }),
      ]);
    }

    const missingSymbol = await invokeCodeIntel(rootDir, "000000000103", {
      action: "references",
    });
    expect(missingSymbol.settlement._tag).toBe("ExpectedFailure");
  });
});
