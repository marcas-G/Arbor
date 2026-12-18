import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { BENCH_CACHE_ROOT } from "./tasks.mjs";

const REPO_CACHE_DIR = join(BENCH_CACHE_ROOT, "repo-cache");

const runChecked = (cmd, args, options = {}) => {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) {
    throw new Error(`Failed to spawn ${cmd}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} exited with ${result.status}\nstdout: ${(result.stdout ?? "").slice(-2000)}\nstderr: ${(result.stderr ?? "").slice(-2000)}`,
    );
  }
  return result;
};

export const ensureDockerImage = (dockerImage) => {
  const inspect = spawnSync("docker", ["image", "inspect", dockerImage], {
    stdio: "ignore",
  });
  if (inspect.status === 0) return;
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    process.stderr.write(
      `[docker] Pulling ${dockerImage} (attempt ${attempt}/${maxAttempts}) ...\n`,
    );
    const pull = spawnSync("docker", ["pull", dockerImage], {
      stdio: "inherit",
    });
    if (pull.status === 0) return;
    if (attempt < maxAttempts) {
      const backoffSec = 5 * 2 ** (attempt - 1);
      spawnSync("sleep", [String(backoffSec)]);
    }
  }
  throw new Error(
    `docker pull ${dockerImage} failed after ${maxAttempts} attempts`,
  );
};

export const safeRemoveDir = (targetPath) => {
  spawnSync("chmod", ["-R", "u+w", targetPath], { stdio: "ignore" });
  rmSync(targetPath, { recursive: true, force: true });
};

export const pruneTaskDiskCache = (task) => {
  const snapshotDir = join(REPO_CACHE_DIR, task.instanceId);
  safeRemoveDir(snapshotDir);
  if (task.dockerImage.startsWith("ghcr.io/scaleapi/swe-bench_pro-v2:")) {
    spawnSync("docker", ["rmi", "-f", task.dockerImage], { stdio: "ignore" });
  }
};

/**
 * Extract the pristine, history-sanitized `/app` (or `/testbed`) repository
 * from the official SWE-bench Pro V2 Docker image once into repo-cache.
 */
export const ensureCachedRepoSnapshot = (task) => {
  ensureDockerImage(task.dockerImage);
  const snapshotDir = join(REPO_CACHE_DIR, task.instanceId);
  const repoDir = join(snapshotDir, "repo");
  const markerPath = join(snapshotDir, ".ready.json");

  try {
    const meta = JSON.parse(readFileSync(markerPath, "utf8"));
    if (
      statSync(join(repoDir, ".git")).isDirectory() &&
      typeof meta.containerRepoPath === "string"
    ) {
      return { repoDir, containerRepoPath: meta.containerRepoPath };
    }
  } catch {
    // Cache miss or incomplete snapshot; rebuild below.
  }

  safeRemoveDir(snapshotDir);
  mkdirSync(snapshotDir, { recursive: true });

  const containerId = runChecked("docker", [
    "create",
    task.dockerImage,
    "true",
  ]).stdout.trim();

  try {
    let containerRepoPath = "/app";
    const copyApp = spawnSync("docker", ["cp", `${containerId}:/app`, repoDir]);
    if (copyApp.status !== 0) {
      containerRepoPath = "/testbed";
      rmSync(repoDir, { recursive: true, force: true });
      runChecked("docker", ["cp", `${containerId}:/testbed`, repoDir]);
    }
    let hasGitDir = false;
    try {
      hasGitDir = statSync(join(repoDir, ".git")).isDirectory();
    } catch {
      hasGitDir = false;
    }
    if (!hasGitDir) {
      throw new Error(
        `Extracted ${containerRepoPath} for ${task.instanceId} is missing .git`,
      );
    }
    const baseHead = runChecked("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
    }).stdout.trim();
    writeFileSync(
      markerPath,
      JSON.stringify(
        {
          instanceId: task.instanceId,
          dockerImage: task.dockerImage,
          containerRepoPath,
          baseHead,
          extractedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      { flag: "wx", mode: 0o600 },
    );
    return { repoDir, containerRepoPath };
  } finally {
    spawnSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
  }
};

const listUntrackedFiles = (repoDir) => {
  const res = spawnSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (res.status !== 0 || !res.stdout) return new Set();
  return new Set(res.stdout.split("\0").filter(Boolean));
};

/**
 * Materialize a fresh, isolated working copy of the task repository for one
 * agent trial.
 */
export const prepareTrialWorkspace = (task, trialDir) => {
  const { repoDir: cachedRepoDir, containerRepoPath } =
    ensureCachedRepoSnapshot(task);
  const trialRepoDir = resolve(trialDir, "repo");
  safeRemoveDir(trialRepoDir);
  mkdirSync(trialDir, { recursive: true });
  runChecked("cp", ["-a", cachedRepoDir, trialRepoDir]);
  const baseHead = runChecked("git", ["rev-parse", "HEAD"], {
    cwd: trialRepoDir,
  }).stdout.trim();
  const baselineUntracked = listUntrackedFiles(trialRepoDir);
  return {
    repoDir: trialRepoDir,
    baseHead,
    containerRepoPath,
    baselineUntracked,
  };
};

/**
 * Produce the exact same task prompt for every agent in `host-fair` mode.
 * Replaces only the fixed `/app` or `/testbed` location prefix with the actual
 * working directory while leaving the entire PR description and requirements
 * verbatim.
 */
export const buildFairPrompt = (task, repoDir, containerRepoPath = "/app") => {
  const adapted = task.instruction.replace(
    new RegExp(
      `A code repository is available in the \`${containerRepoPath.replace("/", "\\/")}\` directory\\.`,
      "u",
    ),
    `A code repository is available in the current workspace directory (\`${repoDir}\`).`,
  );
  return [
    adapted.trim(),
    "",
    "---",
    "Execution requirements:",
    `- Work directly inside the repository root: \`${repoDir}\`.`,
    "- Make the required source code changes cleanly in place (do not create unrelated files or commit artifacts outside the repository).",
    "- Do not modify or delete git history. Leave your changes in the working tree so `git diff` captures the complete patch.",
    "- Run relevant tests or reproduction checks if available in this environment, then finish once the fix is complete.",
  ].join("\n");
};

/**
 * Capture the complete patch (tracked modifications + newly created untracked
 * files, excluding any pre-existing untracked artifacts from the base Docker
 * image such as NodeBB's `appendonlydir/`), mirroring Scale AI SWE-bench Pro
 * V2 `_CAPTURE` logic safely in `host-fair` mode.
 */
export const captureGitPatch = (
  repoDir,
  patchFilePath,
  baselineUntracked = new Set(),
) => {
  const addTracked = spawnSync("git", ["add", "-u"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  if (addTracked.status !== 0) {
    writeFileSync(patchFilePath, "");
    return { patchBytes: 0, diffStat: "", error: addTracked.stderr };
  }
  const currentUntracked = listUntrackedFiles(repoDir);
  const newUntracked = [...currentUntracked].filter(
    (relPath) => !baselineUntracked.has(relPath),
  );
  if (newUntracked.length > 0) {
    const addNew = spawnSync(
      "git",
      ["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
      {
        cwd: repoDir,
        encoding: "utf8",
        input: newUntracked.join("\0"),
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    if (addNew.status !== 0) {
      spawnSync("git", ["reset", "-q"], { cwd: repoDir, stdio: "ignore" });
      writeFileSync(patchFilePath, "");
      return { patchBytes: 0, diffStat: "", error: addNew.stderr };
    }
  }
  const diffResult = spawnSync("git", ["diff", "--cached", "--binary"], {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const statResult = spawnSync("git", ["diff", "--cached", "--stat"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  spawnSync("git", ["reset", "-q"], { cwd: repoDir, stdio: "ignore" });

  const patchText = diffResult.stdout ?? "";
  writeFileSync(patchFilePath, patchText, "utf8");
  const patchBytes = statSync(patchFilePath).size;
  return {
    patchBytes,
    diffStat: (statResult.stdout ?? "").trim(),
    error:
      diffResult.status === 0 ? null : (diffResult.stderr ?? "git diff failed"),
  };
};
