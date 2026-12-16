import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactId,
  ProjectId,
  parse,
  ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import type {
  ArtifactService,
  CanonicalToolObservation,
  SandboxProcessRunner,
  ToolIntent,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  createShellExecutor,
  makeFetchExecutor,
  readExecutor,
} from "../src/index.js";
import { settleToolOutcome } from "../src/runtime/settlement.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-wave5a-tools-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 5A — read single payload, read-only shell timeout, ExpectedFailure artifactId & fetch markdown", () => {
  it("devotes 100% of bounded observation budget to numberedText without duplicating text", async () => {
    const root = makeTempDir();
    const lines = Array.from(
      { length: 400 },
      (_, i) => `L${i + 1}:${"z".repeat(45)}`,
    );
    writeFileSync(join(root, "medium.txt"), lines.join("\n"), "utf8");
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const res = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "medium.txt" },
          }),
        },
        sandbox,
      ),
    );
    expect(res.settlement._tag).toBe("Success");
    const json = JSON.parse(res.observation.text) as Record<string, unknown>;
    expect(json.text).toBeUndefined();
    expect(String(json.numberedText).length).toBeGreaterThan(15_000);
    expect(String(json.numberedText)).toContain("1: L1:");
    expect(String(json.numberedText)).toContain("400: L400:");
  });

  it("settles pure ReadOnly shell timeouts as ExpectedFailure(timedOut) while preserving OutcomeUnknown on mutating/test commands", async () => {
    const exec = createShellExecutor();
    const timeoutRunner: SandboxProcessRunner = () =>
      Effect.succeed({
        _tag: "Completed" as const,
        exitCode: 124,
        stdout: "partial out",
        stderr: "",
        timedOut: true,
        truncated: false,
      });
    const runWithCmd = (command: string) =>
      Effect.runPromise(
        exec.execute({
          intent: {
            invocationId: parse(ToolInvocationId)(
              "tin_018f2b3c-4d5e-7abc-8def-01234567895a",
            ),
            executionId: "exe_wave5a" as never,
            callRef: "call_shell_1",
            toolName: "shell",
            toolVersion: "2",
            sideEffectSemantics: "ProcessExecution",
            argumentsJson: JSON.stringify({
              command,
              cwd: { mount: "workspace", path: "." },
            }),
          } as unknown as ToolIntent,
          definition: {} as never,
          context: {
            projectId: parse(ProjectId)(
              "prj_018f2b3c-4d5e-7abc-8def-01234567895a",
            ),
            workspaceId: parse(WorkspaceId)(
              "ws_018f2b3c-4d5e-7abc-8def-01234567895a",
            ),
            executionId: "exe_wave5a" as never,
          } as never,
          sandbox: { rootPath: "/tmp", mounts: [] } as never,
          regions: [],
          runProcess: timeoutRunner,
        }),
      );

    const ro = await runWithCmd("git status");
    expect(ro.settlement).toEqual({ _tag: "ExpectedFailure" });
    expect(JSON.parse(ro.observation.text)).toMatchObject({
      timedOut: true,
      stdout: "partial out",
    });

    const roPipe = await runWithCmd(
      'grep -rn "go.opentelemetry.io/contrib/propagators" / 2>/dev/null | head -20',
    );
    expect(roPipe.settlement).toEqual({ _tag: "ExpectedFailure" });
    expect(JSON.parse(roPipe.observation.text)).toMatchObject({
      timedOut: true,
      stdout: "partial out",
    });

    const roGrepHang = await runWithCmd(
      'grep -n "legacy_object_live" - B5 -A15 src/database/postgres.js | head -80',
    );
    expect(roGrepHang.settlement).toEqual({ _tag: "ExpectedFailure" });

    const mutPipe = await runWithCmd("grep foo src/ | tee out.txt");
    expect(mutPipe.settlement).toEqual({
      _tag: "OutcomeUnknown",
      reconciliationRefs: ["tin_018f2b3c-4d5e-7abc-8def-01234567895a"],
    });

    const mut = await runWithCmd("git push origin main");
    expect(mut.settlement).toEqual({
      _tag: "OutcomeUnknown",
      reconciliationRefs: ["tin_018f2b3c-4d5e-7abc-8def-01234567895a"],
    });
  });

  it("surfaces artifactRef and fullOutputArtifactId on truncated ExpectedFailure runs", async () => {
    const artifactId = parse(ArtifactId)(
      "art_018f2b3c-4d5e-7abc-8def-01234567895a",
    );
    const intent = {
      invocationId: parse(ToolInvocationId)(
        "tin_018f2b3c-4d5e-7abc-8def-01234567895b",
      ),
      executionId: "exe_wave5a" as never,
      callRef: "call_fail_1",
      toolName: "shell",
      toolVersion: "2",
      sideEffectSemantics: "ProcessExecution",
      argumentsJson:
        '{"command":"pnpm test","cwd":{"mount":"workspace","path":"."}}',
    } as unknown as ToolIntent;

    let capturedCandidate: CanonicalToolObservation | undefined;
    const context = {
      projectId: parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-01234567895a"),
      workspaceId: parse(WorkspaceId)(
        "ws_018f2b3c-4d5e-7abc-8def-01234567895a",
      ),
      executionId: "exe_wave5a" as never,
      executionFence: {
        executionId: "exe_wave5a" as never,
        workerId: "w",
        workerIncarnationId: "i",
        fencingGeneration: 0 as never,
      },
    } as never;
    const tx = {
      transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
    } as never;
    const settled = await Effect.runPromise(
      settleToolOutcome(
        intent,
        context,
        createShellExecutor(),
        {
          settlement: { _tag: "ExpectedFailure" },
          observation: {
            text: JSON.stringify({ exitCode: 1, stdout: "short", stderr: "" }),
            truncated: true,
          },
          resultRef: null,
        },
        undefined,
        undefined,
        "2026-12-09T00:00:00.000Z",
        {},
        tx,
        { now: () => Effect.succeed("2026-12-09T00:00:00.000Z") } as never,
        {} as never,
        Option.none(),
        Option.some({
          settleOrReadWinner: (input: {
            readonly observation: CanonicalToolObservation;
          }) => {
            capturedCandidate = input.observation;
            return Effect.succeed({
              _tag: "Applied" as const,
              evidence: { observation: input.observation },
            } as never);
          },
          appendAudit: () => Effect.void,
        } as never),
        Option.some({
          store: () => Effect.succeed({ artifactId } as never),
        } as unknown as ArtifactService["Service"]),
        (() =>
          Effect.succeed(
            Option.some({
              ...intent,
              workspaceId: "ws_wave5a",
              resolvedRegions: [],
              approvalId: null,
              intentAt: "t",
            }),
          )) as never,
        (() => Effect.void) as never,
        (() => "ReplayLimitReached" as never) as never,
      ),
    );

    expect(settled._tag).toBe("ExpectedFailure");
    if (settled._tag !== "ExpectedFailure") return;
    expect(settled.artifactRef).toBe(String(artifactId));
    expect(JSON.parse(settled.observation.text)).toMatchObject({
      exitCode: 1,
      fullOutputArtifactId: String(artifactId),
    });
    expect(capturedCandidate).toMatchObject({
      _tag: "ExpectedFailure",
      artifactRef: String(artifactId),
    });
  });

  it("converts HTML headings, code blocks, links, lists, and blockquotes cleanly when fetch format=markdown", async () => {
    const fetchExec = makeFetchExecutor({
      download: async ({ url }) => ({
        finalUrl: url,
        contentType: "text/html; charset=utf-8",
        bytes: new TextEncoder().encode(
          '<h1>Guide Title</h1><p>See <a href="https://example.com/docs">Docs</a> and <code>inlineFn()</code>.</p><blockquote>Note this</blockquote><pre><code>const x = 1;</code></pre><ul><li>First item</li></ul>',
        ),
      }),
    });
    const res = await Effect.runPromise(
      executeFsTool(
        fetchExec,
        {
          toolName: "fetch",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            url: "https://example.com/guide",
            format: "markdown",
          }),
        },
        fsToolSandbox(makeTempDir(), "ReadOnly"),
      ),
    );
    expect(res.settlement._tag).toBe("Success");
    const body = String(JSON.parse(res.observation.text).content);
    expect(body).toContain("# Guide Title");
    expect(body).toContain("[Docs](https://example.com/docs)");
    expect(body).toContain("`inlineFn()`");
    expect(body).toContain("> Note this");
    expect(body).toContain("```\nconst x = 1;\n```");
    expect(body).toContain("- First item");
  });
});
