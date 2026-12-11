import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  networkBrokerControlsV2ForMode,
  ProjectId,
  parse,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import type {
  SandboxProcessPortService,
  SandboxProcessRequest,
} from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { PreparedVerificationCommandEnvironment } from "../src/sandbox/verification-command-environment.js";
import { makeVerificationCopyLeaseCache } from "../src/sandbox/verification-copy-cache.js";
import {
  computeIsolatedWorkspaceChangeset,
  makeProductionChildBaselineSynchronizer,
  makeProductionWorkspaceIsolationMaterializer,
} from "../src/sandbox/workspace-isolation-materializer.js";
import { runCommandInSandboxCopy } from "../src/transport/v1-workspace-verify-sandbox.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 3B: VerificationCopyLeaseCache and streaming CoW workspace isolation", () => {
  it("reuses verified copy within an open verification execution and disposes on invalidation or settlement", async () => {
    const exe1 = parse(ExecutionId)("exe_01950000-0000-7000-8000-000000000401");
    const exe2 = parse(ExecutionId)("exe_01950000-0000-7000-8000-000000000402");
    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-000000000400",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000400",
    );
    const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000400");
    const verId = parse(VerificationId)(
      "ver_01950000-0000-7000-8000-000000000400",
    );

    const cache = makeVerificationCopyLeaseCache();
    let prepareCalls = 0;
    let disposeCalls = 0;
    let sourceCurrent = true;

    const buildStub = (
      executionId: ExecutionId,
    ): PreparedVerificationCommandEnvironment => {
      prepareCalls += 1;
      const myCall = prepareCalls;
      return {
        binding: {
          verificationId: verId,
          executionId,
          projectId,
          workspaceId,
          workId,
          targetWorkRevision: parse(WorkRevision)(0),
        },
        sources: [],
        basisDigest: `basis-${myCall}`,
        authorizationRevision: 1,
        networkPolicy: { mode: "Enabled" } as never,
        providerCandidate: {} as never,
        runtimeDirectory: "/var/lib/arbor/verification-runs",
        mounts: [],
        inputManifestJson: "{}",
        inputDigest: `digest-${myCall}`,
        verificationBinding: {
          version: 1,
          kind: "IndependentVerification",
          projectId,
          workspaceId,
          executionId,
          verificationId: verId,
          workId,
          targetWorkRevision: parse(WorkRevision)(0),
          copySetId: `vcp_${myCall}`,
          authorizationRevision: 1,
          sourceBasisDigest: `basis-${myCall}`,
          inputDigest: `digest-${myCall}`,
          inputManifestRef: `blob:sha256:${"a".repeat(64)}`,
          policyRevision: 1,
          issuedAt: "2026-12-09T07:00:00.000Z",
          expiresAt: "2026-12-09T07:05:00.000Z",
        },
        revalidate: () => Effect.succeed(sourceCurrent),
        dispose: () =>
          Effect.sync(() => {
            disposeCalls += 1;
          }),
      };
    };

    const first = await Effect.runPromise(
      cache.acquire({
        executionId: exe1,
        now: "2026-12-09T07:00:10.000Z",
        prepareFresh: () => Effect.succeed(buildStub(exe1)),
      }),
    );
    expect(first.reused).toBe(false);
    expect(prepareCalls).toBe(1);

    // Second command within the same verification execution reuses the copy
    const second = await Effect.runPromise(
      cache.acquire({
        executionId: exe1,
        now: "2026-12-09T07:01:00.000Z",
        prepareFresh: () => Effect.succeed(buildStub(exe1)),
      }),
    );
    expect(second.reused).toBe(true);
    expect(second.prepared).toBe(first.prepared);
    expect(prepareCalls).toBe(1);
    expect(cache.stats()).toEqual({
      hits: 1,
      misses: 1,
      invalidations: 0,
      activeEntries: 1,
    });

    // If source mutates, revalidate() returns false -> disposes old copy and prepares fresh
    sourceCurrent = false;
    const third = await Effect.runPromise(
      cache.acquire({
        executionId: exe1,
        now: "2026-12-09T07:02:00.000Z",
        prepareFresh: () => Effect.succeed(buildStub(exe1)),
      }),
    );
    expect(third.reused).toBe(false);
    expect(prepareCalls).toBe(2);
    expect(disposeCalls).toBe(1);
    expect(cache.stats().invalidations).toBe(1);

    // Expiry also invalidates cached copy
    sourceCurrent = true;
    const fourth = await Effect.runPromise(
      cache.acquire({
        executionId: exe1,
        now: "2026-12-09T07:06:00.000Z",
        prepareFresh: () => Effect.succeed(buildStub(exe1)),
      }),
    );
    expect(fourth.reused).toBe(false);
    expect(disposeCalls).toBe(2);

    // release() and disposeAll() clean remaining entries
    await Effect.runPromise(cache.release(exe1));
    expect(disposeCalls).toBe(3);
    expect(cache.stats().activeEntries).toBe(0);

    await Effect.runPromise(
      cache.acquire({
        executionId: exe2,
        now: "2026-12-09T07:00:00.000Z",
        prepareFresh: () => Effect.succeed(buildStub(exe2)),
      }),
    );
    expect(cache.stats().activeEntries).toBe(1);
    await Effect.runPromise(cache.disposeAll());
    expect(disposeCalls).toBe(4);
    expect(cache.stats().activeEntries).toBe(0);
  });

  it("excludes .git/worktrees while preserving .git, streams changeset diffs, and syncs parent baseline", async () => {
    const parentDir = makeTempDir("arbor-w3b-parent-");
    const dataDir = makeTempDir("arbor-w3b-data-");
    const childId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000405",
    );
    const childTreePath = workspaceIsolationTreePath(dataDir, childId);

    mkdirSync(join(parentDir, ".git", "worktrees", "nested"), {
      recursive: true,
    });
    writeFileSync(join(parentDir, ".git", "HEAD"), "ref: refs/heads/master\n");
    writeFileSync(
      join(parentDir, ".git", "worktrees", "nested", "HEAD"),
      "ref: refs/heads/stale\n",
    );
    mkdirSync(join(parentDir, "src"), { recursive: true });
    writeFileSync(join(parentDir, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(parentDir, "src", "b.ts"), "export const b = 1;\n");

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const root = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: childId,
        parentRootPath: parentDir,
        expectedTreePath: childTreePath,
      }),
    );
    expect(root._tag).toBe("IsolatedSnapshotCopy");
    expect(existsSync(join(childTreePath, ".git", "HEAD"))).toBe(true);
    expect(existsSync(join(childTreePath, ".git", "worktrees"))).toBe(false);

    // Edit src/a.ts inside child and verify changeset diff matches exactly
    writeFileSync(join(childTreePath, "src", "a.ts"), "export const a = 2;\n");
    const changeset = computeIsolatedWorkspaceChangeset({ childTreePath });
    expect(changeset.changedPaths).toEqual(["src/a.ts"]);
    expect(changeset.diffText).toContain("-export const a = 1;");
    expect(changeset.diffText).toContain("+export const a = 2;");

    // Fast-forward untouched src/b.ts from Parent without overwriting child's edit to src/a.ts
    writeFileSync(join(parentDir, "src", "b.ts"), "export const b = 99;\n");
    const synchronizer = makeProductionChildBaselineSynchronizer();
    await Effect.runPromise(
      synchronizer.syncFromParent({
        workspaceId: childId,
        parentRootPath: parentDir,
        childTreePath,
      }),
    );
    expect(readFileSync(join(childTreePath, "src", "a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );
    expect(readFileSync(join(childTreePath, "src", "b.ts"), "utf8")).toBe(
      "export const b = 99;\n",
    );
  });
});

describe("runCommandInSandboxCopy — qualified proof networkMode binding", () => {
  const VALIDATED_LIMITS = {
    wallTimeMs: 60_000,
    memoryBytes: 512 * 1024 * 1024,
    stdoutBytes: 1_048_576,
    stderrBytes: 1_048_576,
    maxProcesses: 64,
  } as const;

  const WORKSPACE_ID = parse(WorkspaceId)(
    "ws_01950000-0000-7000-8000-00000000a001",
  );

  it("binds networkPolicy and networkBrokerControls to Enabled when only WorkspaceWrite × Enabled is qualified", async () => {
    const capturedRequests: SandboxProcessRequest[] = [];
    const sandboxProcessPort = {
      capabilities: () =>
        Effect.succeed([
          {
            providerId: "linux-bwrap",
            providerVersion: "0.9.0",
            capabilityRevision: "rev-enabled-only",
            status: "Supported",
            boundary: "OsEnforced",
            failureCode: null,
            qualificationEvidenceRef: "qual://ws-write-enabled",
            qualificationTuples: [
              {
                profile: "WorkspaceWrite",
                networkMode: "Enabled",
                qualificationEvidenceRef: "qual://ws-write-enabled",
                validatedLimits: VALIDATED_LIMITS,
              },
            ],
          },
        ]),
      run: (request: SandboxProcessRequest) => {
        capturedRequests.push(request);
        return Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "verify-enabled-ok\n",
          stderr: "",
          timedOut: false,
          truncated: false,
        });
      },
    } as unknown as SandboxProcessPortService;

    const result = await runCommandInSandboxCopy({
      sandboxProcessPort,
      workspaceId: WORKSPACE_ID,
      copyRootPath: makeTempDir("arbor-verify-sandbox-"),
      command: "echo verify-enabled-ok",
      timeoutMs: 15_000,
    });

    expect(result).toEqual({
      status: "Completed",
      exitCode: 0,
      timedOut: false,
      stdout: "verify-enabled-ok\n",
      stderr: "",
    });
    expect(capturedRequests).toHaveLength(1);
    const policy = capturedRequests[0]?.policy;
    expect(policy?.kind).toBe("OsEnforcedProcessPolicyV2");
    if (policy?.kind === "OsEnforcedProcessPolicyV2") {
      expect(policy.networkPolicy).toEqual({
        version: 1,
        mode: "Enabled",
        destinations: [],
      });
      expect(policy.networkBrokerControls).toEqual(
        networkBrokerControlsV2ForMode("Enabled"),
      );
      expect(policy.qualificationEvidenceRef).toBe("qual://ws-write-enabled");
    }
  });

  it("prefers WorkspaceWrite × Disabled when both Disabled and Enabled tuples are qualified", async () => {
    const capturedRequests: SandboxProcessRequest[] = [];
    const sandboxProcessPort = {
      capabilities: () =>
        Effect.succeed([
          {
            providerId: "linux-bwrap",
            providerVersion: "0.9.0",
            capabilityRevision: "rev-both",
            status: "Supported",
            boundary: "OsEnforced",
            failureCode: null,
            qualificationEvidenceRef: "qual://ws-write-disabled",
            qualificationTuples: [
              {
                profile: "WorkspaceWrite",
                networkMode: "Enabled",
                qualificationEvidenceRef: "qual://ws-write-enabled",
                validatedLimits: VALIDATED_LIMITS,
              },
              {
                profile: "WorkspaceWrite",
                networkMode: "Disabled",
                qualificationEvidenceRef: "qual://ws-write-disabled",
                validatedLimits: VALIDATED_LIMITS,
              },
            ],
          },
        ]),
      run: (request: SandboxProcessRequest) => {
        capturedRequests.push(request);
        return Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "verify-disabled-ok\n",
          stderr: "",
          timedOut: false,
          truncated: false,
        });
      },
    } as unknown as SandboxProcessPortService;

    const result = await runCommandInSandboxCopy({
      sandboxProcessPort,
      workspaceId: WORKSPACE_ID,
      copyRootPath: makeTempDir("arbor-verify-sandbox-"),
      command: "echo verify-disabled-ok",
      timeoutMs: 15_000,
    });

    expect(result).toEqual({
      status: "Completed",
      exitCode: 0,
      timedOut: false,
      stdout: "verify-disabled-ok\n",
      stderr: "",
    });
    expect(capturedRequests).toHaveLength(1);
    const policy = capturedRequests[0]?.policy;
    expect(policy?.kind).toBe("OsEnforcedProcessPolicyV2");
    if (policy?.kind === "OsEnforcedProcessPolicyV2") {
      expect(policy.networkPolicy).toEqual({
        version: 1,
        mode: "Disabled",
        destinations: [],
      });
      expect(policy.networkBrokerControls).toEqual(
        networkBrokerControlsV2ForMode("Disabled"),
      );
      expect(policy.qualificationEvidenceRef).toBe("qual://ws-write-disabled");
    }
  });
});
