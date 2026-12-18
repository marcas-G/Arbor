import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBwrapPlan } from "../../src/index.js";
import { handleFor, makeRoot, policyFor } from "./support.js";

describe("IsolatedGitWorktree gitdir and commondir bwrap binds", () => {
  it("mounts canonical gitdir and commondir at their host paths", () => {
    const outer = makeRoot();
    mkdirSync(join(outer, "main-repo", ".git", "worktrees", "wt-child"), {
      recursive: true,
    });
    mkdirSync(join(outer, "worktree", "bin"), { recursive: true });
    const commonGit = realpathSync(join(outer, "main-repo", ".git"));
    const worktreeGitDir = realpathSync(
      join(outer, "main-repo", ".git", "worktrees", "wt-child"),
    );
    const worktreeDir = realpathSync(join(outer, "worktree"));
    writeFileSync(
      join(outer, "main-repo", ".git", "HEAD"),
      "ref: refs/heads/main\n",
    );
    writeFileSync(join(worktreeDir, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(worktreeDir, ".git"), `gitdir: ${worktreeGitDir}\n`);
    writeFileSync(
      join(worktreeGitDir, "gitdir"),
      `${join(worktreeDir, ".git")}\n`,
    );
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n");

    const plan = buildBwrapPlan({
      policy: policyFor(worktreeDir),
      handle: handleFor(worktreeDir),
      executable: join(worktreeDir, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });

    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;
    const gitIdx = plan.argv.indexOf(worktreeGitDir);
    const commonIdx = plan.argv.indexOf(commonGit);
    expect(gitIdx).toBeGreaterThan(0);
    expect(plan.argv.slice(gitIdx - 1, gitIdx + 2)).toEqual([
      "--bind",
      worktreeGitDir,
      worktreeGitDir,
    ]);
    expect(commonIdx).toBeGreaterThan(0);
    expect(plan.argv.slice(commonIdx - 1, commonIdx + 2)).toEqual([
      "--ro-bind",
      commonGit,
      commonGit,
    ]);
    expect(commonIdx).toBeLessThan(gitIdx);
  });

  it("ignores forged .git gitdir/commondir targets outside a genuine git worktree", () => {
    const outer = makeRoot();
    const secretHostDir = join(outer, "host-secrets");
    mkdirSync(secretHostDir, { recursive: true });
    mkdirSync(join(outer, "worktree", "bin"), { recursive: true });
    const worktreeDir = realpathSync(join(outer, "worktree"));
    writeFileSync(join(worktreeDir, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    writeFileSync(
      join(worktreeDir, ".git"),
      `gitdir: ${realpathSync(secretHostDir)}\n`,
    );

    const plan = buildBwrapPlan({
      policy: policyFor(worktreeDir),
      handle: handleFor(worktreeDir),
      executable: join(worktreeDir, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });
    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;
    expect(plan.argv).not.toContain(realpathSync(secretHostDir));
  });

  it("fails closed if a genuine extra worktree gitdir contains a host Unix socket", () => {
    const outer = makeRoot();
    const worktreeGitDir = join(
      outer,
      "main-repo",
      ".git",
      "worktrees",
      "wt-sock",
    );
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(join(outer, "worktree", "bin"), { recursive: true });
    const worktreeDir = realpathSync(join(outer, "worktree"));
    writeFileSync(
      join(outer, "main-repo", ".git", "HEAD"),
      "ref: refs/heads/main\n",
    );
    writeFileSync(join(worktreeDir, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    writeFileSync(
      join(worktreeDir, ".git"),
      `gitdir: ${realpathSync(worktreeGitDir)}\n`,
    );
    writeFileSync(
      join(worktreeGitDir, "gitdir"),
      `${join(worktreeDir, ".git")}\n`,
    );
    execFileSync("python3", [
      "-c",
      "import os,socket,sys; p=sys.argv[1]; os.chdir(os.path.dirname(p)); s=socket.socket(socket.AF_UNIX); s.bind(os.path.basename(p))",
      join(worktreeGitDir, "daemon.sock"),
    ]);

    const plan = buildBwrapPlan({
      policy: policyFor(worktreeDir),
      handle: handleFor(worktreeDir),
      executable: join(worktreeDir, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });
    expect(plan).toEqual({
      _tag: "Unavailable",
      failureCode: "HostSocketInMount",
    });
  });
});
