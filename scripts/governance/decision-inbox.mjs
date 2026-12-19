#!/usr/bin/env node
// Deterministic Control Plane Decision Inbox builder & publisher.
// Reads `docs/CURRENT_FOCUS.md`, live GitHub open PRs/Issues, and the
// Benchmark Ledger issue, then prints or updates the single rolling
// `[Control Plane] Decision Inbox` GitHub issue in-place.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyControlPlaneState,
  parseBenchmarkLedgerDigest,
  parseCurrentFocusMarkdown,
  renderDecisionInboxMarkdown,
} from "./decision-inbox-lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function parseArgs(argv) {
  const options = {
    repo: "marcas-G/Arbor",
    focusFile: join(root, "docs/CURRENT_FOCUS.md"),
    publishGithub: false,
    dryRun: false,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo" && argv[index + 1]) {
      options.repo = argv[index + 1];
      index += 1;
    } else if (arg === "--focus-file" && argv[index + 1]) {
      options.focusFile = resolve(argv[index + 1]);
      index += 1;
    } else if (arg === "--publish-github") {
      options.publishGithub = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--json") {
      options.json = true;
    }
  }
  return options;
}

function runCommand(command, args, { quietStderr = false } = {}) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: quietStderr
      ? ["ignore", "pipe", "ignore"]
      : ["ignore", "pipe", "pipe"],
  });
}

function loadFocusMarkdown(focusFile) {
  try {
    return runCommand("git", ["show", "origin/master:docs/CURRENT_FOCUS.md"], {
      quietStderr: true,
    });
  } catch {
    try {
      return readFileSync(focusFile, "utf8");
    } catch {
      return "";
    }
  }
}

function resolveBaseSha() {
  try {
    return runCommand("git", ["rev-parse", "origin/master"]).trim();
  } catch {
    try {
      return runCommand("git", ["rev-parse", "HEAD"]).trim();
    } catch {
      return "unknown";
    }
  }
}

function fetchOpenPrs(repo) {
  const output = runCommand("gh", [
    "pr",
    "list",
    "-R",
    repo,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,title,isDraft,headRefName,labels,author,body,url,changedFiles,files",
  ]);
  return JSON.parse(output);
}

function fetchOpenIssues(repo) {
  const output = runCommand("gh", [
    "issue",
    "list",
    "-R",
    repo,
    "--state",
    "open",
    "--limit",
    "150",
    "--json",
    "number,title,labels,author,body,url,updatedAt",
  ]);
  return JSON.parse(output);
}

function fetchBenchmarkLedger(repo, openIssues, ledgerTitle) {
  const ledgerIssue = openIssues.find((item) => item.title === ledgerTitle);
  if (!ledgerIssue) return null;
  const output = runCommand("gh", [
    "issue",
    "view",
    "-R",
    repo,
    String(ledgerIssue.number),
    "--json",
    "number,title,url,updatedAt,comments",
  ]);
  const full = JSON.parse(output);
  return parseBenchmarkLedgerDigest(full, full.comments ?? []);
}

function publishDecisionInboxIssue({ repo, openIssues, title, markdown }) {
  const existing = openIssues.find(
    (issue) =>
      issue.title === title ||
      (Array.isArray(issue.labels) &&
        issue.labels.some((label) => label?.name === "decision-inbox")),
  );
  const scratchDir = mkdtempSync(join(tmpdir(), "arbor-decision-inbox-"));
  const bodyPath = join(scratchDir, "inbox.md");
  writeFileSync(bodyPath, markdown, "utf8");
  try {
    if (existing) {
      runCommand("gh", [
        "issue",
        "edit",
        "-R",
        repo,
        String(existing.number),
        "--title",
        title,
        "--body-file",
        bodyPath,
        "--add-label",
        "decision-inbox",
        "--add-label",
        "area/governance",
      ]);
      return {
        action: "updated",
        issueNumber: existing.number,
        url: existing.url,
      };
    }
    const createdUrl = runCommand("gh", [
      "issue",
      "create",
      "-R",
      repo,
      "--title",
      title,
      "--label",
      "decision-inbox",
      "--label",
      "area/governance",
      "--body-file",
      bodyPath,
    ]).trim();
    const numMatch = /\/issues\/(\d+)$/u.exec(createdUrl);
    return {
      action: "created",
      issueNumber: numMatch?.[1] ? Number(numMatch[1]) : null,
      url: createdUrl,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  try {
    runCommand("git", ["fetch", "origin", "master"]);
  } catch {
    // Non-fatal in offline or local test environments.
  }

  const focusMarkdown = loadFocusMarkdown(options.focusFile);
  const focus = parseCurrentFocusMarkdown(focusMarkdown);
  const baseSha = resolveBaseSha();
  const openPrs = fetchOpenPrs(options.repo);
  const openIssues = fetchOpenIssues(options.repo);
  const benchmarkLedger = fetchBenchmarkLedger(
    options.repo,
    openIssues,
    focus.config.benchmarkLedgerTitle,
  );

  const state = classifyControlPlaneState({
    focus,
    openPrs,
    openIssues,
    benchmarkLedger,
  });
  const generatedAt = new Date().toISOString();
  const markdown = renderDecisionInboxMarkdown(state, {
    generatedAt,
    repo: options.repo,
    baseSha,
  });

  let published = null;
  if (options.publishGithub && !options.dryRun) {
    published = publishDecisionInboxIssue({
      repo: options.repo,
      openIssues,
      title: focus.config.decisionInboxTitle,
      markdown,
    });
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          generatedAt,
          baseSha,
          published,
          summary: {
            redAlerts: {
              benchmarkRegression: Boolean(state.redAlerts.benchmarkRegression),
              urgentIssues: state.redAlerts.urgentIssues.length,
              protectedItems: state.redAlerts.protectedItems.length,
              untrustedItems: state.redAlerts.untrustedItems.length,
            },
            pendingDecisions: {
              draftPrs: state.pendingDecisions.draftPrs.length,
              issues: state.pendingDecisions.issues.length,
            },
            readyQueue: {
              reviewReadyPrs: state.readyQueue.reviewReadyPrs.length,
              approvedDraftPrs: state.readyQueue.approvedDraftPrs.length,
              zeroDecisionDraftPrs:
                state.readyQueue.zeroDecisionDraftPrs.length,
            },
            health: {
              openDraftPrCount: state.health.openDraftPrCount,
              maxOpenDraftPrs: state.health.maxOpenDraftPrs,
              draftBackpressureActive: state.health.draftBackpressureActive,
              openUntriagedIssueCount: state.health.openUntriagedIssueCount,
              maxOpenUntriagedIssues: state.health.maxOpenUntriagedIssues,
              issueBackpressureActive: state.health.issueBackpressureActive,
            },
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (published) {
    console.log(
      JSON.stringify({
        status: published.action,
        issueNumber: published.issueNumber,
        url: published.url,
        openDraftPrs: `${state.health.openDraftPrCount}/${state.health.maxOpenDraftPrs}`,
        openUntriagedIssues: `${state.health.openUntriagedIssueCount}/${state.health.maxOpenUntriagedIssues}`,
        urgentIssues: state.redAlerts.urgentIssues.length,
        protectedItems: state.redAlerts.protectedItems.length,
        pendingDecisionPrs: state.pendingDecisions.draftPrs.length,
        pendingDecisionIssues: state.pendingDecisions.issues.length,
        reviewReadyPrs: state.readyQueue.reviewReadyPrs.length,
      }),
    );
    return;
  }

  process.stdout.write(markdown);
}

main();
