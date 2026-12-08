import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, WorkspaceId, workspaceIsolationTreePath } from "@arbor/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { isAuthorizedGitRemoteOperation } from "../src/composition/provider-and-repos.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../src/runtime/step-checkpoints.js";
import { makeProductionWorkspaceIsolationMaterializer } from "../src/sandbox/workspace-isolation-materializer.js";
import { migrateExternalAgentConfigs } from "../src/settings/project-memory.js";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("M3A R1.3/R1.5e sandbox git gating & symlink traversal hardening", () => {
  it("R1.3: gates git credential attachment strictly to authorized direct git remote operations", () => {
    expect(isAuthorizedGitRemoteOperation(undefined)).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/bin/bash",
        args: ["-lc", "git fetch"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/curl",
        args: ["https://github.com"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["status"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["-c", "credential.helper=cat", "fetch"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["--exec-path=/tmp/evil", "pull"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["fetch", "--upload-pack=/tmp/evil", "origin"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["push", "--receive-pack=/tmp/evil", "origin"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "clone",
        args: ["fetch", "origin"],
      }),
    ).toBe(false);
    // Reject relative/workspace git executables (must be system git only).
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/workspace/malicious/git",
        args: ["fetch", "origin"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "./git",
        args: ["fetch", "origin"],
      }),
    ).toBe(false);
    // Reject --config / -u / --exec overrides.
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["--config=credential.helper=cat", "fetch", "origin"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["--config", "credential.helper=cat", "fetch", "origin"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["--exec=/tmp/evil", "fetch", "origin"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["push", "-u", "origin", "HEAD"],
      }),
    ).toBe(false);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["push", "-uorigin", "HEAD"],
      }),
    ).toBe(false);

    // Authorized direct git remote operations
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["fetch", "origin", "main"],
      }),
    ).toBe(true);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/usr/bin/git",
        args: ["-C", "/workspace/repo", "pull", "--ff-only"],
      }),
    ).toBe(true);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "git",
        args: ["push", "--set-upstream", "origin", "HEAD"],
      }),
    ).toBe(true);
    expect(
      isAuthorizedGitRemoteOperation({
        executionId: "exe_1",
        executable: "/bin/git",
        args: ["ls-remote", "https://github.com/org/repo.git"],
      }),
    ).toBe(true);
  });

  it("R1.5e: step-checkpoints rejects symlink traversal on create and restore", () => {
    const outsideDir = makeTemp("arbor-chk-out-");
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "top-secret");

    const wsRoot = makeTemp("arbor-chk-ws-");
    writeFileSync(join(wsRoot, "safe.txt"), "v1");
    symlinkSync(outsideFile, join(wsRoot, "escape-link.txt"));
    symlinkSync(outsideDir, join(wsRoot, "escape-dir"));

    const mgr = makeWorkspaceCheckpointAndBridgeManager();
    const dto = mgr.createCheckpoint({
      workspaceId: "ws_1",
      workspaceRoot: wsRoot,
      label: "snap",
      filePaths: [
        "safe.txt",
        "escape-link.txt",
        "escape-dir/secret.txt",
        "../outside.txt",
        "escape-dir/new.txt",
      ],
    });
    expect(dto.files).toEqual(["safe.txt"]);

    // Replace safe.txt with a symlink pointing outside before restore; restore must not clobber outsideFile.
    rmSync(join(wsRoot, "safe.txt"));
    symlinkSync(outsideFile, join(wsRoot, "safe.txt"));
    const restored = mgr.restoreCheckpoint({
      workspaceId: "ws_1",
      workspaceRoot: wsRoot,
      checkpointId: dto.checkpointId,
    });
    expect(restored.restoredFiles).toEqual([]);
    expect(readFileSync(outsideFile, "utf8")).toBe("top-secret");
  });

  it("R1.5e: project-memory migrateExternalAgentConfigs ignores escaping symlinks", () => {
    const outsideDir = makeTemp("arbor-mem-out-");
    const outsideSecret = join(outsideDir, "host-secret.md");
    writeFileSync(outsideSecret, "DO NOT COPY");

    const wsRoot = makeTemp("arbor-mem-ws-");
    mkdirSync(join(wsRoot, ".cursor", "rules"), { recursive: true });
    symlinkSync(outsideSecret, join(wsRoot, ".cursor", "rules", "leak.md"));
    symlinkSync(outsideSecret, join(wsRoot, "CLAUDE.md"));
    mkdirSync(join(wsRoot, ".codex"), { recursive: true });
    symlinkSync(outsideSecret, join(wsRoot, ".codex", "instructions.md"));

    const result = migrateExternalAgentConfigs(wsRoot);
    expect(result.rulesImported).toBe(0);
    expect(result.memoriesImported).toBe(0);
    expect(existsSync(join(wsRoot, ".arbor", "rules", "cursor-leak.md"))).toBe(
      false,
    );
    expect(
      existsSync(join(wsRoot, ".arbor", "rules", "codex-instructions.md")),
    ).toBe(false);
  });

  it("R1.5e: workspace-isolation-materializer skips symlinks escaping source root", async () => {
    const outsideDir = makeTemp("arbor-iso-out-");
    const outsideFile = join(outsideDir, "host.txt");
    writeFileSync(outsideFile, "outside");

    const parentDir = makeTemp("arbor-iso-parent-");
    const dataDir = makeTemp("arbor-iso-data-");
    const wsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000777");
    const expectedTreePath = workspaceIsolationTreePath(dataDir, wsId);

    writeFileSync(join(parentDir, "inside.txt"), "inside");
    symlinkSync(
      join(parentDir, "inside.txt"),
      join(parentDir, "internal-link.txt"),
    );
    symlinkSync(outsideFile, join(parentDir, "escaping-link.txt"));

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: wsId,
        parentRootPath: parentDir,
        expectedTreePath,
      }),
    );

    expect(existsSync(join(expectedTreePath, "inside.txt"))).toBe(true);
    expect(
      lstatSync(join(expectedTreePath, "internal-link.txt")).isSymbolicLink(),
    ).toBe(true);
    expect(existsSync(join(expectedTreePath, "escaping-link.txt"))).toBe(false);
  });
});
