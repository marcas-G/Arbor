import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commitWorkspaceChanges,
  createWorkspaceBranch,
  getWorkspaceGitStatus,
} from "../src/runtime/workspace-git-workflow.js";
import {
  advanceGitWorktreeBaselineAsync,
  createDetachedGitWorktree,
  removeGitWorktreeAsync,
} from "../src/sandbox/workspace-isolation-git.js";

const dirs: string[] = [];
const makeTmp = (prefix = "arbor-inv13-hostgit-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const installCanaryHook = (dir: string, hookName: string, marker: string) => {
  mkdirSync(dir, { recursive: true });
  const hookPath = join(dir, hookName);
  writeFileSync(
    hookPath,
    `#!/bin/sh\necho "${hookName}" >> "${marker}"\nexit 1\n`,
    { mode: 0o755 },
  );
  chmodSync(hookPath, 0o755);
};

describe("INV-13 daemon host-side Git commands never execute repository hooks (#432)", () => {
  it("passes -c core.hooksPath=/dev/null across workspace-git-workflow and workspace-isolation-git even with .git/hooks and core.hooksPath configured", async () => {
    const outer = makeTmp();
    const repoDir = join(outer, "repo");
    const markerFile = join(outer, "hook-executed.marker");
    mkdirSync(repoDir, { recursive: true });

    execFileSync("git", ["-C", repoDir, "init", "-q"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "config",
      "user.email",
      "host@arbor.local",
    ]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Arbor Host"]);
    writeFileSync(join(repoDir, "README.md"), "initial\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-q",
      "-m",
      "initial",
    ]);

    // Plant canary hooks in BOTH `.git/hooks/` AND custom `core.hooksPath=.husky`
    for (const hookName of [
      "pre-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
      "post-checkout",
      "post-merge",
    ]) {
      installCanaryHook(join(repoDir, ".git", "hooks"), hookName, markerFile);
      installCanaryHook(join(repoDir, ".husky"), hookName, markerFile);
    }

    // Exercise 1: Default `.git/hooks/*` with workspace-git-workflow
    const status1 = await getWorkspaceGitStatus(repoDir);
    expect(status1.isGitRepo).toBe(true);

    const branchRes = await createWorkspaceBranch(
      repoDir,
      "feat/no-hooks-test",
    );
    expect(branchRes.branch).toBe("feat/no-hooks-test");
    expect(existsSync(markerFile)).toBe(false);

    writeFileSync(join(repoDir, "README.md"), "updated-1\n");
    const commit1 = await commitWorkspaceChanges(repoDir, {
      message: "commit without default hooks",
    });
    expect(commit1.sha.length).toBeGreaterThanOrEqual(7);
    expect(existsSync(markerFile)).toBe(false);

    // Exercise 2: Custom `core.hooksPath = .husky` with BOTH workflow & isolation-git
    execFileSync("git", ["-C", repoDir, "config", "core.hooksPath", ".husky"]);

    writeFileSync(join(repoDir, "README.md"), "updated-2\n");
    const commit2 = await commitWorkspaceChanges(repoDir, {
      message: "commit without custom core.hooksPath",
    });
    expect(commit2.sha.length).toBeGreaterThanOrEqual(7);
    expect(existsSync(markerFile)).toBe(false);

    const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const worktreePath = join(outer, "child-wt");
    await createDetachedGitWorktree({
      repoRoot: repoDir,
      headSha,
      worktreePath,
      sourcePath: repoDir,
    });
    expect(existsSync(join(worktreePath, "README.md"))).toBe(true);
    expect(existsSync(markerFile)).toBe(false);

    writeFileSync(join(worktreePath, "child.txt"), "child change\n");
    const advanceRes = await advanceGitWorktreeBaselineAsync(worktreePath);
    expect(advanceRes).toBeDefined();
    expect(existsSync(markerFile)).toBe(false);

    await removeGitWorktreeAsync(worktreePath);
    expect(existsSync(markerFile)).toBe(false);
  });
});
