import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const writeRepoFiles = (repoDir, files) => {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repoDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
};

const runGit = (repoDir, args) => {
  const res = spawnSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Arbor Benchmark",
      GIT_AUTHOR_EMAIL: "bench@arbor.local",
      GIT_COMMITTER_NAME: "Arbor Benchmark",
      GIT_COMMITTER_EMAIL: "bench@arbor.local",
    },
  });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${repoDir}: ${(res.stderr || res.stdout || "").trim()}`,
    );
  }
  return res.stdout.trim();
};

/**
 * Materialize a clean, isolated Git repository with a deterministic initial
 * commit, optional post-commit dirty working-tree files, and optional
 * untracked/ignored artifacts.
 */
export const initGitFixtureRepo = ({
  repoDir,
  files,
  dirtyFiles = {},
  untrackedFiles = {},
}) => {
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(repoDir, { recursive: true });
  writeRepoFiles(repoDir, files);
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Arbor Benchmark"]);
  runGit(repoDir, ["config", "user.email", "bench@arbor.local"]);
  runGit(repoDir, ["add", "-A"]);
  runGit(repoDir, ["commit", "-m", "chore: initial benchmark fixture"]);
  const baseHead = runGit(repoDir, ["rev-parse", "HEAD"]);

  if (Object.keys(dirtyFiles).length > 0) {
    writeRepoFiles(repoDir, dirtyFiles);
  }
  if (Object.keys(untrackedFiles).length > 0) {
    writeRepoFiles(repoDir, untrackedFiles);
  }
  return { baseHead };
};

/**
 * Execute a hidden grading test file outside the workspace (written to an
 * ephemeral grader directory so the agent never sees hidden assertions during
 * rollout).
 */
export const runHiddenNodeTest = ({
  graderDir,
  repoDir,
  testFilename = "hidden-grade.test.mjs",
  testSource,
  timeoutMs = 30_000,
}) => {
  const startMs = Date.now();
  mkdirSync(graderDir, { recursive: true });
  const testFile = join(graderDir, testFilename);
  writeFileSync(testFile, testSource, "utf8");
  const childEnv = { ...process.env, BENCH_REPO_DIR: repoDir };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ["--test", testFile], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: timeoutMs,
    env: childEnv,
  });
  return {
    passed: res.status === 0 && !res.error,
    timedOut: res.error?.code === "ETIMEDOUT",
    exitCode: res.status,
    durationMs: Date.now() - startMs,
    stdout: (res.stdout ?? "").slice(0, 8000),
    stderr: (res.stderr ?? "").slice(0, 8000),
  };
};

export const runHiddenPythonTest = ({
  graderDir,
  repoDir,
  testFilename = "test_hidden_grade.py",
  testSource,
  timeoutMs = 30_000,
}) => {
  const startMs = Date.now();
  mkdirSync(graderDir, { recursive: true });
  const testFile = join(graderDir, testFilename);
  writeFileSync(testFile, testSource, "utf8");
  const res = spawnSync(
    "python3",
    ["-m", "unittest", "discover", "-s", graderDir, "-p", testFilename, "-v"],
    {
      cwd: repoDir,
      encoding: "utf8",
      timeout: timeoutMs,
      env: {
        ...process.env,
        PYTHONPATH: repoDir,
        BENCH_REPO_DIR: repoDir,
      },
    },
  );
  return {
    passed: res.status === 0 && !res.error,
    timedOut: res.error?.code === "ETIMEDOUT",
    exitCode: res.status,
    durationMs: Date.now() - startMs,
    stdout: (res.stdout ?? "").slice(0, 8000),
    stderr: (res.stderr ?? "").slice(0, 8000),
  };
};
