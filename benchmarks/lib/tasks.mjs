import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../..");
export const BENCH_CACHE_ROOT = resolve(REPO_ROOT, ".arbor/benchmarks");
export const SWEBENCH_PRO_ROOT = resolve(
  BENCH_CACHE_ROOT,
  "SWE-bench_Pro-os/v2",
);
export const PRESETS_DIR = resolve(HERE, "../presets");

/**
 * Extract a string value from a flat `key = "value"` line in task.toml.
 */
const parseTomlString = (toml, key) => {
  const regex = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m");
  const match = regex.exec(toml);
  return match?.[1];
};

const inferRepoFromInstanceId = (instanceId) => {
  const stripped = instanceId.replace(/^instance_/u, "");
  const doubleIdx = stripped.indexOf("__");
  if (doubleIdx === -1) return "unknown";
  const org = stripped.slice(0, doubleIdx);
  const rest = stripped.slice(doubleIdx + 2);
  const shaMatch = /^(.+?)-[0-9a-f]{40}/u.exec(rest);
  const repoName = shaMatch?.[1] ?? rest.split("-")[0] ?? "unknown";
  return `${org}/${repoName}`;
};

const inferLanguageFromRepo = (repo) => {
  const lower = repo.toLowerCase();
  if (
    lower.includes("ansible") ||
    lower.includes("openlibrary") ||
    lower.includes("qutebrowser")
  ) {
    return "python";
  }
  if (
    lower.includes("flipt") ||
    lower.includes("navidrome") ||
    lower.includes("vuls") ||
    lower.includes("teleport")
  ) {
    return "go";
  }
  if (lower.includes("tutanota")) return "ts";
  if (
    lower.includes("nodebb") ||
    lower.includes("element-web") ||
    lower.includes("webclients")
  ) {
    return "js";
  }
  return "unknown";
};

export const readPresetIds = (presetName) => {
  if (presetName === "hard-51") {
    const hardFile = join(SWEBENCH_PRO_ROOT, "hard51_ids.txt");
    if (!existsSync(hardFile)) {
      throw new Error(
        `SWE-bench Pro V2 hard51_ids.txt not found at ${hardFile}. Clone scaleapi/SWE-bench_Pro-os first.`,
      );
    }
    return readFileSync(hardFile, "utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
  }
  if (presetName === "all") {
    const tasksDir = join(SWEBENCH_PRO_ROOT, "tasks");
    if (!existsSync(tasksDir)) {
      throw new Error(`SWE-bench Pro V2 tasks dir not found at ${tasksDir}`);
    }
    return readdirSync(tasksDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  }
  const presetFile = join(PRESETS_DIR, `${presetName}.txt`);
  if (!existsSync(presetFile)) {
    throw new Error(
      `Unknown preset "${presetName}". Available presets: smoke-2, curated-30, hard-51, all (or file ${presetFile}).`,
    );
  }
  return readFileSync(presetFile, "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
};

export const loadTask = (instanceId) => {
  const taskDir = join(SWEBENCH_PRO_ROOT, "tasks", instanceId);
  if (!existsSync(taskDir)) {
    throw new Error(`SWE-bench Pro V2 task directory not found: ${taskDir}`);
  }
  const tomlPath = join(taskDir, "task.toml");
  const instructionPath = join(taskDir, "instruction.md");
  const testsDir = join(taskDir, "tests");
  const testConfigPath = join(testsDir, "config.json");
  const goldPatchPath = join(taskDir, "solution", "gold_patch.diff");

  const toml = readFileSync(tomlPath, "utf8");
  const dockerImage =
    parseTomlString(toml, "docker_image") ??
    `ghcr.io/scaleapi/swe-bench_pro-v2:${instanceId}`;
  const instruction = readFileSync(instructionPath, "utf8");
  const testConfig = existsSync(testConfigPath)
    ? JSON.parse(readFileSync(testConfigPath, "utf8"))
    : {};
  const repo = inferRepoFromInstanceId(instanceId);
  const language = inferLanguageFromRepo(repo);

  return {
    instanceId,
    repo,
    language,
    taskDir,
    testsDir,
    dockerImage,
    instruction,
    goldPatchPath: existsSync(goldPatchPath) ? goldPatchPath : null,
    testConfig,
  };
};

export const resolveTasks = ({ preset, taskIds, limit }) => {
  const ids =
    Array.isArray(taskIds) && taskIds.length > 0
      ? taskIds
      : readPresetIds(preset ?? "smoke-2");
  const sliced =
    typeof limit === "number" && limit > 0 ? ids.slice(0, limit) : ids;
  return sliced.map((id) => loadTask(id));
};
