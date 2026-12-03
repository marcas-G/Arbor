import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const datasetsRoot = join(repoRoot, ".test-results", "eval-datasets");
const reposRoot = join(datasetsRoot, "repos");

const POLYGLOT_PYTHON_SLICE = [
  "affine-cipher",
  "bowling",
  "dominoes",
  "dot-dsl",
  "forth",
  "grade-school",
  "grep",
  "hangman",
  "list-ops",
  "book-store",
];

const POLYGLOT_CPP_SLICE = [
  "all-your-base",
  "allergies",
  "circular-buffer",
  "clock",
  "diamond",
];

const COOPER_REPO_SPECS = [
  {
    key: "click-2068",
    repoUrl: "https://github.com/pallets/click.git",
    baseCommit: "d791537317947448a3960662d00acf160eff2602",
    taskRelDir: "dataset/pallets_click_task/task2068",
    editableDeps: ["pytest"],
  },
  {
    key: "jinja-1465",
    repoUrl: "https://github.com/pallets/jinja.git",
    baseCommit: "20eb7f5e33120f1717b78bdf85540ab75631187a",
    taskRelDir: "dataset/pallets_jinja_task/task1465",
    editableDeps: ["pytest", "MarkupSafe"],
  },
  {
    key: "dirty-equals-43",
    repoUrl: "https://github.com/samuelcolvin/dirty-equals.git",
    baseCommit: "593bcccf738ab8b724d7cb860881d74344171f5f",
    taskRelDir: "dataset/samuelcolvin_dirty_equals_task/task43",
    editableDeps: ["pytest", "pytz"],
  },
];

const runCmd = (cmd, args, cwd) => {
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      PATH: `/home/lgao/.local/bin:/home/lgao/.local/node-v24.21.0/bin:${process.env.PATH ?? ""}`,
    },
  });
};

const ensureRepoClone = (url, targetDir) => {
  if (existsSync(targetDir)) return;
  runCmd("git", ["clone", "--depth", "1", url, targetDir], datasetsRoot);
};

const ensurePinnedRepo = (spec) => {
  const targetDir = join(reposRoot, spec.key);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
    runCmd("git", ["init", "--quiet"], targetDir);
    runCmd("git", ["remote", "add", "origin", spec.repoUrl], targetDir);
    runCmd(
      "git",
      ["fetch", "--depth", "1", "origin", spec.baseCommit],
      targetDir,
    );
    runCmd("git", ["checkout", "--quiet", "FETCH_HEAD"], targetDir);
  }
  const venvDir = join(targetDir, ".venv");
  if (!existsSync(join(venvDir, "bin", "pytest"))) {
    runCmd("uv", ["venv", "--python", "/usr/bin/python3", venvDir], targetDir);
    runCmd(
      "uv",
      [
        "pip",
        "install",
        "--python",
        join(venvDir, "bin", "python"),
        "--no-build-isolation",
        ...spec.editableDeps,
      ],
      targetDir,
    );
  }
  return targetDir;
};

const main = () => {
  mkdirSync(datasetsRoot, { recursive: true });
  mkdirSync(reposRoot, { recursive: true });

  const polyglotDir = join(datasetsRoot, "polyglot-benchmark");
  ensureRepoClone(
    "https://github.com/Aider-AI/polyglot-benchmark.git",
    polyglotDir,
  );

  const cooperDir = join(datasetsRoot, "CooperBench");
  ensureRepoClone("https://github.com/cooperbench/CooperBench.git", cooperDir);

  const pinnedRepos = {};
  for (const spec of COOPER_REPO_SPECS) {
    pinnedRepos[spec.key] = {
      ...spec,
      repoDir: ensurePinnedRepo(spec),
      taskDir: join(cooperDir, spec.taskRelDir),
    };
  }

  const polyglotTasks = [
    ...POLYGLOT_PYTHON_SLICE.map((slug) => ({
      id: `polyglot-py-${slug}`,
      language: "python",
      slug,
      sourceDir: join(polyglotDir, "python", "exercises", "practice", slug),
    })),
    ...POLYGLOT_CPP_SLICE.map((slug) => ({
      id: `polyglot-cpp-${slug}`,
      language: "cpp",
      slug,
      sourceDir: join(polyglotDir, "cpp", "exercises", "practice", slug),
    })),
  ];

  const sweSliceTasks = [
    { id: "repo-click-f1", repoKey: "click-2068", feature: "feature1" },
    { id: "repo-click-f2", repoKey: "click-2068", feature: "feature2" },
    { id: "repo-jinja-f1", repoKey: "jinja-1465", feature: "feature1" },
    { id: "repo-jinja-f2", repoKey: "jinja-1465", feature: "feature2" },
    { id: "repo-dirty-f1", repoKey: "dirty-equals-43", feature: "feature1" },
    { id: "repo-dirty-f2", repoKey: "dirty-equals-43", feature: "feature2" },
  ].map((entry) => {
    const repo = pinnedRepos[entry.repoKey];
    const featDir = join(repo.taskDir, entry.feature);
    return {
      ...entry,
      baseRepoDir: repo.repoDir,
      featureDir: featDir,
      featureMdPath: join(featDir, "feature.md"),
      goldPatchPath: join(featDir, "feature.patch"),
      testsPatchPath: join(featDir, "tests.patch"),
      featurePreview: readFileSync(join(featDir, "feature.md"), "utf8").slice(
        0,
        140,
      ),
    };
  });

  const cooperPairs = [
    {
      id: "cooper-click-pair-a",
      repoKey: "click-2068",
      featureA: "feature1",
      featureB: "feature2",
    },
    {
      id: "cooper-click-pair-b",
      repoKey: "click-2068",
      featureA: "feature3",
      featureB: "feature4",
    },
    {
      id: "cooper-jinja-pair-a",
      repoKey: "jinja-1465",
      featureA: "feature1",
      featureB: "feature2",
    },
    {
      id: "cooper-dirty-pair-a",
      repoKey: "dirty-equals-43",
      featureA: "feature1",
      featureB: "feature2",
    },
  ].map((pair) => {
    const repo = pinnedRepos[pair.repoKey];
    return {
      ...pair,
      baseRepoDir: repo.repoDir,
      taskDir: repo.taskDir,
    };
  });

  const manifest = {
    generatedAt: new Date().toISOString(),
    datasetsRoot,
    polyglotTasks,
    sweSliceTasks,
    cooperPairs,
    pinnedRepos,
  };

  const manifestPath = join(datasetsRoot, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`Dataset manifest written to ${manifestPath}`);
  console.log(
    `Counts: polyglot=${polyglotTasks.length}, sweSlice=${sweSliceTasks.length}, cooperPairs=${cooperPairs.length}`,
  );
};

main();
