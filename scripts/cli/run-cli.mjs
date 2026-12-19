import { EXIT_CODES } from "./cli-parser.mjs";
import {
  createDaemonApiClient,
  newUuidV7,
  resolveCliAuthToken,
} from "./daemon-api-client.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readPromptFromStdin = async (stdinStream) => {
  if (!stdinStream || stdinStream.isTTY) return "";
  const chunks = [];
  for await (const chunk of stdinStream) {
    chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  }
  return chunks.join("").trim();
};

const extractTranscriptOutcome = (entries, messageId) => {
  const list = Array.isArray(entries) ? entries : [];
  const humanTurn = list.find(
    (entry) =>
      entry?.kind === "HumanConversationTurn" && entry?.messageId === messageId,
  );
  const assistantTurn = [...list]
    .reverse()
    .find(
      (entry) =>
        entry?.kind === "AssistantConversationTurn" &&
        entry?.messageId === messageId,
    );
  return {
    responseStatus: humanTurn?.responseStatus ?? null,
    assistantTurn: assistantTurn ?? null,
  };
};

const formatToolEventLine = (event) => {
  if (event.type === "tool-started") {
    const detail =
      event.summary ?? event.filePath ?? event.argumentsPreview ?? "";
    return `[tool] ${event.toolName}${detail ? ` — ${detail}` : ""}...\n`;
  }
  if (event.type === "tool-finished") {
    const mark = event.ok === false ? "FAIL" : "OK";
    const dur =
      typeof event.durationMs === "number" ? ` (${event.durationMs}ms)` : "";
    return `[tool] ${event.toolName} ${mark}${dur}\n`;
  }
  return null;
};

const collectFinalState = async ({
  client,
  projectId,
  workspaceId,
  messageId,
  deadlineMs,
  pollIntervalMs,
}) => {
  while (Date.now() < deadlineMs) {
    const [transcriptRes, attentionRes, inboxRes] = await Promise.all([
      client.queryView("transcript", {
        workspaceId,
        limit: 30,
        conversationOnly: true,
      }),
      client.queryView("attention", { projectId }),
      client.queryView("inbox-view", { workspaceId }),
    ]);

    const { responseStatus, assistantTurn } = extractTranscriptOutcome(
      transcriptRes.ok ? transcriptRes.value?.entries : [],
      messageId,
    );
    const openAttention =
      attentionRes.ok && Array.isArray(attentionRes.value?.rows)
        ? attentionRes.value.rows.filter(
            (r) =>
              r?.targetWorkspaceId === workspaceId ||
              r?.conversationAttention?.messageId === messageId,
          )
        : [];
    const pendingApprovals =
      inboxRes.ok && Array.isArray(inboxRes.value?.unconsumed)
        ? inboxRes.value.unconsumed.filter(
            (entry) => entry?.target?.kind === "ExecutableApproval",
          )
        : [];

    const state = responseStatus?.state ?? null;
    if (state === "Answered" || assistantTurn !== null) {
      return {
        status: "completed",
        responseStatus,
        assistantTurn,
        openAttention,
        pendingApprovals,
      };
    }
    if (state === "Cancelled") {
      return {
        status: "cancelled",
        responseStatus,
        assistantTurn,
        openAttention,
        pendingApprovals,
      };
    }
    if (state === "NeedsAttention" || pendingApprovals.length > 0) {
      return {
        status: "attention_required",
        responseStatus,
        assistantTurn,
        openAttention,
        pendingApprovals,
      };
    }
    await sleep(pollIntervalMs);
  }
  return {
    status: "timeout",
    responseStatus: null,
    assistantTurn: null,
    openAttention: [],
    pendingApprovals: [],
  };
};

const emitError = ({ json, stdout, stderr, code, error, extra = {} }) => {
  if (json) {
    stdout(`${JSON.stringify({ ok: false, code, error, ...extra })}\n`);
  } else {
    stderr(`${error}\n`);
  }
};

export const runHeadlessCli = async ({
  args = [],
  flags = {},
  runtimeContext,
  url,
  locale = "en",
  fetchImpl = globalThis.fetch,
  stdin = process.stdin,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  pollIntervalMs = 500,
}) => {
  let prompt =
    typeof flags.prompt === "string" && flags.prompt.trim().length > 0
      ? flags.prompt.trim()
      : args.join(" ").trim();
  if (prompt.length === 0) {
    prompt = await readPromptFromStdin(stdin);
  }
  if (prompt.length === 0) {
    const msg =
      locale === "zh-CN"
        ? "缺少任务提示词：请通过位置参数、--prompt 或 stdin 传入内容。"
        : "Missing prompt: pass a prompt argument, --prompt <text>, or pipe via stdin.";
    emitError({
      json: flags.json,
      stdout,
      stderr,
      code: "USAGE_ERROR",
      error: msg,
    });
    return EXIT_CODES.USAGE_ERROR;
  }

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
        ? `无法连接 Arbor 守护进程（${client.baseUrl}）：${health.error}。请先运行 arbor start。`
        : `Unable to reach Arbor daemon at ${client.baseUrl}: ${health.error}. Start it with "arbor start".`;
    emitError({
      json: flags.json,
      stdout,
      stderr,
      code: "DAEMON_UNREACHABLE",
      error: msg,
    });
    return EXIT_CODES.ENV_NOT_READY;
  }

  const target = await client.resolveTargetContext({
    projectSelector: flags.project,
    workspaceSelector: flags.workspace,
  });
  if (!target.ok) {
    emitError({
      json: flags.json,
      stdout,
      stderr,
      code: "TARGET_NOT_FOUND",
      error: target.error,
    });
    return target.unreachable
      ? EXIT_CODES.ENV_NOT_READY
      : EXIT_CODES.RUNTIME_ERROR;
  }

  const projectId = target.project.projectId;
  const workspaceId = target.workspace.workspaceId;

  if (typeof flags.mode === "string") {
    const modeRes = await client.setPermissionMode(workspaceId, flags.mode);
    if (!modeRes.ok) {
      emitError({
        json: flags.json,
        stdout,
        stderr,
        code: "MODE_UPDATE_FAILED",
        error: `Failed to switch permission mode to ${flags.mode}: ${modeRes.error}`,
      });
      return EXIT_CODES.RUNTIME_ERROR;
    }
  }

  const messageId = `msg_${newUuidV7()}`;
  const submitRes = await client.submitCommand(
    "SubmitHumanMessage",
    projectId,
    {
      messageId,
      targetWorkspaceId: workspaceId,
      bodyRef: prompt,
    },
  );
  if (!submitRes.ok) {
    emitError({
      json: flags.json,
      stdout,
      stderr,
      code: "SUBMIT_FAILED",
      error: `Failed to submit prompt: ${submitRes.error}`,
      extra: { projectId, workspaceId, messageId },
    });
    return EXIT_CODES.RUNTIME_ERROR;
  }

  if (flags.wait === false) {
    if (flags.json) {
      stdout(
        `${JSON.stringify({
          ok: true,
          status: "submitted",
          projectId,
          workspaceId,
          messageId,
          commandId: submitRes.commandId,
        })}\n`,
      );
    } else if (!flags.quiet) {
      stdout(`Submitted ${messageId} to workspace ${workspaceId}\n`);
    }
    return EXIT_CODES.SUCCESS;
  }

  const timeoutMs = Math.max(1, Number(flags.timeout ?? 300)) * 1000;
  const deadlineMs = Date.now() + timeoutMs;
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort(), timeoutMs);
  timeoutHandle.unref?.();

  let streamedText = "";
  const toolEvents = [];
  let wroteStreamedStdout = false;

  try {
    await client.streamConversationProgress(messageId, {
      signal: abortController.signal,
      onEvent: (event) => {
        if (event.type === "delta" && typeof event.text === "string") {
          streamedText += event.text;
          if (!flags.json && !flags.quiet) {
            stdout(event.text);
            wroteStreamedStdout = true;
          }
        } else if (
          event.type === "tool-started" ||
          event.type === "tool-finished"
        ) {
          toolEvents.push(event);
          if (!flags.json && !flags.quiet) {
            const line = formatToolEventLine(event);
            if (line !== null) stderr(line);
          }
        }
      },
    });
  } finally {
    clearTimeout(timeoutHandle);
  }

  const settled = await collectFinalState({
    client,
    projectId,
    workspaceId,
    messageId,
    deadlineMs,
    pollIntervalMs,
  });

  const finalBody =
    typeof settled.assistantTurn?.body === "string" &&
    settled.assistantTurn.body.length > 0
      ? settled.assistantTurn.body
      : streamedText;

  if (flags.json) {
    stdout(
      `${JSON.stringify({
        ok: settled.status === "completed",
        status: settled.status,
        projectId,
        workspaceId,
        messageId,
        commandId: submitRes.commandId,
        reply: finalBody,
        verificationVerdict:
          settled.assistantTurn?.verificationVerdict ??
          settled.responseStatus?.verificationVerdict ??
          null,
        toolEvents,
        openAttention: settled.openAttention,
        pendingApprovals: settled.pendingApprovals,
      })}\n`,
    );
  } else {
    if (wroteStreamedStdout) {
      if (!streamedText.endsWith("\n")) stdout("\n");
    } else if (finalBody.length > 0) {
      stdout(`${finalBody}${finalBody.endsWith("\n") ? "" : "\n"}`);
    }
    if (settled.status === "attention_required") {
      stderr(
        locale === "zh-CN"
          ? `任务暂停，需要人工关注/审批（待审批 ${settled.pendingApprovals.length} 项，需关注 ${settled.openAttention.length} 项）。\n`
          : `Run paused for human attention/approval (${settled.pendingApprovals.length} approval(s), ${settled.openAttention.length} attention row(s)).\n`,
      );
    } else if (settled.status === "timeout") {
      stderr(
        locale === "zh-CN"
          ? `等待任务结果超时（${Math.round(timeoutMs / 1000)}s）。\n`
          : `Timed out waiting for completion after ${Math.round(timeoutMs / 1000)}s.\n`,
      );
    }
  }

  if (settled.status === "completed") return EXIT_CODES.SUCCESS;
  if (settled.status === "attention_required") {
    return EXIT_CODES.ATTENTION_REQUIRED;
  }
  return EXIT_CODES.RUNTIME_ERROR;
};
