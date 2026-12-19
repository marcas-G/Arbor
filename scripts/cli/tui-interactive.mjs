import { createInterface } from "node:readline/promises";
import { EXIT_CODES } from "./cli-parser.mjs";
import {
  createDaemonApiClient,
  newUuidV7,
  resolveCliAuthToken,
} from "./daemon-api-client.mjs";
import { shouldUseColor } from "./i18n-cli.mjs";

const makeStyle = (colorEnabled) => ({
  bold: (s) => (colorEnabled ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s) => (colorEnabled ? `\x1b[2m${s}\x1b[0m` : s),
  cyan: (s) => (colorEnabled ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s) => (colorEnabled ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (colorEnabled ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s) => (colorEnabled ? `\x1b[31m${s}\x1b[0m` : s),
});

const MODE_MAP = new Map([
  ["plan", "Plan"],
  ["ask", "Ask"],
  ["bypass", "Bypass"],
]);

const formatHelpText = (style) =>
  [
    style.bold("Arbor TUI Commands:"),
    "  /help                        Show this command list",
    "  /mode [plan|ask|bypass]      Show or switch workspace permission mode",
    "  /workspaces                  List project workspaces",
    "  /switch <id|name>            Switch active workspace",
    "  /attention                   List open attention items & pending approvals",
    "  /approve <approvalId> [note] Approve a pending executable/control approval",
    "  /reject <approvalId> [note]  Reject a pending executable/control approval",
    "  /checkpoints                 List workspace turn checkpoints",
    "  /rewind <checkpointId>       Rewind workspace to a checkpoint",
    "  /git                         Show workspace git status",
    "  /diff                        Show workspace diff summary",
    "  /verify                      Trigger independent verification",
    "  /stop                        Stop active execution in current workspace",
    "  /quit                        Exit Arbor TUI",
  ].join("\n");

const handleModeCommand = async (state, arg, style) => {
  if (!arg) {
    const res = await state.client.getPermissionMode(state.workspaceId);
    if (!res.ok) return style.red(`Failed to read mode: ${res.error}`);
    const mode = res.body?.permissionMode ?? state.permissionMode;
    state.permissionMode = mode;
    return `Current permission mode: ${style.cyan(mode)}`;
  }
  const normalized = MODE_MAP.get(arg.trim().toLowerCase());
  if (!normalized) {
    return style.yellow("Usage: /mode <plan|ask|bypass>");
  }
  const res = await state.client.setPermissionMode(
    state.workspaceId,
    normalized,
  );
  if (!res.ok) return style.red(`Failed to set mode: ${res.error}`);
  state.permissionMode = res.body?.permissionMode ?? normalized;
  return style.green(`Permission mode updated to ${state.permissionMode}`);
};

const handleWorkspacesCommand = async (state, style) => {
  const tree = await state.client.queryView("responsibility-tree", {
    projectId: state.projectId,
  });
  if (!tree.ok) return style.red(`Failed to list workspaces: ${tree.error}`);
  const nodes = Array.isArray(tree.value?.nodes) ? tree.value.nodes : [];
  state.nodes = nodes;
  if (nodes.length === 0) return style.dim("No workspaces found.");
  return nodes
    .map((n) => {
      const marker = n.workspaceId === state.workspaceId ? "*" : " ";
      const status = n.isExecuting ? "Running" : (n.status ?? "Idle");
      return `${marker} ${style.cyan(n.workspaceId)}  ${n.name}  [${status}]`;
    })
    .join("\n");
};

const handleSwitchCommand = async (state, selector, style) => {
  if (!selector) return style.yellow("Usage: /switch <workspaceId|name>");
  const tree = await state.client.queryView("responsibility-tree", {
    projectId: state.projectId,
  });
  const nodes =
    tree.ok && Array.isArray(tree.value?.nodes)
      ? tree.value.nodes
      : state.nodes;
  state.nodes = nodes;
  const needle = selector.trim().toLowerCase();
  const match =
    nodes.find((n) => n.workspaceId === selector.trim()) ??
    nodes.find((n) => String(n.name ?? "").toLowerCase() === needle) ??
    nodes.find((n) =>
      String(n.name ?? "")
        .toLowerCase()
        .includes(needle),
    );
  if (!match) return style.red(`Workspace not found: ${selector}`);
  state.workspaceId = match.workspaceId;
  state.workspaceName = match.name ?? match.workspaceId;
  const modeRes = await state.client.getPermissionMode(state.workspaceId);
  if (modeRes.ok && modeRes.body?.permissionMode) {
    state.permissionMode = modeRes.body.permissionMode;
  }
  return style.green(
    `Switched to ${state.workspaceName} (${state.workspaceId}) · mode=${state.permissionMode}`,
  );
};

const handleAttentionCommand = async (state, style) => {
  const [attRes, inboxRes] = await Promise.all([
    state.client.queryView("attention", { projectId: state.projectId }),
    state.client.queryView("inbox-view", { workspaceId: state.workspaceId }),
  ]);
  const rows =
    attRes.ok && Array.isArray(attRes.value?.rows) ? attRes.value.rows : [];
  const approvals =
    inboxRes.ok && Array.isArray(inboxRes.value?.unconsumed)
      ? inboxRes.value.unconsumed.filter(
          (entry) => entry?.target?.kind === "ExecutableApproval",
        )
      : [];
  const lines = [];
  if (approvals.length > 0) {
    lines.push(style.yellow(`Pending Approvals (${approvals.length}):`));
    for (const entry of approvals) {
      const t = entry.target;
      lines.push(
        `  ${style.cyan(t.approvalId)} (rev ${t.revision}) tool=${t.toolName} — ${entry.summary}`,
      );
    }
  }
  if (rows.length > 0) {
    lines.push(style.yellow(`Attention Items (${rows.length}):`));
    for (const row of rows) {
      lines.push(
        `  [${row.severity}] ${row.source} (${row.targetWorkspaceId}) — ${row.summaryRef}`,
      );
    }
  }
  if (lines.length === 0)
    return style.green("No pending attention or approvals.");
  return lines.join("\n");
};

const handleApprovalDecision = async (state, decision, rest, style) => {
  const parts = rest.trim().split(/\s+/u).filter(Boolean);
  const approvalId = parts[0];
  if (!approvalId) {
    return style.yellow(
      `Usage: /${decision === "Approve" ? "approve" : "reject"} <approvalId> [reason]`,
    );
  }
  const reason = parts.slice(1).join(" ") || null;
  const inboxRes = await state.client.queryView("inbox-view", {
    workspaceId: state.workspaceId,
  });
  const unconsumed =
    inboxRes.ok && Array.isArray(inboxRes.value?.unconsumed)
      ? inboxRes.value.unconsumed
      : [];
  const matched = unconsumed.find(
    (entry) => entry?.target?.approvalId === approvalId,
  );
  const expectedRevision = matched?.target?.revision ?? 0;
  const commandType =
    matched?.target?.kind === "ExecutableApproval" ||
    approvalId.startsWith("apv_")
      ? "ResolveExecutableApproval"
      : "ResolveControlApproval";
  const res = await state.client.submitCommand(commandType, state.projectId, {
    approvalId,
    expectedRevision,
    decision,
    reason,
  });
  if (!res.ok)
    return style.red(`Failed to ${decision.toLowerCase()}: ${res.error}`);
  return style.green(`${decision} submitted for ${approvalId}`);
};

const handleCheckpointsCommand = async (state, style) => {
  const res = await state.client.listCheckpoints(state.workspaceId);
  if (!res.ok) return style.red(`Failed to load checkpoints: ${res.error}`);
  const items = Array.isArray(res.body?.checkpoints)
    ? res.body.checkpoints
    : [];
  if (items.length === 0) return style.dim("No checkpoints recorded yet.");
  return items
    .slice(0, 15)
    .map(
      (cp) =>
        `  ${style.cyan(cp.checkpointId)}  ${cp.createdAt ?? ""}  ${cp.label ?? ""}`,
    )
    .join("\n");
};

const handleRewindCommand = async (state, checkpointId, style) => {
  if (!checkpointId) return style.yellow("Usage: /rewind <checkpointId>");
  const res = await state.client.rewindCheckpoint(
    state.workspaceId,
    checkpointId.trim(),
  );
  if (!res.ok) return style.red(`Rewind failed: ${res.error}`);
  return style.green(`Rewound workspace to checkpoint ${checkpointId.trim()}`);
};

const handleGitCommand = async (state, style) => {
  const res = await state.client.getGitStatus(state.workspaceId);
  if (!res.ok) return style.red(`Git status failed: ${res.error}`);
  const s = res.body ?? {};
  const lines = [
    `${style.bold("Branch:")} ${s.branch ?? "(detached)"} · clean=${String(s.clean ?? false)} · ahead=${s.ahead ?? 0} behind=${s.behind ?? 0}`,
  ];
  const entries = Array.isArray(s.entries) ? s.entries : [];
  for (const e of entries.slice(0, 20)) {
    lines.push(`  ${e.indexStatus ?? " "}${e.worktreeStatus ?? " "} ${e.path}`);
  }
  if (entries.length > 20) {
    lines.push(style.dim(`  ... and ${entries.length - 20} more files`));
  }
  return lines.join("\n");
};

const handleDiffCommand = async (state, style) => {
  const res = await state.client.getDiff(state.workspaceId);
  if (!res.ok) return style.red(`Diff failed: ${res.error}`);
  const files = Array.isArray(res.body?.files) ? res.body.files : [];
  if (files.length === 0) return style.dim("Working tree has no diff.");
  return files
    .slice(0, 25)
    .map(
      (f) =>
        `  ${f.status ?? "M"} ${f.path} (+${f.additions ?? 0} -${f.deletions ?? 0})`,
    )
    .join("\n");
};

const handleVerifyCommand = async (state, style) => {
  const res = await state.client.triggerVerify(state.workspaceId);
  if (!res.ok) return style.red(`Verify failed: ${res.error}`);
  return style.green(
    `Verification triggered${res.body?.verificationId ? `: ${res.body.verificationId}` : ""}`,
  );
};

const handleStopCommand = async (state, style) => {
  const detail = await state.client.queryView("workspace-detail", {
    workspaceId: state.workspaceId,
  });
  const activeExecutionId = detail.ok
    ? (detail.value?.activeMainExecution?.executionId ??
      detail.value?.currentWork?.activeExecution?.executionId ??
      null)
    : null;
  if (!activeExecutionId) {
    return style.dim("No active execution running in this workspace.");
  }
  const res = await state.client.submitCommand(
    "StopExecution",
    state.projectId,
    {
      executionId: activeExecutionId,
    },
  );
  if (!res.ok) return style.red(`Stop failed: ${res.error}`);
  return style.yellow(`Stop requested for execution ${activeExecutionId}`);
};

const sendStreamingChatTurn = async (state, text, { style, write }) => {
  const messageId = `msg_${newUuidV7()}`;
  const sub = await state.client.submitCommand(
    "SubmitHumanMessage",
    state.projectId,
    {
      messageId,
      targetWorkspaceId: state.workspaceId,
      bodyRef: text,
    },
  );
  if (!sub.ok) {
    write(`${style.red(`Send failed: ${sub.error}`)}\n`);
    return;
  }
  let streamed = "";
  const streamRes = await state.client.streamConversationProgress(messageId, {
    onEvent: (event) => {
      if (event.type === "delta" && typeof event.text === "string") {
        streamed += event.text;
        write(event.text);
      } else if (event.type === "tool-started") {
        write(style.dim(`\n[tool] ${event.toolName}...\n`));
      } else if (event.type === "tool-finished") {
        const tag = event.ok === false ? style.red("FAIL") : style.green("OK");
        write(`${style.dim(`[tool] ${event.toolName} `)}${tag}\n`);
      }
    },
  });
  if (streamed.length > 0) {
    if (!streamed.endsWith("\n")) write("\n");
    return;
  }
  if (!streamRes.ok) {
    const tr = await state.client.queryView("transcript", {
      workspaceId: state.workspaceId,
      limit: 10,
      conversationOnly: true,
    });
    const entries =
      tr.ok && Array.isArray(tr.value?.entries) ? tr.value.entries : [];
    const reply = [...entries]
      .reverse()
      .find(
        (e) =>
          e?.kind === "AssistantConversationTurn" && e?.messageId === messageId,
      );
    if (reply?.body) {
      write(`${reply.body}\n`);
    } else {
      write(`${style.dim(`Submitted ${messageId}`)}\n`);
    }
  }
};

export const createTuiCommandExecutor = ({
  client,
  projectId,
  projectName,
  workspaceId,
  workspaceName,
  permissionMode = "Ask",
  nodes = [],
  color = false,
  write = (s) => process.stdout.write(s),
}) => {
  const style = makeStyle(color);
  const state = {
    client,
    projectId,
    projectName: projectName ?? projectId,
    workspaceId,
    workspaceName: workspaceName ?? workspaceId,
    permissionMode,
    nodes,
  };

  const executeLine = async (rawLine) => {
    const line = String(rawLine ?? "").trim();
    if (line.length === 0) return { quit: false, output: "" };
    if (!line.startsWith("/")) {
      await sendStreamingChatTurn(state, line, { style, write });
      return { quit: false, output: "" };
    }
    const spaceIdx = line.indexOf(" ");
    const cmd = (spaceIdx < 0 ? line : line.slice(0, spaceIdx)).toLowerCase();
    const rest = spaceIdx < 0 ? "" : line.slice(spaceIdx + 1).trim();

    if (cmd === "/quit" || cmd === "/exit") {
      return { quit: true, output: style.dim("Goodbye.") };
    }
    if (cmd === "/help") return { quit: false, output: formatHelpText(style) };
    if (cmd === "/mode") {
      return {
        quit: false,
        output: await handleModeCommand(state, rest, style),
      };
    }
    if (cmd === "/workspaces") {
      return {
        quit: false,
        output: await handleWorkspacesCommand(state, style),
      };
    }
    if (cmd === "/switch") {
      return {
        quit: false,
        output: await handleSwitchCommand(state, rest, style),
      };
    }
    if (cmd === "/attention") {
      return {
        quit: false,
        output: await handleAttentionCommand(state, style),
      };
    }
    if (cmd === "/approve") {
      return {
        quit: false,
        output: await handleApprovalDecision(state, "Approve", rest, style),
      };
    }
    if (cmd === "/reject") {
      return {
        quit: false,
        output: await handleApprovalDecision(state, "Reject", rest, style),
      };
    }
    if (cmd === "/checkpoints") {
      return {
        quit: false,
        output: await handleCheckpointsCommand(state, style),
      };
    }
    if (cmd === "/rewind") {
      return {
        quit: false,
        output: await handleRewindCommand(state, rest, style),
      };
    }
    if (cmd === "/git") {
      return { quit: false, output: await handleGitCommand(state, style) };
    }
    if (cmd === "/diff") {
      return { quit: false, output: await handleDiffCommand(state, style) };
    }
    if (cmd === "/verify") {
      return { quit: false, output: await handleVerifyCommand(state, style) };
    }
    if (cmd === "/stop") {
      return { quit: false, output: await handleStopCommand(state, style) };
    }
    return {
      quit: false,
      output: style.yellow(`Unknown command: ${cmd}. Type /help for options.`),
    };
  };

  return { state, executeLine };
};

export const runInteractiveTui = async ({
  flags = {},
  runtimeContext,
  url,
  locale = "en",
  fetchImpl = globalThis.fetch,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
}) => {
  const baseUrl = flags.url ?? url ?? "http://127.0.0.1:8787";
  const token = resolveCliAuthToken({
    explicitToken: flags.token,
    dataDir: runtimeContext?.dataDir,
  });
  const client = createDaemonApiClient({
    baseUrl,
    token,
    actor: flags.actor ?? "user:local",
    fetchImpl,
  });

  const health = await client.checkHealth();
  if (!health.ok && health.unreachable) {
    const msg =
      locale === "zh-CN"
        ? `无法连接 Arbor 守护进程（${client.baseUrl}）：${health.error}。请先运行 arbor start。\n`
        : `Unable to reach Arbor daemon at ${client.baseUrl}: ${health.error}. Start it with "arbor start".\n`;
    stderr.write(msg);
    return EXIT_CODES.ENV_NOT_READY;
  }

  const target = await client.resolveTargetContext({
    projectSelector: flags.project,
    workspaceSelector: flags.workspace,
  });
  if (!target.ok) {
    stderr.write(`${target.error}\n`);
    return EXIT_CODES.RUNTIME_ERROR;
  }

  let permissionMode = "Ask";
  if (typeof flags.mode === "string") {
    const updated = await client.setPermissionMode(
      target.workspace.workspaceId,
      flags.mode,
    );
    if (updated.ok && updated.body?.permissionMode) {
      permissionMode = updated.body.permissionMode;
    }
  } else {
    const current = await client.getPermissionMode(
      target.workspace.workspaceId,
    );
    if (current.ok && current.body?.permissionMode) {
      permissionMode = current.body.permissionMode;
    }
  }

  const color = shouldUseColor(stdout);
  const style = makeStyle(color);
  const executor = createTuiCommandExecutor({
    client,
    projectId: target.project.projectId,
    projectName: target.project.name,
    workspaceId: target.workspace.workspaceId,
    workspaceName: target.workspace.name ?? target.workspace.workspaceId,
    permissionMode,
    nodes: target.nodes,
    color,
    write: (s) => stdout.write(s),
  });

  stdout.write(
    `${style.bold("Arbor TUI")} ${style.dim("·")} ${style.cyan(executor.state.projectName)} / ${style.cyan(executor.state.workspaceName)} ${style.dim("·")} mode=${style.green(executor.state.permissionMode)} ${style.dim(`(${client.baseUrl})`)}\n`,
  );
  stdout.write(
    `${style.dim("Type a message to chat, or /help for commands, /quit to exit.")}\n`,
  );

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      let line;
      try {
        line = await rl.question(
          `${style.cyan(executor.state.workspaceName)} [${executor.state.permissionMode}]> `,
        );
      } catch {
        break;
      }
      const res = await executor.executeLine(line);
      if (res.output) stdout.write(`${res.output}\n`);
      if (res.quit) break;
    }
  } finally {
    rl.close();
  }
  return EXIT_CODES.SUCCESS;
};
