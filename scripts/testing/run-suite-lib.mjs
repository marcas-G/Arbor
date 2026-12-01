import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export function parseJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function atomicWrite(path, contents) {
  const temporaryPath = `${path}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, contents, "utf8");
  const descriptor = openSync(temporaryPath, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporaryPath, path);
}

export function safeName(value) {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, "-");
}

export function resolveResumeSource({
  root,
  resultsRoot,
  resumeOptionIndex,
  argv,
  fail,
}) {
  if (resumeOptionIndex < 0) return null;
  const supplied = argv[resumeOptionIndex + 1];
  if (!supplied || supplied.startsWith("--")) {
    fail("--resume-from requires a .test-results run directory");
  }
  const candidate = resolve(root, supplied);
  const stats = statSync(candidate, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    fail(`resume directory does not exist: ${supplied}`);
  }
  const realResultsRoot = realpathSync(resultsRoot);
  const realCandidate = realpathSync(candidate);
  const resultRelative = relative(realResultsRoot, realCandidate);
  if (
    isAbsolute(resultRelative) ||
    resultRelative === ".." ||
    resultRelative.startsWith("..\\") ||
    resultRelative.startsWith("../")
  ) {
    fail("--resume-from must name a directory inside .test-results");
  }
  const previousResult = parseJson(join(realCandidate, "result-manifest.json"));
  if (!previousResult) {
    fail("resume directory has no readable result-manifest.json");
  }
  return { directory: realCandidate, result: previousResult };
}

export function createInitialResult({
  runId,
  profileName,
  manifestSha256,
  selectedFiles,
  executionFiles,
  resumeSource,
  groups,
  startedAt,
}) {
  return {
    schemaVersion: 1,
    runId,
    status: "running",
    gitSha: null,
    gitDirty: null,
    profile: profileName,
    completeCoverage: false,
    manifestSha256,
    // Record the originating PID, host, and estimated start time for run identification and audit.
    runner: {
      pid: process.pid,
      hostName: hostname(),
      processStartedAtEstimate: new Date(
        Date.now() - process.uptime() * 1000,
      ).toISOString(),
    },
    selectedFiles,
    executionFiles,
    passedFiles: [],
    resume: resumeSource
      ? {
          sourceDirectory: resumeSource.directory,
          sourceRunId: resumeSource.result.runId ?? null,
          sourceGitSha: resumeSource.result.gitSha ?? null,
          compatible: null,
          reason: "pending",
          inheritedBuild: false,
          inheritedFiles: [],
          invalidatedFiles: [],
          ignoredOrchestrationChanges: [],
          ignoredNonExecutableChanges: [],
          promotedPendingPaths: [],
          manifestMode: null,
          addedFiles: [],
        }
      : null,
    groups,
    current: null,
    signal: null,
    error: null,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      pnpm: null,
    },
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    durationMs: null,
    lastHeartbeatAt: null,
    exitCode: null,
  };
}

export function summaryMarkdown({
  runId,
  profileName,
  result,
  selectedFiles,
  groups,
  resultDirectory,
}) {
  return [
    `# Test run ${runId}`,
    "",
    `- Status: ${result.status}`,
    `- Profile: ${profileName}`,
    `- Git SHA: ${result.gitSha ?? "pending"}${result.gitDirty ? " (dirty at start)" : ""}`,
    `- Complete coverage: ${result.completeCoverage}`,
    `- Selected test files: ${selectedFiles.length}`,
    `- Executed test files: ${result.executionFiles.length}`,
    `- Inherited passed files: ${result.resume?.inheritedFiles.length ?? 0}`,
    `- Resume source: ${result.resume?.sourceDirectory ?? "none"}`,
    `- Resume compatibility: ${result.resume ? `${result.resume.compatible} (${result.resume.reason})` : "not requested"}`,
    `- Exit code: ${result.exitCode ?? "pending"}`,
    `- Signal: ${result.signal ?? "none"}`,
    `- Current group/command: ${result.current ? `${result.current.group} / ${result.current.command.join(" ")} (elapsed ${result.current.elapsedMs ?? 0} ms; heartbeat ${result.current.lastHeartbeatAt ?? "pending"})` : "none"}`,
    `- Last heartbeat: ${result.lastHeartbeatAt ?? "none"}`,
    "",
    "| Group | Files | Duration (ms) | Exit | Signal | Passed | Failed | Skipped | Total |",
    "|---|---:|---:|---:|---|---:|---:|---:|---:|",
    ...groups.map(
      (group) =>
        `| ${group.name} | ${group.files.length} | ${group.durationMs ?? "running"} | ${group.exitCode ?? "running"} | ${group.signal ?? "—"} | ${group.counts?.passed ?? "—"} | ${group.counts?.failed ?? "—"} | ${group.counts?.skipped ?? "—"} | ${group.counts?.total ?? "—"} |`,
    ),
    "",
    `Machine result: ${join(resultDirectory, "result-manifest.json")}`,
    "",
  ].join("\n");
}

export function testCounts(report, kind) {
  if (!report) {
    return { passed: null, failed: null, skipped: null, total: null };
  }
  if (kind === "playwright") {
    const stats = report.stats ?? {};
    const passed = stats.expected ?? stats.passed ?? null;
    const failed = (stats.unexpected ?? 0) + (stats.flaky ?? 0);
    const skipped = stats.skipped ?? 0;
    return {
      passed,
      failed,
      skipped,
      total: passed === null ? null : passed + failed + skipped,
    };
  }
  const passed = report.numPassedTests ?? null;
  const failed = report.numFailedTests ?? null;
  const skipped = report.numPendingTests ?? report.numTodoTests ?? 0;
  const total =
    report.numTotalTests ??
    (passed === null || failed === null ? null : passed + failed + skipped);
  return { passed, failed, skipped, total };
}

export function groupRunSummary(groups) {
  return groups.map(
    ({
      name,
      runner,
      files,
      durationMs,
      exitCode,
      signal,
      counts,
      commands,
    }) => ({
      name,
      runner,
      files,
      durationMs,
      exitCode,
      signal,
      counts,
      commands: commands.map(({ stdout, stderr, ...command }) => command),
    }),
  );
}
