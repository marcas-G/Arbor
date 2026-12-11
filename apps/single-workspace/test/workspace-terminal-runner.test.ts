import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxProcessRequest } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorkspaceTerminalRunnerFactory } from "../src/runtime/workspace-terminal-runner.js";

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbor-term-runner-")));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Workspace Terminal Runner Overlays & Dynamic Policy Expiry (P0-2)", () => {
  it("mounts ancestor read-only dependency overlays and derives expiresAt from timeoutMs", async () => {
    const tempDir = makeTempDir();
    const rootDir = join(tempDir, "root-repo");
    const childDir = join(tempDir, "child-worktree");
    mkdirSync(join(rootDir, "node_modules", "vitest"), { recursive: true });
    mkdirSync(childDir, { recursive: true });

    const rootBoundary = JSON.stringify({
      addresses: [{ _tag: "FileTree", path: rootDir }],
      isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: rootDir },
    });
    const childBoundary = JSON.stringify({
      addresses: [{ _tag: "FileTree", path: childDir }],
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: childDir,
        branchName: "arbor/child",
        baseCommitSha: "abc123",
      },
    });

    const capturedRequests: SandboxProcessRequest[] = [];

    const sql = {
      unsafe: (query: string) => {
        if (query.includes("FROM workspaces w")) {
          return Effect.succeed([
            {
              project_id: "prj_01950000-0000-7000-8000-00000000d001",
              lifecycle: "Active",
              parent_workspace_id: "ws_01950000-0000-7000-8000-00000000d001",
              resource_boundary: childBoundary,
              root_resource_boundary: rootBoundary,
            },
          ]);
        }
        if (
          query.includes(
            "SELECT workspace_id, parent_workspace_id, resource_boundary FROM workspaces",
          )
        ) {
          return Effect.succeed([
            {
              workspace_id: "ws_01950000-0000-7000-8000-00000000d001",
              parent_workspace_id: null,
              resource_boundary: rootBoundary,
            },
            {
              workspace_id: "ws_01950000-0000-7000-8000-00000000d002",
              parent_workspace_id: "ws_01950000-0000-7000-8000-00000000d001",
              resource_boundary: childBoundary,
            },
          ]);
        }
        if (query.includes("FROM workspace_sandbox_authorizations")) {
          return Effect.succeed([
            {
              workspace_id: "ws_01950000-0000-7000-8000-00000000d002",
              state: "Granted",
              record_json: JSON.stringify({
                profile: "WorkspaceWrite",
                networkPolicy: { mode: "Enabled", destinations: [] },
              }),
            },
          ]);
        }
        return Effect.succeed([]);
      },
    } as never;

    const sandboxProcessPort = {
      capabilities: () =>
        Effect.succeed([
          {
            providerId: "linux-bwrap",
            providerVersion: "0.9.0",
            capabilityRevision: "rev-1",
            status: "Supported",
            boundary: "OsEnforced",
            failureCode: null,
            qualificationEvidenceRef: "qual://test",
            qualificationTuples: [
              {
                profile: "WorkspaceWrite",
                networkMode: "Enabled",
                qualificationEvidenceRef: "qual://test",
                validatedLimits: {
                  wallTimeMs: 600_000,
                  memoryBytes: 512 * 1024 * 1024,
                  stdoutBytes: 1_048_576,
                  stderrBytes: 1_048_576,
                  maxProcesses: 64,
                },
              },
            ],
          },
        ]),
      run: (request: SandboxProcessRequest) => {
        capturedRequests.push(request);
        return Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          truncatedStdout: false,
          truncatedStderr: false,
          durationMs: 5,
        });
      },
    } as never;

    const factory = makeWorkspaceTerminalRunnerFactory({
      sql,
      sandboxProcessPort,
      environmentService: {
        recheckEnvironment: async () => ({
          processExecutionMode: "NativeOsSupportedOnly",
          sandboxStatus: "Available",
        }),
      } as never,
    });

    const runner = factory("ws_01950000-0000-7000-8000-00000000d002");
    const startedAt = Date.now();
    const outcome = await Effect.runPromise(
      runner({
        executable: "/bin/sh",
        args: ["-c", "node -v"],
        cwd: { mount: "workspace", path: "." },
        requestedTimeoutMs: 180_000,
        ambientEnvironment: {},
      }),
    );

    expect(outcome._tag).toBe("Completed");
    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0];
    expect(req).toBeDefined();
    if (req === undefined) return;
    expect(req.policy.readOnlyDependencyOverlays).toEqual([
      {
        mountRef: "workspace",
        relativePath: "node_modules",
        hostPath: join(rootDir, "node_modules"),
      },
    ]);
    expect(req.policy.expiresAt).toBeDefined();
    const expiresAtMs = Date.parse(req.policy.expiresAt ?? "");
    expect(expiresAtMs - startedAt).toBeGreaterThanOrEqual(205_000);
  });
});
