import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "../lib/tasks.mjs";
import { collectArborSqliteTelemetry } from "../lib/telemetry.mjs";

const ARBOR_DIST_ROOT = process.env.BENCH_ARBOR_ROOT
  ? resolve(process.env.BENCH_ARBOR_ROOT)
  : REPO_ROOT;

const uuidv7 = () => {
  const bytes = randomBytes(16);
  const now = BigInt(Date.now());
  bytes[0] = Number((now >> 40n) & 0xffn);
  bytes[1] = Number((now >> 32n) & 0xffn);
  bytes[2] = Number((now >> 24n) & 0xffn);
  bytes[3] = Number((now >> 16n) & 0xffn);
  bytes[4] = Number((now >> 8n) & 0xffn);
  bytes[5] = Number(now & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const allocateFreePort = () =>
  new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        rejectPort(new Error("Failed to allocate loopback port"));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });

const resolveSandboxAuthorityDir = () => {
  const candidates = [
    process.env.ARBOR_SANDBOX_AUTHORITY_DIR,
    join(homedir(), ".local/share/Arbor/sandbox-authority"),
    join(homedir(), ".local/share/arbor/sandbox-authority"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, "authority-bundle.json"))) {
      return resolve(dir);
    }
  }
  throw new Error(
    `Qualified Linux sandbox authority not found (checked: ${candidates.join(", ")}). Run "arbor sandbox setup" first.`,
  );
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const apiRequest = async (baseUrl, token, path, body) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, ok: res.ok, parsed };
};

const fetchView = async (baseUrl, token, view, request) => {
  const res = await apiRequest(baseUrl, token, `/views/${view}`, request);
  if (!res.ok || res.parsed?.ok !== true) return null;
  const body = res.parsed.body;
  if (
    body &&
    typeof body === "object" &&
    "value" in body &&
    typeof body.watermark === "number"
  ) {
    return body.value;
  }
  return body ?? null;
};

const submitCommand = async (
  baseUrl,
  token,
  { commandType, projectId, payload },
) => {
  const envelope = {
    commandType,
    commandId: `cmd_${uuidv7()}`,
    projectId,
    actor: "user:local",
    issuedAt: new Date().toISOString(),
    payload,
  };
  const res = await apiRequest(baseUrl, token, "/commands", envelope);
  if (!res.ok || res.parsed?.ok === false) {
    throw new Error(
      `Arbor command ${commandType} failed (HTTP ${res.status}): ${JSON.stringify(res.parsed).slice(0, 600)}`,
    );
  }
  const receipt = res.parsed?.body ?? res.parsed;
  if (receipt?.resolution === "TerminalRejected") {
    throw new Error(
      `Arbor command ${commandType} rejected: ${receipt.rejection ?? ""} ${receipt.rejectionReason ?? ""}`,
    );
  }
  return receipt;
};

const startSseObserver = (
  baseUrl,
  token,
  messageId,
  sseLogPath,
  abortSignal,
) => {
  const state = {
    settled: false,
    interrupted: false,
    toolStarts: 0,
    toolFinishes: 0,
    events: 0,
    lastEventAt: Date.now(),
    lastEventType: null,
  };

  const logStream = createWriteStream(sseLogPath, { flags: "a" });
  const donePromise = (async () => {
    try {
      const res = await fetch(
        `${baseUrl}/conversation-progress/${encodeURIComponent(messageId)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: abortSignal,
        },
      );
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          logStream.write(`${raw}\n`);
          try {
            const ev = JSON.parse(raw);
            state.events += 1;
            state.lastEventAt = Date.now();
            state.lastEventType = ev.type ?? null;
            if (ev.type === "tool-started") state.toolStarts += 1;
            if (ev.type === "tool-finished") state.toolFinishes += 1;
            if (ev.type === "settled") state.settled = true;
            if (ev.type === "interrupted") state.interrupted = true;
          } catch {
            // ignore malformed frame
          }
        }
      }
    } catch {
      // stream aborted on timeout/shutdown
    } finally {
      logStream.end();
    }
  })();

  return { state, donePromise };
};

const TERMINAL_ATTENTION_CODES = new Set([
  "TerminalProviderFailure",
  "TerminalProviderFailureIntegrity",
  "ProcessExecutionUnavailable",
  "SandboxProviderUnavailable",
  "Deadlock",
  "ConversationNeedsAttention",
]);

export const arborAdapter = {
  name: "arbor",
  version: () => "arbor-local-dist",

  async run({ task, repoDir, trialDir, prompt, provider, timeoutSec }) {
    const startMs = Date.now();
    const daemonEntry = resolve(
      ARBOR_DIST_ROOT,
      "apps/single-workspace/dist/main.js",
    );
    if (!existsSync(daemonEntry)) {
      throw new Error(
        `Arbor dist entrypoint not built: ${daemonEntry}. Run "pnpm build" first.`,
      );
    }

    const authorityDir = resolveSandboxAuthorityDir();
    const runtimeRoot = join(trialDir, "arbor-runtime");
    const dataDir = join(runtimeRoot, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const dbPath = join(dataDir, "arbor.db");
    const blobDir = join(dataDir, "blobs");
    const { migrateUserDatabase } = await import(
      pathToFileURL(
        resolve(
          ARBOR_DIST_ROOT,
          "apps/single-workspace/dist/maintenance/user-db-migrator.js",
        ),
      ).href
    );
    await migrateUserDatabase({
      databaseFile: dbPath,
      blobDir,
      reportDatabaseFile: `${dbPath}.initialization-report.db`,
      targetReleaseVersion: "1.0.0",
    });

    const secretFile = join(runtimeRoot, "provider.secret");
    writeFileSync(secretFile, `${provider.apiKey}\n`, { mode: 0o600 });

    const useAnthropic = provider.protocolFamily === "anthropic-messages";
    const useGemini = provider.protocolFamily === "gemini-generate-content";
    const protocolFamily = useAnthropic
      ? "anthropic-messages"
      : useGemini
        ? "gemini-generate-content"
        : "openai-responses";
    const modelRef = useAnthropic
      ? "model-anthropic"
      : useGemini
        ? "model-gemini"
        : "model-openai-responses";
    const arborEndpoint = useAnthropic
      ? provider.anthropicBaseUrl
      : useGemini
        ? (provider.geminiBaseUrl ?? provider.rawEndpoint)
        : provider.responsesUrl;
    const deploymentId = "dep-bench-unified";
    const arborConfigPath = join(runtimeRoot, "arbor.config.json");
    const deployment = {
      deploymentId,
      protocolFamily,
      modelRef,
      endpoint: arborEndpoint,
      wireModelName: provider.model,
      secret: { kind: "file", ref: secretFile },
      executionPolicyOverrides: { connectTimeoutMs: 45_000 },
    };
    const arborConfig = {
      runtime: {
        processExecutionMode: {
          version: 1,
          processExecutionMode: "NativeOsSupportedOnly",
        },
      },
      provider: deployment,
      deployments: [deployment],
      defaultDeploymentId: deploymentId,
    };
    writeFileSync(arborConfigPath, JSON.stringify(arborConfig, null, 2), {
      mode: 0o600,
    });

    const port = await allocateFreePort();
    const token = randomUUID();
    const baseUrl = `http://127.0.0.1:${port}`;
    const daemonLogPath = join(trialDir, "arbor-daemon.log");
    const daemonLog = createWriteStream(daemonLogPath, { flags: "w" });

    const child = spawn(process.execPath, [daemonEntry], {
      cwd: ARBOR_DIST_ROOT,
      env: {
        ...process.env,
        ARBOR_DATA_DIR: dataDir,
        ARBOR_DB: dbPath,
        ARBOR_BLOB_DIR: blobDir,
        ARBOR_CONFIG: arborConfigPath,
        ARBOR_SANDBOX_AUTHORITY_DIR: authorityDir,
        ARBOR_HTTP_HOST: "127.0.0.1",
        ARBOR_HTTP_PORT: String(port),
        ARBOR_AUTH_TOKENS: `${token}=user:local`,
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(daemonLog);
    child.stderr.pipe(daemonLog);

    let childExitCode = null;
    child.on("exit", (code) => {
      childExitCode = code;
    });

    const sseAbort = new AbortController();
    let timedOut = false;
    let status = "ok";
    let errorMessage = null;
    let usage = { totalTokens: null, turns: null };
    const extra = {
      sandboxMode: null,
      arborWorkId: null,
      arborWorkStatus: null,
      arborVerificationVerdict: undefined,
      arborAttentionSources: [],
      sseToolStarts: 0,
      sseToolFinishes: 0,
      transientPollErrors: 0,
    };

    try {
      // 1. Wait for daemon readiness (allow up to 120s under high host load)
      const healthDeadline = Date.now() + 120_000;
      let healthy = false;
      while (Date.now() < healthDeadline) {
        if (childExitCode !== null) {
          throw new Error(
            `Arbor daemon exited prematurely with code ${childExitCode} (see ${daemonLogPath})`,
          );
        }
        try {
          const h = await apiRequest(baseUrl, token, "/api/v1/health");
          if (h.ok) {
            healthy = true;
            break;
          }
          if (
            h.status === 503 &&
            h.parsed?.body?.modelSetup?.configured === false
          ) {
            throw new Error(
              `Arbor rejected provider config (modelSetup.configured=false; endpoint=${arborEndpoint})`,
            );
          }
        } catch (err) {
          if (
            err instanceof Error &&
            err.message.startsWith("Arbor rejected provider config")
          ) {
            throw err;
          }
          // retry
        }
        await sleep(400);
      }
      if (!healthy) {
        throw new Error(`Arbor daemon failed health check within 120s`);
      }

      // Verify sandbox is genuinely qualified (fail-closed)
      const envRes = await apiRequest(baseUrl, token, "/api/v1/environment");
      extra.sandboxMode =
        envRes.parsed?.body?.processExecutionMode ??
        envRes.parsed?.body?.sandbox?.status ??
        "unknown";
      if (extra.sandboxMode !== "NativeOsSupportedOnly") {
        throw new Error(
          `Arbor sandbox not qualified for benchmark (mode=${extra.sandboxMode}; authorityDir=${authorityDir})`,
        );
      }

      // 2. Prepare directory and create project
      const prep = await apiRequest(baseUrl, token, "/project-directories", {
        path: repoDir,
        create: false,
      });
      if (!prep.ok || !prep.parsed?.ok || !prep.parsed?.body?.selection) {
        throw new Error(
          `Arbor prepareProjectDirectory failed: ${JSON.stringify(prep.parsed).slice(0, 500)}`,
        );
      }
      const selection = prep.parsed.body.selection;
      const projectId = `prj_${uuidv7()}`;
      const rootWorkspaceId = `ws_${uuidv7()}`;
      const sessionId = `ses_${uuidv7()}`;
      const projectName = `bench-${task.instanceId.slice(0, 32)}`;

      await submitCommand(baseUrl, token, {
        commandType: "CreateProject",
        projectId,
        payload: {
          name: projectName,
          revision: 0,
          projectPolicy: {},
          projectPolicyRevision: 0,
          defaultConfiguration: {},
          environmentRef: "local",
          rootWorkspaceId,
          primarySession: { sessionId, contextEpoch: 0 },
          rootWorkspace: {
            name: projectName,
            responsibilityDefinition: {
              purpose: projectName,
              ownedResponsibilities: [],
              obligations: [],
              includes: [],
              excludes: [],
              interfaces: [],
            },
            responsibilityRevision: 0,
            resourceSelection: selection,
            agentBinding: {
              _tag: "ResponsibilityBoundAgentBinding",
              workspaceId: rootWorkspaceId,
            },
            workspacePolicy: {},
            workspacePolicyRevision: 0,
            revision: 0,
          },
        },
      });

      // 3. Switch workspace permission mode to Bypass for unattended benchmark rollout
      await submitCommand(baseUrl, token, {
        commandType: "SetWorkspacePermissionMode",
        projectId,
        payload: {
          workspaceId: rootWorkspaceId,
          permissionMode: "Bypass",
          reason: "Automated benchmark evaluation",
        },
      });

      // 4. Submit benchmark prompt, then attach SSE progress stream
      const messageId = `msg_${uuidv7()}`;
      await submitCommand(baseUrl, token, {
        commandType: "SubmitHumanMessage",
        projectId,
        payload: {
          messageId,
          targetWorkspaceId: rootWorkspaceId,
          bodyRef: prompt,
          reasoningEffort: provider.reasoningEffort,
        },
      });

      const sseObserver = startSseObserver(
        baseUrl,
        token,
        messageId,
        join(trialDir, "arbor-sse.jsonl"),
        sseAbort.signal,
      );

      // 5. Poll until conversation + Work + Independent Verification settle
      const deadline = startMs + timeoutSec * 1000;
      let idleSince = null;
      let sawWork = false;
      let sawVerificationStartOrVerdict = false;
      let consecutivePollErrors = 0;

      while (Date.now() < deadline) {
        if (childExitCode !== null) {
          throw new Error(
            `Arbor daemon crashed mid-run (exit ${childExitCode})`,
          );
        }
        await sleep(2500);

        let wsDetail;
        let attentionView;
        let usageView;
        let transcriptView;
        try {
          [wsDetail, attentionView, usageView, transcriptView] =
            await Promise.all([
              fetchView(baseUrl, token, "workspace-detail", {
                workspaceId: rootWorkspaceId,
              }),
              fetchView(baseUrl, token, "attention", { projectId }),
              fetchView(baseUrl, token, "usage", {
                projectId,
                groupBy: "workspace",
              }),
              fetchView(baseUrl, token, "transcript", {
                workspaceId: rootWorkspaceId,
                limit: 50,
                conversationOnly: true,
              }),
            ]);
          consecutivePollErrors = 0;
        } catch (pollErr) {
          consecutivePollErrors += 1;
          extra.transientPollErrors += 1;
          if (childExitCode !== null || consecutivePollErrors >= 6) {
            throw pollErr;
          }
          continue;
        }

        const currentWork = wsDetail?.currentWork;
        const activeExec =
          currentWork?.activeExecution ?? wsDetail?.executionSummary;
        const verification = wsDetail?.verification;
        const pendingWorks = wsDetail?.pendingWorks ?? [];
        const attentionRows = attentionView?.rows ?? [];
        const transcriptEntries = transcriptView?.entries ?? [];

        const matchingHuman = transcriptEntries.find(
          (e) =>
            e?.kind === "HumanConversationTurn" && e.messageId === messageId,
        );
        const matchingAssistant = transcriptEntries.find(
          (e) =>
            e?.kind === "AssistantConversationTurn" &&
            e.messageId === messageId,
        );
        const humanResponseState = matchingHuman?.responseStatus?.state;
        const canonicalConvDone =
          Boolean(matchingAssistant) ||
          humanResponseState === "Answered" ||
          humanResponseState === "Cancelled" ||
          humanResponseState === "NeedsAttention";

        if (Array.isArray(matchingAssistant?.trace?.toolCalls)) {
          extra.toolCalls = matchingAssistant.trace.toolCalls.length;
        }

        if (currentWork?.workId) {
          sawWork = true;
          extra.arborWorkId = currentWork.workId;
          extra.arborWorkStatus = currentWork.status ?? null;
        }
        if (verification?.verdict) {
          sawVerificationStartOrVerdict = true;
          extra.arborVerificationVerdict = verification.verdict;
        }

        const blockingAttentions = attentionRows.filter((row) =>
          TERMINAL_ATTENTION_CODES.has(row.source),
        );
        extra.arborAttentionSources = attentionRows.map((r) => r.source);
        extra.arborAttentionDiagnostics = attentionRows
          .map((r) => r.safeDiagnostic ?? r.failureCode ?? r.source)
          .filter(Boolean);

        if (usageView?.rows?.length) {
          const totalTokens = usageView.rows.reduce(
            (sum, row) =>
              sum + (typeof row.tokens === "number" ? row.tokens : 0),
            0,
          );
          const totalTurns = usageView.rows.reduce(
            (sum, row) => sum + (typeof row.turns === "number" ? row.turns : 0),
            0,
          );
          usage = { totalTokens, turns: totalTurns };
        }

        const convDone =
          canonicalConvDone ||
          sseObserver.state.settled ||
          sseObserver.state.interrupted;
        const hasRunningExec = Boolean(activeExec);

        // Determine if Arbor has reached a genuine resting state
        let readyToSettle = false;
        if (
          blockingAttentions.length > 0 &&
          (!hasRunningExec || sseObserver.state.settled)
        ) {
          readyToSettle = true;
        } else if (convDone && !hasRunningExec && pendingWorks.length === 0) {
          if (!sawWork) {
            // Pure conversation path (no Work created)
            readyToSettle = true;
          } else if (
            currentWork?.status === "Completed" ||
            currentWork?.status === "Cancelled" ||
            sawVerificationStartOrVerdict
          ) {
            readyToSettle = true;
          } else {
            // Work exists, no activeExecution yet — allow scheduler/verification debounce
            readyToSettle =
              idleSince !== null && Date.now() - idleSince >= 15_000;
          }
        }

        if (hasRunningExec) {
          idleSince = null;
        } else if (idleSince === null && convDone) {
          idleSince = Date.now();
        }

        if (readyToSettle) {
          // Require 6s continuous idle to avoid cutting off Producer -> Verifier handoff
          if (idleSince === null) {
            idleSince = Date.now();
          } else if (Date.now() - idleSince >= 6000) {
            break;
          }
        }
      }

      if (Date.now() >= deadline) {
        timedOut = true;
        status = "timeout";
      }

      extra.sseToolStarts = sseObserver.state.toolStarts;
      extra.sseToolFinishes = sseObserver.state.toolFinishes;

      let finalTranscriptEntryCount = 0;
      try {
        const finalTranscript = await fetchView(baseUrl, token, "transcript", {
          workspaceId: rootWorkspaceId,
          limit: 50,
          conversationOnly: true,
        });
        if (Array.isArray(finalTranscript?.entries)) {
          finalTranscriptEntryCount = finalTranscript.entries.length;
        }
      } catch {
        // best-effort count; full transcript remains persisted in arbor-data/arbor.db
      }
      const safeFinalSummary = {
        timedOut: Boolean(timedOut),
        sawWork: Boolean(sawWork),
        sawVerification: Boolean(sawVerificationStartOrVerdict),
        sseToolStarts: Number(sseObserver.state.toolStarts) || 0,
        sseToolFinishes: Number(sseObserver.state.toolFinishes) || 0,
        toolCalls: Number(extra.toolCalls) || 0,
        transcriptEntryCount: Number(finalTranscriptEntryCount) || 0,
        attentionCount: Array.isArray(extra.arborAttentionSources)
          ? extra.arborAttentionSources.length
          : 0,
        totalTokens: Number(usage?.totalTokens) || 0,
        turns: Number(usage?.turns) || 0,
      };
      writeFileSync(
        join(trialDir, "arbor-final-state.json"),
        JSON.stringify(safeFinalSummary, null, 2),
        "utf8",
      );
    } catch (error) {
      status = "error";
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      sseAbort.abort();
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => child.once("exit", r)),
          sleep(5000),
        ]);
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }
      daemonLog.end();
      rmSync(secretFile, { force: true });
    }

    let telemetry = null;
    try {
      telemetry = collectArborSqliteTelemetry(dbPath, {
        wireModelName: provider.model,
      });
      if (telemetry?.usage) {
        usage = {
          ...usage,
          ...telemetry.usage,
          totalTokens:
            telemetry.usage.totalTokens > 0
              ? telemetry.usage.totalTokens
              : usage.totalTokens,
          turns:
            telemetry.usage.turns > 0 ? telemetry.usage.turns : usage.turns,
        };
      }
    } catch {
      // Best-effort read-only telemetry extraction
    }

    return {
      status,
      timedOut,
      durationMs: Date.now() - startMs,
      usage,
      telemetry,
      extra,
      error: errorMessage,
    };
  },
};
