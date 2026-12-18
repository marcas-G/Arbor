import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { ensureDockerImage } from "./workspace.mjs";

const parseTestList = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return [];
  try {
    const jsonNormalized = raw.replaceAll("'", '"');
    const parsed = JSON.parse(jsonNormalized);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/**
 * Grade a captured `model.patch` inside a FRESH pristine SWE-bench Pro V2
 * Docker container, reproducing Scale AI's `PatchReplayAgent` + `tests/test.sh`
 * verifier verbatim.
 */
export const gradePatchInPristineDocker = ({
  task,
  patchPath,
  verifierDir,
  timeoutSec = 600,
}) => {
  ensureDockerImage(task.dockerImage);
  const absVerifierDir = resolve(verifierDir);
  rmSync(absVerifierDir, { recursive: true, force: true });
  mkdirSync(absVerifierDir, { recursive: true });

  const absPatchPath = resolve(patchPath);
  const patchSize = existsSync(absPatchPath) ? statSync(absPatchPath).size : 0;

  const startMs = Date.now();
  const innerScript = [
    "set -uo pipefail",
    "cd /app 2>/dev/null || cd /testbed || { echo 'ERROR: no repo root'; exit 1; }",
    "if [ -s /tmp/model.patch ]; then",
    "  echo '[grader] Applying model.patch...'",
    "  if git apply --verbose /tmp/model.patch > /logs/verifier/apply.log 2>&1; then",
    "    echo 'APPLIED_GIT' > /logs/verifier/apply_status.txt",
    "  elif git apply --3way /tmp/model.patch >> /logs/verifier/apply.log 2>&1; then",
    "    echo 'APPLIED_3WAY' > /logs/verifier/apply_status.txt",
    "  elif patch --fuzz=3 -p1 -i /tmp/model.patch >> /logs/verifier/apply.log 2>&1; then",
    "    echo 'APPLIED_PATCH' > /logs/verifier/apply_status.txt",
    "  else",
    "    echo 'APPLY_FAILED' > /logs/verifier/apply_status.txt",
    "    echo 0 > /logs/verifier/reward.txt",
    "    exit 2",
    "  fi",
    "else",
    "  echo 'EMPTY_PATCH' > /logs/verifier/apply_status.txt",
    "fi",
    "bash /tests/test.sh",
  ].join("\n");

  const dockerArgs = [
    "run",
    "--rm",
    "-v",
    `${resolve(task.testsDir)}:/tests:ro`,
    "-v",
    `${absPatchPath}:/tmp/model.patch:ro`,
    "-v",
    `${absVerifierDir}:/logs/verifier`,
    task.dockerImage,
    "bash",
    "-c",
    innerScript,
  ];

  const proc = spawnSync("docker", dockerArgs, {
    encoding: "utf8",
    timeout: timeoutSec * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });

  const durationMs = Date.now() - startMs;
  writeFileSync(
    join(absVerifierDir, "grader-stdout.log"),
    proc.stdout ?? "",
    "utf8",
  );
  writeFileSync(
    join(absVerifierDir, "grader-stderr.log"),
    proc.stderr ?? "",
    "utf8",
  );

  const rewardPath = join(absVerifierDir, "reward.txt");
  const applyStatusPath = join(absVerifierDir, "apply_status.txt");
  const outputJsonPath = join(absVerifierDir, "output.json");

  const rewardText = existsSync(rewardPath)
    ? readFileSync(rewardPath, "utf8").trim()
    : "0";
  const applyStatus = existsSync(applyStatusPath)
    ? readFileSync(applyStatusPath, "utf8").trim()
    : patchSize === 0
      ? "EMPTY_PATCH"
      : "UNKNOWN";

  let parsedOutput = null;
  let passedCount = null;
  let totalCount = null;
  if (existsSync(outputJsonPath)) {
    try {
      parsedOutput = JSON.parse(readFileSync(outputJsonPath, "utf8"));
      if (Array.isArray(parsedOutput?.tests)) {
        totalCount = parsedOutput.tests.length;
        passedCount = parsedOutput.tests.filter(
          (t) => t?.status === "PASSED",
        ).length;
      }
    } catch {
      // keep null
    }
  }

  const timedOut =
    proc.error?.code === "ETIMEDOUT" || proc.signal === "SIGTERM";
  const resolved = !timedOut && rewardText === "1";

  const expectedF2p = parseTestList(task.testConfig?.fail_to_pass);
  const expectedP2p = parseTestList(task.testConfig?.pass_to_pass);

  return {
    resolved,
    reward: resolved ? 1 : 0,
    applyStatus,
    patchBytes: patchSize,
    exitCode: proc.status,
    timedOut,
    durationMs,
    passedTests: passedCount,
    totalTests: totalCount,
    expectedFailToPass: expectedF2p.length,
    expectedPassToPass: expectedP2p.length,
    verifierDir: absVerifierDir,
  };
};
