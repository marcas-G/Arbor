// Pure parsing, classification, and Markdown rendering for Arbor's
// Control Plane Decision Inbox (`docs/CURRENT_FOCUS.md` -> GitHub digest).

export const DEFAULT_CONTROL_PLANE_CONFIG = {
  schemaVersion: 1,
  trustedAuthors: ["marcas-G"],
  maxOpenDraftPrs: 8,
  maxOpenUntriagedIssues: 15,
  benchmarkPrThreshold: 5,
  benchmarkLedgerTitle: "[Benchmark Ledger] Arbor E2E Optimization Scorecard",
  decisionInboxTitle: "[Control Plane] Decision Inbox",
  protectedPathPrefixes: [
    "docs/design/",
    "benchmarks/",
    "tests/architecture/",
    ".github/workflows/",
    "adapters/sandbox-",
    "adapters/persistence-sqlite/src/migrations/",
    "adapters/persistence-sqlite/src/schema",
    "apps/single-workspace/src/schema-upgrade.ts",
  ],
};

function normalizeLabels(rawLabels) {
  if (!Array.isArray(rawLabels)) return [];
  return rawLabels
    .map((entry) => (typeof entry === "string" ? entry : entry?.name))
    .filter((name) => typeof name === "string" && name.length > 0);
}

function getAuthorLogin(item) {
  if (typeof item?.author === "string") return item.author;
  if (typeof item?.author?.login === "string") return item.author.login;
  return "unknown";
}

function priorityRank(labels) {
  if (labels.includes("priority/p0")) return 0;
  if (labels.includes("priority/p1")) return 1;
  if (labels.includes("priority/p2")) return 2;
  if (labels.includes("priority/p3")) return 3;
  return 4;
}

function priorityBadge(labels) {
  if (labels.includes("priority/p0")) return "P0";
  if (labels.includes("priority/p1")) return "P1";
  if (labels.includes("priority/p2")) return "P2";
  if (labels.includes("priority/p3")) return "P3";
  return "-";
}

function areaBadge(labels) {
  const areas = labels
    .filter((name) => name.startsWith("area/"))
    .map((name) => name.slice("area/".length));
  return areas.length > 0 ? areas.join(", ") : "-";
}

function escapeTableCell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll(/\r?\n+/gu, " ")
    .trim();
}

function extractBulletsUnderSection(markdown, headingPrefix) {
  const lines = String(markdown ?? "").split(/\r?\n/u);
  const bullets = [];
  let inSection = false;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (inSection) break;
      if (line.startsWith(headingPrefix)) inSection = true;
      continue;
    }
    if (!inSection) continue;
    const match = /^\s*-\s+(.+)$/u.exec(line);
    if (match?.[1]) bullets.push(match[1].trim());
  }
  return bullets;
}

export function parseCurrentFocusMarkdown(markdown) {
  const source = String(markdown ?? "");
  let parsedJson = null;
  const jsonMatch = /```json\s*\r?\n([\s\S]*?)\r?\n```/u.exec(source);
  if (jsonMatch?.[1]) {
    try {
      const candidate = JSON.parse(jsonMatch[1]);
      if (candidate && typeof candidate === "object") {
        parsedJson = candidate;
      }
    } catch {
      parsedJson = null;
    }
  }

  const config = {
    ...DEFAULT_CONTROL_PLANE_CONFIG,
    ...(parsedJson ?? {}),
    trustedAuthors:
      Array.isArray(parsedJson?.trustedAuthors) &&
      parsedJson.trustedAuthors.length > 0
        ? parsedJson.trustedAuthors.map(String)
        : [...DEFAULT_CONTROL_PLANE_CONFIG.trustedAuthors],
    protectedPathPrefixes:
      Array.isArray(parsedJson?.protectedPathPrefixes) &&
      parsedJson.protectedPathPrefixes.length > 0
        ? parsedJson.protectedPathPrefixes.map(String)
        : [...DEFAULT_CONTROL_PLANE_CONFIG.protectedPathPrefixes],
    maxOpenDraftPrs:
      Number.isInteger(parsedJson?.maxOpenDraftPrs) &&
      parsedJson.maxOpenDraftPrs > 0
        ? parsedJson.maxOpenDraftPrs
        : DEFAULT_CONTROL_PLANE_CONFIG.maxOpenDraftPrs,
    maxOpenUntriagedIssues:
      Number.isInteger(parsedJson?.maxOpenUntriagedIssues) &&
      parsedJson.maxOpenUntriagedIssues > 0
        ? parsedJson.maxOpenUntriagedIssues
        : DEFAULT_CONTROL_PLANE_CONFIG.maxOpenUntriagedIssues,
    benchmarkPrThreshold:
      Number.isInteger(parsedJson?.benchmarkPrThreshold) &&
      parsedJson.benchmarkPrThreshold > 0
        ? parsedJson.benchmarkPrThreshold
        : DEFAULT_CONTROL_PLANE_CONFIG.benchmarkPrThreshold,
  };

  return {
    config,
    focusPriorities: extractBulletsUnderSection(source, "## 1."),
    freezeZones: extractBulletsUnderSection(source, "## 2."),
  };
}

export function findProtectedMatches({
  files = [],
  text = "",
  labels = [],
  protectedPathPrefixes = DEFAULT_CONTROL_PLANE_CONFIG.protectedPathPrefixes,
}) {
  const matched = new Set();
  const normalizedFiles = Array.isArray(files)
    ? files
        .map((entry) => (typeof entry === "string" ? entry : entry?.path))
        .filter((value) => typeof value === "string")
    : [];

  // When a PR already has concrete changed files, rely on real diff paths so
  // merely citing `docs/design/` in prose does not create false redline noise.
  if (normalizedFiles.length > 0) {
    for (const prefix of protectedPathPrefixes) {
      if (normalizedFiles.some((filePath) => filePath.startsWith(prefix))) {
        matched.add(prefix);
      }
    }
    return [...matched].sort();
  }

  const hay = String(text ?? "");
  const labelList = normalizeLabels(labels);
  const proposesDesignChange =
    labelList.includes("type/proposal") ||
    /(?:Design\s+Gap|(?:修改|更新|变更|修订)\s*`?docs\/design\/)/iu.test(hay);

  for (const prefix of protectedPathPrefixes) {
    if (prefix === "docs/design/") {
      if (proposesDesignChange) matched.add(prefix);
      continue;
    }
    if (hay.includes(prefix)) {
      matched.add(prefix);
    }
  }
  return [...matched].sort();
}

export function extractDecisionSummary(body) {
  const lines = String(body ?? "").split(/\r?\n/u);
  const captured = [];
  let inSection = false;
  for (const line of lines) {
    if (
      /^##\s+(?:需要你拍板的决策|Decisions Needed|Human Decisions)/iu.test(line)
    ) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/u.test(line)) break;
    if (inSection) captured.push(line);
  }
  if (!inSection) {
    return { hasSection: false, isZeroDecision: false, excerpt: "" };
  }
  const nonEmpty = captured
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const joined = nonEmpty.join(" ");
  const isZeroDecision =
    nonEmpty.length === 0 ||
    /^(?:[-*]\s*)?(?:0\s*项|无待拍板|无需人工拍板|无争议|none\b)/iu.test(
      joined,
    );
  const excerpt = nonEmpty.slice(0, 3).join(" / ").slice(0, 260);
  return { hasSection: true, isZeroDecision, excerpt };
}

export function parseBenchmarkLedgerDigest(issue, comments = []) {
  if (!issue) return null;
  const list = Array.isArray(comments) ? comments : [];
  const latest = list.length > 0 ? list[list.length - 1] : null;
  if (!latest) {
    return {
      issueNumber: issue.number,
      url: issue.url,
      hasRuns: false,
      verdict: "NO_RUNS",
      isRegression: false,
      runId: null,
      mergedPrs: [],
      updatedAt: issue.updatedAt ?? null,
      summaryLines: [],
    };
  }
  const body = String(latest.body ?? "");
  let verdict = "UNKNOWN";
  if (body.includes("REGRESSION_DETECTED")) verdict = "REGRESSION_DETECTED";
  else if (/\bIMPROVED\b/u.test(body)) verdict = "IMPROVED";
  else if (/\bNEUTRAL\b/u.test(body)) verdict = "NEUTRAL";
  else if (/\bBASELINE\b/u.test(body)) verdict = "BASELINE";

  const runIdMatch =
    /Benchmark\s+Run\s+`([a-zA-Z0-9._:-]+)`/iu.exec(body) ??
    /Run(?:\s+ID)?\s*[:：]\s*`?([a-zA-Z0-9._:-]+)`?/iu.exec(body);
  const mergedLineMatch = /(?:Merged PRs|本批合入 PR|合入 PR)[^\n]*/iu.exec(
    body,
  );
  const mergedPrs = mergedLineMatch
    ? [...new Set([...mergedLineMatch[0].matchAll(/#\d+/gu)].map((m) => m[0]))]
    : [];

  const summaryLines = body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.startsWith("|") ||
        /^-\s+(?:\*\*)?(?:Verdict|Resolve|First-Pass|Cost|Cache|Merged PRs|Commit|配置)/iu.test(
          line,
        ),
    )
    .slice(0, 11);

  return {
    issueNumber: issue.number,
    url: latest.url ?? issue.url,
    hasRuns: true,
    verdict,
    isRegression: verdict === "REGRESSION_DETECTED",
    runId: runIdMatch?.[1] ?? null,
    mergedPrs,
    updatedAt: latest.createdAt ?? issue.updatedAt ?? null,
    summaryLines,
  };
}

function sortByPriorityAndRecency(items) {
  return [...items].sort((left, right) => {
    const rankDiff = left.priorityRank - right.priorityRank;
    if (rankDiff !== 0) return rankDiff;
    return right.number - left.number;
  });
}

function collectLinkedIssueNumbers(openPrs) {
  const linked = new Set();
  for (const pr of openPrs) {
    const branchMatch = /^triage\/issue-(\d+)$/u.exec(
      String(pr.headRefName ?? ""),
    );
    if (branchMatch?.[1]) linked.add(Number(branchMatch[1]));
    const body = String(pr.body ?? "");
    for (const match of body.matchAll(
      /\b(?:Refs|Closes|Fixes|Resolves)\s+#(\d+)\b/giu,
    )) {
      if (match[1]) linked.add(Number(match[1]));
    }
  }
  return linked;
}

export function classifyControlPlaneState({
  focus,
  openPrs = [],
  openIssues = [],
  benchmarkLedger = null,
}) {
  const config = focus?.config ?? DEFAULT_CONTROL_PLANE_CONFIG;
  const trustedSet = new Set(config.trustedAuthors);
  const linkedIssueNumbers = collectLinkedIssueNumbers(openPrs);

  const untrustedItems = [];
  const protectedItems = [];
  const urgentIssues = [];
  const pendingDecisionPrs = [];
  const pendingDecisionIssues = [];
  const reviewReadyPrs = [];
  const approvedDraftPrs = [];
  const zeroDecisionDraftPrs = [];

  let openDraftPrCount = 0;

  for (const pr of openPrs) {
    const labels = normalizeLabels(pr.labels);
    const author = getAuthorLogin(pr);
    const isTrusted = trustedSet.has(author);
    const protectedMatches = findProtectedMatches({
      files: pr.files ?? [],
      text: `${pr.title ?? ""}\n${pr.body ?? ""}`,
      labels,
      protectedPathPrefixes: config.protectedPathPrefixes,
    });
    const isProtected =
      labels.includes("protected-boundary") || protectedMatches.length > 0;
    const decision = extractDecisionSummary(pr.body);
    const needsDecision =
      labels.includes("needs-decision") ||
      labels.includes("blocked") ||
      (decision.hasSection && !decision.isZeroDecision);

    const record = {
      kind: "PR",
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author,
      isDraft: Boolean(pr.isDraft),
      labels,
      priority: priorityBadge(labels),
      priorityRank: priorityRank(labels),
      area: areaBadge(labels),
      isProtected,
      protectedMatches,
      decisionExcerpt: decision.excerpt,
      changedFiles:
        typeof pr.changedFiles === "number"
          ? pr.changedFiles
          : Array.isArray(pr.files)
            ? pr.files.length
            : null,
    };

    if (!isTrusted) {
      untrustedItems.push(record);
    }
    if (isProtected) {
      protectedItems.push(record);
    }

    if (record.isDraft) {
      openDraftPrCount += 1;
      if (needsDecision) {
        pendingDecisionPrs.push(record);
      } else if (labels.includes("ready-to-implement")) {
        approvedDraftPrs.push(record);
      } else {
        zeroDecisionDraftPrs.push(record);
      }
    } else {
      reviewReadyPrs.push(record);
    }
  }

  let totalTrackedIssues = 0;
  let openUntriagedIssueCount = 0;

  for (const issue of openIssues) {
    const labels = normalizeLabels(issue.labels);
    const title = String(issue.title ?? "");
    const isMetaIssue =
      labels.includes("decision-inbox") ||
      title === config.decisionInboxTitle ||
      title === config.benchmarkLedgerTitle;
    if (isMetaIssue) continue;

    totalTrackedIssues += 1;
    const author = getAuthorLogin(issue);
    const isTrusted = trustedSet.has(author);
    const isLinkedByPr = linkedIssueNumbers.has(issue.number);
    const protectedMatches = findProtectedMatches({
      text: `${title}\n${issue.body ?? ""}`,
      labels,
      protectedPathPrefixes: config.protectedPathPrefixes,
    });
    const isProtected =
      labels.includes("protected-boundary") ||
      labels.includes("type/proposal") ||
      protectedMatches.length > 0;
    const isUrgentPriority = labels.includes("priority/p0");
    const isDecisionBlocked =
      labels.includes("needs-decision") ||
      labels.includes("blocked") ||
      labels.includes("triage/needs-info") ||
      labels.includes("type/proposal");
    const isTriaged =
      isLinkedByPr || labels.includes("triage/accepted") || isDecisionBlocked;

    const record = {
      kind: "Issue",
      number: issue.number,
      title,
      url: issue.url,
      author,
      labels,
      priority: priorityBadge(labels),
      priorityRank: priorityRank(labels),
      area: areaBadge(labels),
      isProtected,
      protectedMatches,
      isLinkedByPr,
    };

    if (!isTrusted) {
      untrustedItems.push(record);
    } else if (!isTriaged) {
      openUntriagedIssueCount += 1;
    }

    if (isUrgentPriority) {
      urgentIssues.push(record);
    } else if (isProtected && !isLinkedByPr) {
      protectedItems.push(record);
    }

    if (isDecisionBlocked) {
      pendingDecisionIssues.push(record);
    }
  }

  return {
    focus: {
      config,
      focusPriorities: focus?.focusPriorities ?? [],
      freezeZones: focus?.freezeZones ?? [],
    },
    redAlerts: {
      benchmarkRegression: benchmarkLedger?.isRegression
        ? benchmarkLedger
        : null,
      urgentIssues: sortByPriorityAndRecency(urgentIssues),
      protectedItems: sortByPriorityAndRecency(protectedItems),
      untrustedItems: sortByPriorityAndRecency(untrustedItems),
    },
    pendingDecisions: {
      draftPrs: sortByPriorityAndRecency(pendingDecisionPrs),
      issues: sortByPriorityAndRecency(pendingDecisionIssues),
    },
    readyQueue: {
      reviewReadyPrs: sortByPriorityAndRecency(reviewReadyPrs),
      approvedDraftPrs: sortByPriorityAndRecency(approvedDraftPrs),
      zeroDecisionDraftPrs: sortByPriorityAndRecency(zeroDecisionDraftPrs),
    },
    health: {
      openDraftPrCount,
      maxOpenDraftPrs: config.maxOpenDraftPrs,
      draftBackpressureActive: openDraftPrCount >= config.maxOpenDraftPrs,
      openUntriagedIssueCount,
      maxOpenUntriagedIssues: config.maxOpenUntriagedIssues,
      issueBackpressureActive:
        openUntriagedIssueCount >= config.maxOpenUntriagedIssues,
      totalOpenPrs: openPrs.length,
      totalOpenIssues: totalTrackedIssues,
      benchmarkLedger,
    },
  };
}

export function renderDecisionInboxMarkdown(
  state,
  { generatedAt, repo = "marcas-G/Arbor", baseSha = "unknown" } = {},
) {
  const { redAlerts, pendingDecisions, readyQueue, health, focus } = state;
  const lines = [];
  const shortSha = String(baseSha).slice(0, 8);
  const timestamp = generatedAt ?? new Date().toISOString();

  lines.push("# Arbor Control Plane — Decision Inbox");
  lines.push("");
  lines.push(
    `> **最后刷新**：\`${timestamp}\` | **基线**：\`origin/master@${shortSha}\` | **方向卡**：[\`docs/CURRENT_FOCUS.md\`](https://github.com/${repo}/blob/master/docs/CURRENT_FOCUS.md)`,
  );
  lines.push(
    "> **快速操作**：有 A/B 取舍直接在 PR 评论 `选 A / 选 B`；放行草稿开工贴 `ready-to-implement`；调整主线优先级、冻结区或背压上限直接编辑 `docs/CURRENT_FOCUS.md`。",
  );
  lines.push("");

  // Section 1: Red Alerts
  lines.push("## 🔴 1. 熔断与红线告警");
  lines.push("");
  const hasAnyRed =
    Boolean(redAlerts.benchmarkRegression) ||
    redAlerts.urgentIssues.length > 0 ||
    redAlerts.protectedItems.length > 0 ||
    redAlerts.untrustedItems.length > 0;

  if (!hasAnyRed) {
    lines.push(
      "✅ 当前无 Benchmark 退化熔断、P0 紧急单、红线变更或非白名单外部输入。",
    );
    lines.push("");
  } else {
    if (redAlerts.benchmarkRegression) {
      const reg = redAlerts.benchmarkRegression;
      lines.push("> [!CAUTION]");
      lines.push(
        `> **E2E Benchmark 触发退化熔断（\`REGRESSION_DETECTED\`）**：Run \`${reg.runId ?? "unknown"}\` | 嫌疑 PR：${reg.mergedPrs.join(", ") || "见账本详情"} | [查看完整对比](${reg.url})`,
      );
      lines.push(
        "> 请三选一决策：**回滚指定 PR** / **派发 Hotfix** / **接受代价并重设基线**。",
      );
      lines.push("");
    }
    if (redAlerts.urgentIssues.length > 0) {
      lines.push("### P0 阻断级缺陷（绕过普通背压，建议优先拍板）");
      lines.push("");
      for (const item of redAlerts.urgentIssues) {
        const linked = item.isLinkedByPr
          ? "（已有 Draft PR）"
          : "（待分诊/修复）";
        lines.push(
          `- **[#${item.number}](${item.url})** \`${item.area}\` ${escapeTableCell(item.title)} ${linked}`,
        );
      }
      lines.push("");
    }
    if (redAlerts.untrustedItems.length > 0) {
      lines.push(
        "### 非白名单外部作者输入（防 Prompt 注入，已自动隔离待人工核验）",
      );
      lines.push("");
      for (const item of redAlerts.untrustedItems) {
        lines.push(
          `- **${item.kind} [#${item.number}](${item.url})** by \`@${item.author}\` — ${escapeTableCell(item.title)}`,
        );
      }
      lines.push("");
    }
    if (redAlerts.protectedItems.length > 0) {
      lines.push("### 触及红线保护边界（设计链 / 裁判 / CI / Schema / 沙箱）");
      lines.push("");
      lines.push("| 类型 | 编号 | 优先级 | 触及红线 | 标题 |");
      lines.push("|---|---|---|---|---|");
      for (const item of redAlerts.protectedItems.slice(0, 15)) {
        const hits =
          item.protectedMatches.length > 0
            ? item.protectedMatches.map((p) => `\`${p}\``).join(", ")
            : "`protected-boundary`";
        lines.push(
          `| ${item.kind} | [#${item.number}](${item.url}) | ${item.priority} | ${hits} | ${escapeTableCell(item.title)} |`,
        );
      }
      lines.push("");
    }
  }

  // Section 2: Pending Human Decisions
  lines.push("## 🟡 2. 待拍板取舍（未决前禁止编码 Agent 动工）");
  lines.push("");
  if (
    pendingDecisions.draftPrs.length === 0 &&
    pendingDecisions.issues.length === 0
  ) {
    lines.push(
      "✅ 当前无标记 `needs-decision` / `blocked` / `type/proposal` 的悬而未决取舍项。",
    );
    lines.push("");
  } else {
    if (pendingDecisions.draftPrs.length > 0) {
      lines.push("### Draft PR 待选定方案");
      lines.push("");
      for (const pr of pendingDecisions.draftPrs) {
        const guard = pr.isProtected ? " 🛡️红线" : "";
        lines.push(
          `- **[PR #${pr.number}](${pr.url})** \`${pr.priority}\` \`${pr.area}\`${guard} — ${escapeTableCell(pr.title)}`,
        );
        if (pr.decisionExcerpt) {
          lines.push(`  - 决策要点：${escapeTableCell(pr.decisionExcerpt)}`);
        }
      }
      lines.push("");
    }
    if (pendingDecisions.issues.length > 0) {
      lines.push(
        "### Issue 待拍板 / 缺信息（`blocked` / `triage/needs-info` / `type/proposal`）",
      );
      lines.push("");
      for (const issue of pendingDecisions.issues) {
        const guard = issue.isProtected ? " 🛡️红线" : "";
        lines.push(
          `- **[#${issue.number}](${issue.url})** \`${issue.priority}\` \`${issue.area}\`${guard} — ${escapeTableCell(issue.title)}`,
        );
      }
      lines.push("");
    }
  }

  // Section 3: Ready Queue
  lines.push("## 🟢 3. 待合并与待放行队列");
  lines.push("");
  if (readyQueue.reviewReadyPrs.length > 0) {
    lines.push("### 3.1 非草稿 PR（已有代码改动，待 Review / 合入）");
    lines.push("");
    lines.push("| PR | 优先级 | 变更文件 | 红线 | 标题 |");
    lines.push("|---|---|---|---|---|");
    for (const pr of readyQueue.reviewReadyPrs) {
      lines.push(
        `| [#${pr.number}](${pr.url}) | ${pr.priority} | ${pr.changedFiles ?? "-"} | ${pr.isProtected ? "🛡️ 是" : "否"} | ${escapeTableCell(pr.title)} |`,
      );
    }
    lines.push("");
  }

  if (readyQueue.approvedDraftPrs.length > 0) {
    lines.push("### 3.2 已贴 `ready-to-implement` 待编码落地");
    lines.push("");
    for (const pr of readyQueue.approvedDraftPrs) {
      lines.push(
        `- **[PR #${pr.number}](${pr.url})** \`${pr.priority}\` \`${pr.area}\` — ${escapeTableCell(pr.title)}`,
      );
    }
    lines.push("");
  }

  lines.push(
    "### 3.3 待你挑单放行的 Draft PR（0 显式争议项，挑中后贴 `ready-to-implement`）",
  );
  lines.push("");
  if (readyQueue.zeroDecisionDraftPrs.length === 0) {
    lines.push("（当前为空）");
    lines.push("");
  } else {
    lines.push("| PR | 优先级 | 模块 | 红线 | 标题 |");
    lines.push("|---|---|---|---|---|");
    for (const pr of readyQueue.zeroDecisionDraftPrs) {
      lines.push(
        `| [#${pr.number}](${pr.url}) | ${pr.priority} | \`${pr.area}\` | ${pr.isProtected ? "🛡️ 是" : "否"} | ${escapeTableCell(pr.title)} |`,
      );
    }
    lines.push("");
  }

  // Section 4: System Health & Benchmark Snapshot
  lines.push("## 📊 4. 系统健康度、背压状态与最近一次 Benchmark 体检");
  lines.push("");
  lines.push("| 控制面指标 | 当前值 | 上限/阈值 | 状态 |");
  lines.push("|---|---|---|---|");
  lines.push(
    `| Open Draft PR 积压 | ${health.openDraftPrCount} | ${health.maxOpenDraftPrs} | ${health.draftBackpressureActive ? "🟠 已触发背压（暂停非 P0 新建 Draft PR）" : "🟢 正常"} |`,
  );
  lines.push(
    `| 未分诊 Open Issue 积压 | ${health.openUntriagedIssueCount} | ${health.maxOpenUntriagedIssues} | ${health.issueBackpressureActive ? "🟠 已触发背压（暂停非 P0 巡检新单）" : "🟢 正常"} |`,
  );
  lines.push(
    `| Open PR / Open Issue 总数 | ${health.totalOpenPrs} PR / ${health.totalOpenIssues} Issue | - | 信任作者白名单：\`${focus.config.trustedAuthors.join(", ")}\` |`,
  );
  lines.push(
    `| E2E Benchmark 自动触发阈值 | 每 ${focus.config.benchmarkPrThreshold} 个合入 PR | - | ${health.benchmarkLedger?.hasRuns ? `最近裁决：\`${health.benchmarkLedger.verdict}\`` : "尚未建立首次 live 基线"} |`,
  );
  lines.push("");

  if (focus.focusPriorities.length > 0) {
    lines.push("### 当前生效主线（来自 `docs/CURRENT_FOCUS.md`）");
    lines.push("");
    for (const item of focus.focusPriorities) {
      lines.push(`- ${item}`);
    }
    lines.push("");
  }

  if (health.benchmarkLedger?.hasRuns) {
    const ledger = health.benchmarkLedger;
    lines.push(
      `### 最近一次 E2E Benchmark 体检摘要（[账本 #${ledger.issueNumber}](${ledger.url})）`,
    );
    lines.push("");
    lines.push(
      `- **Verdict**: \`${ledger.verdict}\` | **Run ID**: \`${ledger.runId ?? "-"}\` | **更新时间**: \`${ledger.updatedAt ?? "-"}\``,
    );
    if (ledger.summaryLines.length > 0) {
      lines.push("");
      for (const line of ledger.summaryLines) {
        lines.push(line);
      }
    }
    lines.push("");
  } else {
    lines.push(
      "> **Benchmark 提示**：当前尚未记录首次实时 LLM 基线。Benchmark PR 合入后，运行 `pnpm bench:auto -- --mode live --tier fast --force --publish-github` 即可建立首个基线账本。",
    );
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
