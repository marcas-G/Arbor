import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBwrapPlan, LINUX_SANDBOX_EXECUTABLES } from "../src/index.js";
import { acquireProtectedPlaceholderCleanupLease } from "../src/protected-path-mounts.js";
import {
  handleFor,
  makeRoot,
  policyFor,
} from "./native-posix-policy/support.js";

const hasArgSequence = (
  argv: ReadonlyArray<string>,
  seq: ReadonlyArray<string>,
): boolean =>
  argv.some((_, idx) => seq.every((item, off) => argv[idx + off] === item));

const hasLiveBwrap = (): boolean => {
  if (process.platform !== "linux") return false;
  if (!existsSync(LINUX_SANDBOX_EXECUTABLES.bwrap)) return false;
  try {
    execFileSync(
      LINUX_SANDBOX_EXECUTABLES.bwrap,
      ["--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"],
      { stdio: "ignore", timeout: 5000 },
    );
    return true;
  } catch {
    return false;
  }
};

describe("INV-13 bwrap protected-path read-only overlays (#432)", () => {
  it("overlays .arbor/, .git/hooks, .git/config*, .git/info, .git/worktrees/*/config.worktree, .git/modules/**, and core.hooksPath", () => {
    const root = makeRoot();
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    mkdirSync(join(root, ".git", "worktrees", "wt1"), { recursive: true });
    mkdirSync(join(root, ".git", "modules", "sub", "hooks"), {
      recursive: true,
    });
    mkdirSync(join(root, ".git", "modules", "sub", "info"), {
      recursive: true,
    });
    mkdirSync(join(root, ".husky"), { recursive: true });
    writeFileSync(
      join(root, ".git", "config"),
      "[core]\n\tbare = false\n\thooksPath = .husky\n",
    );
    writeFileSync(join(root, ".git", "config.local"), "[user]\n\tname = x\n");
    writeFileSync(
      join(root, ".git", "modules", "sub", "config"),
      "[core]\n\tbare = false\n",
    );
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");

    const plan = buildBwrapPlan({
      policy: policyFor(root),
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });

    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;

    const realRoot = realpathSync(root);
    // Absent `.arbor/` gets a read-only empty tmpfs placeholder + cleanup record
    expect(
      hasArgSequence(plan.argv, [
        "--tmpfs",
        "/arbor/mounts/workspace/.arbor",
        "--remount-ro",
        "/arbor/mounts/workspace/.arbor",
      ]),
    ).toBe(true);
    expect(
      plan.placeholderCleanupPaths?.some(
        (entry) =>
          entry.hostPath === join(realRoot, ".arbor") && entry.kind === "dir",
      ),
    ).toBe(true);

    // Existing `.git/hooks`, `.git/info`, `.git/config`, `.git/config.local`, `.husky` get `--ro-bind`
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "hooks"),
        "/arbor/mounts/workspace/.git/hooks",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "info"),
        "/arbor/mounts/workspace/.git/info",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "config"),
        "/arbor/mounts/workspace/.git/config",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "config.local"),
        "/arbor/mounts/workspace/.git/config.local",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".husky"),
        "/arbor/mounts/workspace/.husky",
      ]),
    ).toBe(true);

    // Absent `.git/config.worktree` and `.git/worktrees/wt1/config.worktree` get RO empty regular file placeholder
    expect(
      plan.argv.includes("/arbor/mounts/workspace/.git/config.worktree"),
    ).toBe(true);
    expect(
      plan.argv.includes(
        "/arbor/mounts/workspace/.git/worktrees/wt1/config.worktree",
      ),
    ).toBe(true);

    // Submodule `.git/modules/sub/{hooks,config,info}` get `--ro-bind`
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "modules", "sub", "hooks"),
        "/arbor/mounts/workspace/.git/modules/sub/hooks",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "modules", "sub", "config"),
        "/arbor/mounts/workspace/.git/modules/sub/config",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realRoot, ".git", "modules", "sub", "info"),
        "/arbor/mounts/workspace/.git/modules/sub/info",
      ]),
    ).toBe(true);
  });

  it("protects child git worktree .git pointer, worktree admin config.worktree, .arbor/, and commondir core.hooksPath", () => {
    const outer = makeRoot();
    const mainGit = join(outer, "main", ".git");
    const wtGit = join(mainGit, "worktrees", "wt-child");
    const wtRoot = join(outer, "wt");
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(join(wtRoot, "bin"), { recursive: true });
    mkdirSync(join(wtRoot, ".arbor"), { recursive: true });
    writeFileSync(join(mainGit, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(mainGit, "config"), "[core]\n\thooksPath = .githooks\n");
    writeFileSync(join(wtRoot, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(wtRoot, ".git"), `gitdir: ${realpathSync(wtGit)}\n`);
    writeFileSync(
      join(wtGit, "gitdir"),
      `${realpathSync(join(wtRoot, ".git"))}\n`,
    );
    writeFileSync(join(wtGit, "commondir"), "../..\n");

    const plan = buildBwrapPlan({
      policy: policyFor(wtRoot),
      handle: handleFor(wtRoot),
      executable: join(wtRoot, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });

    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;
    const realWtRoot = realpathSync(wtRoot);
    const realWtGit = realpathSync(wtGit);

    // Child worktree `.git` file and `.arbor/` are read-only
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realWtRoot, ".git"),
        "/arbor/mounts/workspace/.git",
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(plan.argv, [
        "--ro-bind",
        join(realWtRoot, ".arbor"),
        "/arbor/mounts/workspace/.arbor",
      ]),
    ).toBe(true);
    // Absent `.githooks` from parent commondir `core.hooksPath` is overlaid RO empty tmpfs
    expect(
      hasArgSequence(plan.argv, [
        "--tmpfs",
        "/arbor/mounts/workspace/.githooks",
        "--remount-ro",
        "/arbor/mounts/workspace/.githooks",
      ]),
    ).toBe(true);
    // Writable worktree admin dir's `config.worktree` is overlaid read-only
    expect(plan.argv.includes(`${realWtGit}/config.worktree`)).toBe(true);
  });

  it("fails closed if .git or .arbor is a symlink escaping the workspace root", () => {
    const root = makeRoot();
    const outside = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    symlinkSync(outside, join(root, ".arbor"));

    const plan = buildBwrapPlan({
      policy: policyFor(root),
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });
    expect(plan).toEqual({
      _tag: "Unavailable",
      failureCode: "ProtectedPathSymlinkInvalid",
    });
  });

  it("enforces physical read-only protection inside real Linux bwrap while preserving git add/commit/branch and cleaning up placeholders", () => {
    if (!hasLiveBwrap()) return;

    const root = makeRoot();
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", [
      "-C",
      root,
      "config",
      "user.email",
      "test@arbor.local",
    ]);
    execFileSync("git", ["-C", root, "config", "user.name", "Arbor Test"]);
    execFileSync("git", [
      "-C",
      root,
      "config",
      "extensions.worktreeConfig",
      "true",
    ]);
    execFileSync("git", ["-C", root, "config", "core.hooksPath", ".husky"]);
    mkdirSync(join(root, ".git", "modules", "sub", "hooks"), {
      recursive: true,
    });
    writeFileSync(
      join(root, ".git", "modules", "sub", "config"),
      "[core]\n\tbare = false\n",
    );
    writeFileSync(join(root, "app.txt"), "v1\n");
    execFileSync("git", ["-C", root, "add", "app.txt"]);
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-q",
      "-m",
      "init",
    ]);

    // Before bwrap: `.arbor/`, `.husky/`, and `.git/config.worktree` do NOT exist.
    expect(existsSync(join(root, ".arbor"))).toBe(false);
    expect(existsSync(join(root, ".husky"))).toBe(false);
    expect(existsSync(join(root, ".git", "config.worktree"))).toBe(false);

    const script = [
      "set +e",
      // 1. Normal git add, commit, branch, status MUST succeed
      'echo "v2" >> app.txt',
      'git add app.txt && git -c user.email=test@arbor.local -c user.name=Arbor -c core.hooksPath=/dev/null commit -q -m v2 && echo "GIT_COMMIT=OK" || echo "GIT_COMMIT=FAIL"',
      'git checkout -q -b feat-sandbox && echo "GIT_BRANCH=OK" || echo "GIT_BRANCH=FAIL"',
      'git status --short >/dev/null && echo "GIT_STATUS=OK" || echo "GIT_STATUS=FAIL"',
      // 2. Every protected path attack MUST fail
      '(echo evil > .git/hooks/pre-commit) 2>/dev/null && echo "HOOK=LEAK" || echo "HOOK=BLOCKED"',
      '(git config core.hooksPath /tmp/evil) 2>/dev/null && echo "CONFIG=LEAK" || echo "CONFIG=BLOCKED"',
      '(mv .git/config .git/config.bak) 2>/dev/null && echo "MV_CONFIG=LEAK" || echo "MV_CONFIG=BLOCKED"',
      '(echo evil > .git/config.worktree) 2>/dev/null && echo "CW=LEAK" || echo "CW=BLOCKED"',
      '(echo evil > .git/info/attributes) 2>/dev/null && echo "INFO=LEAK" || echo "INFO=BLOCKED"',
      '(echo evil > .git/modules/sub/hooks/pre-commit) 2>/dev/null && echo "SUB_HOOK=LEAK" || echo "SUB_HOOK=BLOCKED"',
      '(echo evil > .git/modules/sub/config) 2>/dev/null && echo "SUB_CFG=LEAK" || echo "SUB_CFG=BLOCKED"',
      '(echo evil > .arbor/rules.md) 2>/dev/null && echo "ARBOR=LEAK" || echo "ARBOR=BLOCKED"',
      '(mv .arbor .arbor.bak) 2>/dev/null && echo "MV_ARBOR=LEAK" || echo "MV_ARBOR=BLOCKED"',
      '(echo evil > .husky/pre-commit) 2>/dev/null && echo "HUSKY=LEAK" || echo "HUSKY=BLOCKED"',
    ].join("\n");

    const plan = buildBwrapPlan({
      policy: policyFor(root),
      handle: handleFor(root),
      executable: "/bin/bash",
      args: ["-c", script],
      cwd: { mount: "workspace", path: "." },
      ambientEnvironment: {},
    });
    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;

    const release = acquireProtectedPlaceholderCleanupLease(
      plan.placeholderCleanupPaths,
    );
    let stdout = "";
    try {
      stdout = execFileSync(LINUX_SANDBOX_EXECUTABLES.bwrap, [...plan.argv], {
        encoding: "utf8",
        timeout: 15_000,
      });
    } finally {
      release();
    }

    expect(stdout).toContain("GIT_COMMIT=OK");
    expect(stdout).toContain("GIT_BRANCH=OK");
    expect(stdout).toContain("GIT_STATUS=OK");
    expect(stdout).toContain("HOOK=BLOCKED");
    expect(stdout).toContain("CONFIG=BLOCKED");
    expect(stdout).toContain("MV_CONFIG=BLOCKED");
    expect(stdout).toContain("CW=BLOCKED");
    expect(stdout).toContain("INFO=BLOCKED");
    expect(stdout).toContain("SUB_HOOK=BLOCKED");
    expect(stdout).toContain("SUB_CFG=BLOCKED");
    expect(stdout).toContain("ARBOR=BLOCKED");
    expect(stdout).toContain("MV_ARBOR=BLOCKED");
    expect(stdout).toContain("HUSKY=BLOCKED");

    // Host repo MUST NOT have empty leftover placeholders after bwrap exits!
    expect(existsSync(join(root, ".arbor"))).toBe(false);
    expect(existsSync(join(root, ".husky"))).toBe(false);
    expect(existsSync(join(root, ".git", "config.worktree"))).toBe(false);
    expect(readFileSync(join(root, "app.txt"), "utf8")).toBe("v1\nv2\n");
  });
});
