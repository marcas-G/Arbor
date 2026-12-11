import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, WorkspaceId } from "@arbor/domain";
import type { PortableModelRequest, ProviderPortEvent } from "@arbor/ports";
import { Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorkspaceVerifyAgentRunner } from "../src/sandbox/workspace-verify-agent.js";

const WS_ID = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000e001");
const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-verify-agent-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Independent Workspace Verify Agent Runner (P0-2)", () => {
  it("exposes only read/list/shell/conclude_verification (no source-write tools) and passes after executing a real check", async () => {
    const copyDir = makeTempDir();
    mkdirSync(join(copyDir, "src"), { recursive: true });
    writeFileSync(join(copyDir, "src/index.ts"), "export const ok = true;\n");

    const seenToolNames: string[] = [];
    const executedCommands: string[] = [];
    let turn = 0;

    const runner = makeWorkspaceVerifyAgentRunner({
      getProvider: () => ({
        provider: {
          runTurn: ({
            request,
          }: {
            readonly request: PortableModelRequest;
          }) => {
            turn += 1;
            if (turn === 1 && request.requestVersion === 2) {
              seenToolNames.push(...request.toolDefinitions.map((t) => t.name));
              const events: ProviderPortEvent[] = [
                {
                  _tag: "Canonical",
                  event: {
                    _tag: "ToolCallProposed",
                    callRef: "call-1",
                    toolName: "read",
                    argumentsJson: JSON.stringify({ path: "src/index.ts" }),
                  },
                },
                {
                  _tag: "Canonical",
                  event: {
                    _tag: "ToolCallProposed",
                    callRef: "call-2",
                    toolName: "shell",
                    argumentsJson: JSON.stringify({ command: "pnpm test" }),
                  },
                },
              ];
              return Stream.fromIterable(events);
            }
            const events: ProviderPortEvent[] = [
              {
                _tag: "Canonical",
                event: {
                  _tag: "ToolCallProposed",
                  callRef: "call-3",
                  toolName: "conclude_verification",
                  argumentsJson: JSON.stringify({
                    verdict: "Pass",
                    summary: "Read changed file and passed pnpm test.",
                  }),
                },
              },
            ];
            return Stream.fromIterable(events);
          },
        },
        modelRef: "test-model",
      }),
      runShellCommand: async ({ command }) => {
        executedCommands.push(command);
        return {
          status: "Completed",
          exitCode: 0,
          timedOut: false,
          stdout: "1 passed",
          stderr: "",
        };
      },
    });

    const result = await runner({
      workspaceId: WS_ID,
      workspaceName: "backend-child",
      purpose: "Verify backend changes",
      copyRootPath: copyDir,
      sourceRoots: [copyDir],
      changedPaths: ["src/index.ts"],
      timeoutMs: 30_000,
    });

    expect(seenToolNames.sort()).toEqual([
      "conclude_verification",
      "list",
      "read",
      "shell",
    ]);
    expect(seenToolNames).not.toContain("write");
    expect(seenToolNames).not.toContain("edit");
    expect(executedCommands).toEqual(["pnpm test"]);
    expect(result).toMatchObject({
      status: "Pass",
      summaryCode: "Passed",
      exitCode: 0,
    });
  });

  it("refuses Pass verdict when zero shell checks actually ran and rejects unauthorized write tools", async () => {
    const copyDir = makeTempDir();
    writeFileSync(join(copyDir, "README.md"), "# test\n");
    const toolOutputs: string[] = [];
    let turn = 0;

    const runner = makeWorkspaceVerifyAgentRunner({
      getProvider: () => ({
        provider: {
          runTurn: ({
            request,
          }: {
            readonly request: PortableModelRequest;
          }) => {
            turn += 1;
            if (request.requestVersion === 2) {
              for (const item of request.inputItems) {
                if (item._tag === "ToolResult") {
                  toolOutputs.push(item.outputText);
                }
              }
            }
            if (turn === 1) {
              return Stream.fromIterable<ProviderPortEvent>([
                {
                  _tag: "Canonical",
                  event: {
                    _tag: "ToolCallProposed",
                    callRef: "call-write",
                    toolName: "write",
                    argumentsJson: JSON.stringify({
                      path: "README.md",
                      content: "tampered",
                    }),
                  },
                },
              ]);
            }
            return Stream.fromIterable<ProviderPortEvent>([
              {
                _tag: "Canonical",
                event: {
                  _tag: "ToolCallProposed",
                  callRef: "call-conclude",
                  toolName: "conclude_verification",
                  argumentsJson: JSON.stringify({
                    verdict: "Pass",
                    summary: "Looks good without running tests.",
                  }),
                },
              },
            ]);
          },
        },
        modelRef: "test-model",
      }),
    });

    const result = await runner({
      workspaceId: WS_ID,
      workspaceName: "backend-child",
      purpose: "Verify backend changes",
      copyRootPath: copyDir,
      sourceRoots: [copyDir],
      changedPaths: ["README.md"],
      timeoutMs: 30_000,
    });

    expect(toolOutputs.some((out) => out.includes("not permitted"))).toBe(true);
    expect(result).toMatchObject({
      status: "Unknown",
      summaryCode: "NoCheckConfigured",
    });
  });
});
