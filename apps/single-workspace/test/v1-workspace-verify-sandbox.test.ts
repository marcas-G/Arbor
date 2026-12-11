import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  networkBrokerControlsV2ForMode,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import type {
  SandboxProcessPortService,
  SandboxProcessRequest,
} from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { runCommandInSandboxCopy } from "../src/transport/v1-workspace-verify-sandbox.js";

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

const tempDirs: string[] = [];

const makeTempCopyRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-verify-sandbox-"));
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

describe("runCommandInSandboxCopy — qualified proof networkMode binding", () => {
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
      copyRootPath: makeTempCopyRoot(),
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
      copyRootPath: makeTempCopyRoot(),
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
