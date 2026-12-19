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
import { REPO_ROOT } from "../../lib/tasks.mjs";
import { collectArborSqliteTelemetry } from "../../lib/telemetry.mjs";

const ARBOR_DIST_ROOT = process.env.BENCH_ARBOR_ROOT
  ? resolve(process.env.BENCH_ARBOR_ROOT)
  : REPO_ROOT;

export const uuidv7 = () => {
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

export const resolveSandboxAuthorityDir = () => {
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

const resolveArborDeploymentSpec = (provider, secretFile) => {
  const family = provider.protocolFamily ?? "openai-responses";
  if (family === "anthropic-messages") {
    return {
      protocolFamily: "anthropic-messages",
      modelRef: "model-anthropic",
      endpoint: provider.anthropicBaseUrl,
      wireModelName: provider.model,
      secret: { kind: "file", ref: secretFile },
    };
  }
  if (family === "gemini-generate-content") {
    return {
      protocolFamily: "gemini-generate-content",
      modelRef: "model-gemini",
      endpoint:
        provider.geminiBaseUrl ??
        provider.rawEndpoint ??
        "https://generativelanguage.googleapis.com/v1beta",
      wireModelName: provider.model,
      secret: { kind: "file", ref: secretFile },
    };
  }
  return {
    protocolFamily: "openai-responses",
    modelRef: "model-openai-responses",
    endpoint: provider.responsesUrl,
    wireModelName: provider.model,
    secret: { kind: "file", ref: secretFile },
  };
};

const TERMINAL_ATTENTION_CODES = new Set([
  "TerminalProviderFailure",
  "TerminalProviderFailureIntegrity",
  "ProcessExecutionUnavailable",
  "SandboxProviderUnavailable",
  "Deadlock",
  "ConversationNeedsAttention",
]);

/**
 * Production Arbor Daemon session controller supporting multi-turn rollouts,
 * manual Dreaming API triggers, child workspace inspection, and mid-session
 * SIGTERM restart recovery on the exact same isolated runtime context.
 */
export class ArborBenchmarkSession {
  constructor({
    trialDir,
    repoDir,
    projectName,
    provider,
    permissionMode = "Bypass",
  }) {
    this.trialDir = trialDir;
    this.repoDir = repoDir;
    this.projectName = projectName;
    this.provider = provider;
    this.permissionMode = permissionMode;

    this.runtimeRoot = join(trialDir, "arbor-runtime");
    this.dataDir = join(this.runtimeRoot, "data");
    this.dbPath = join(this.dataDir, "arbor.db");
    this.blobDir = join(this.dataDir, "blobs");
    this.arborConfigPath = join(this.runtimeRoot, "arbor.config.json");
    this.secretFile = join(this.runtimeRoot, "provider.secret");
    this.daemonLogPath = join(trialDir, "arbor-daemon.log");

    this.token = randomUUID();
    this.port = null;
    this.baseUrl = null;
    this.child = null;
    this.childExitCode = null;
    this.daemonLog = null;
    this.authorityDir = null;

    this.projectId = null;
    this.rootWorkspaceId = null;
    this.sessionId = null;
    this.sandboxMode = null;
    this.turnRecords = [];
  }

  async initializeDatabaseAndConfig() {
    const daemonEntry = resolve(
      ARBOR_DIST_ROOT,
      "apps/single-workspace/dist/main.js",
    );
    if (!existsSync(daemonEntry)) {
      throw new Error(
        `Arbor dist entrypoint not built: ${daemonEntry}. Run "pnpm build" first.`,
      );
    }
    this.daemonEntry = daemonEntry;
    this.authorityDir = resolveSandboxAuthorityDir();

    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const { migrateUserDatabase } = await import(
      pathToFileURL(
        resolve(
          ARBOR_DIST_ROOT,
          "apps/single-workspace/dist/maintenance/user-db-migrator.js",
        ),
      ).href
    );
    await migrateUserDatabase({
      databaseFile: this.dbPath,
      blobDir: this.blobDir,
      reportDatabaseFile: `${this.dbPath}.initialization-report.db`,
      targetReleaseVersion: "1.0.0",
    });

    writeFileSync(this.secretFile, `${this.provider.apiKey}\n`, {
      mode: 0o600,
    });
    const depSpec = resolveArborDeploymentSpec(this.provider, this.secretFile);
    const deploymentId = "dep-bench-e2e";
    const deployment = {
      deploymentId,
      ...depSpec,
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
    writeFileSync(this.arborConfigPath, JSON.stringify(arborConfig, null, 2), {
      mode: 0o600,
    });
  }

  async startDaemon() {
    this.port = await allocateFreePort();
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    this.childExitCode = null;
    this.daemonLog = createWriteStream(this.daemonLogPath, { flags: "a" });
    this.daemonLog.write(
      `\n--- [bench] spawning arbor daemon on port ${this.port} at ${new Date().toISOString()} ---\n`,
    );

    this.child = spawn(process.execPath, [this.daemonEntry], {
      cwd: ARBOR_DIST_ROOT,
      env: {
        ...process.env,
        ARBOR_DATA_DIR: this.dataDir,
        ARBOR_DB: this.dbPath,
        ARBOR_BLOB_DIR: this.blobDir,
        ARBOR_CONFIG: this.arborConfigPath,
        ARBOR_SANDBOX_AUTHORITY_DIR: this.authorityDir,
        ARBOR_HTTP_HOST: "127.0.0.1",
        ARBOR_HTTP_PORT: String(this.port),
        ARBOR_AUTH_TOKENS: `${this.token}=user:local`,
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child.stdout.pipe(this.daemonLog);
    this.child.stderr.pipe(this.daemonLog);
    this.child.on("exit", (code) => {
      this.childExitCode = code;
    });

    const healthDeadline = Date.now() + 120_000;
    let healthy = false;
    while (Date.now() < healthDeadline) {
      if (this.childExitCode !== null) {
        throw new Error(
          `Arbor daemon exited prematurely with code ${this.childExitCode} (see ${this.daemonLogPath})`,
        );
      }
      try {
        const h = await this.apiRequest("/api/v1/health");
        if (h.ok) {
          healthy = true;
          break;
        }
        if (
          h.status === 503 &&
          h.parsed?.body?.modelSetup?.configured === false
        ) {
          throw new Error(
            `Arbor rejected provider config (modelSetup.configured=false)`,
          );
        }
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith("Arbor rejected provider config")
        ) {
          throw err;
        }
      }
      await sleep(350);
    }
    if (!healthy) {
      throw new Error("Arbor daemon failed health check within 120s");
    }

    const envRes = await this.apiRequest("/api/v1/environment");
    this.sandboxMode =
      envRes.parsed?.body?.processExecutionMode ??
      envRes.parsed?.body?.sandbox?.status ??
      "unknown";
    if (this.sandboxMode !== "NativeOsSupportedOnly") {
      throw new Error(
        `Arbor sandbox not qualified (mode=${this.sandboxMode}; authorityDir=${this.authorityDir})`,
      );
    }
  }

  async stopDaemon() {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      this.child.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => this.child.once("exit", r)),
        sleep(6000),
      ]);
      if (this.child.exitCode === null) {
        this.child.kill("SIGKILL");
        await Promise.race([
          new Promise((r) => this.child.once("exit", r)),
          sleep(2000),
        ]);
      }
    }
    if (this.daemonLog) {
      this.daemonLog.end();
      this.daemonLog = null;
    }
    this.child = null;
  }

  async restartDaemon() {
    await this.stopDaemon();
    await this.startDaemon();
  }

  async apiRequest(path, body, methodOverride) {
    const method = methodOverride ?? (body === undefined ? "GET" : "POST");
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, ok: res.ok, parsed };
  }

  async fetchView(view, request) {
    const res = await this.apiRequest(`/views/${view}`, request);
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
  }

  async submitCommand({ commandType, projectId, payload }) {
    const envelope = {
      commandType,
      commandId: `cmd_${uuidv7()}`,
      projectId: projectId ?? this.projectId,
      actor: "user:local",
      issuedAt: new Date().toISOString(),
      payload,
    };
    const res = await this.apiRequest("/commands", envelope);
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
  }

  async bootstrapProject() {
    const prep = await this.apiRequest("/project-directories", {
      path: this.repoDir,
      create: false,
    });
    if (!prep.ok || !prep.parsed?.ok || !prep.parsed?.body?.selection) {
      throw new Error(
        `prepareProjectDirectory failed: ${JSON.stringify(prep.parsed).slice(0, 500)}`,
      );
    }
    const selection = prep.parsed.body.selection;
    this.projectId = `prj_${uuidv7()}`;
    this.rootWorkspaceId = `ws_${uuidv7()}`;
    this.sessionId = `ses_${uuidv7()}`;

    await this.submitCommand({
      commandType: "CreateProject",
      projectId: this.projectId,
      payload: {
        name: this.projectName,
        revision: 0,
        projectPolicy: {},
        projectPolicyRevision: 0,
        defaultConfiguration: {},
        environmentRef: "local",
        rootWorkspaceId: this.rootWorkspaceId,
        primarySession: { sessionId: this.sessionId, contextEpoch: 0 },
        rootWorkspace: {
          name: this.projectName,
          responsibilityDefinition: {
            purpose: this.projectName,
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
            workspaceId: this.rootWorkspaceId,
          },
          workspacePolicy: {},
          workspacePolicyRevision: 0,
          revision: 0,
        },
      },
    });

    if (this.permissionMode !== "Ask") {
      await this.submitCommand({
        commandType: "SetWorkspacePermissionMode",
        payload: {
          workspaceId: this.rootWorkspaceId,
          permissionMode: this.permissionMode,
          reason: "Automated E2E benchmark rollout",
        },
      });
    }
    return {
      projectId: this.projectId,
      rootWorkspaceId: this.rootWorkspaceId,
      sessionId: this.sessionId,
    };
  }

  async sendTurnAndWait(prompt, { timeoutSec = 300 } = {}) {
    const turnStartMs = Date.now();
    const messageId = `msg_${uuidv7()}`;
    await this.submitCommand({
      commandType: "SubmitHumanMessage",
      payload: {
        messageId,
        targetWorkspaceId: this.rootWorkspaceId,
        bodyRef: prompt,
        reasoningEffort: this.provider.reasoningEffort,
      },
    });

    const deadline = turnStartMs + timeoutSec * 1000;
    let idleSince = null;
    let sawWork = false;
    let sawVerification = false;
    let timedOut = false;
    let lastAnswer = null;
    let lastVerificationVerdict = null;
    let attentionSources = [];
    let consecutivePollErrors = 0;

    while (Date.now() < deadline) {
      if (this.childExitCode !== null) {
        throw new Error(
          `Arbor daemon crashed mid-turn (exit ${this.childExitCode})`,
        );
      }
      await sleep(2000);

      let wsDetail;
      let attentionView;
      let transcriptView;
      try {
        [wsDetail, attentionView, transcriptView] = await Promise.all([
          this.fetchView("workspace-detail", {
            workspaceId: this.rootWorkspaceId,
          }),
          this.fetchView("attention", { projectId: this.projectId }),
          this.fetchView("transcript", {
            workspaceId: this.rootWorkspaceId,
            limit: 50,
            conversationOnly: true,
          }),
        ]);
        consecutivePollErrors = 0;
      } catch (err) {
        consecutivePollErrors += 1;
        if (this.childExitCode !== null || consecutivePollErrors >= 6) {
          throw err;
        }
        continue;
      }

      const currentWork = wsDetail?.currentWork;
      const activeExec =
        currentWork?.activeExecution ?? wsDetail?.executionSummary;
      const verification = wsDetail?.verification;
      const attentionRows = Array.isArray(attentionView?.rows)
        ? attentionView.rows
        : Array.isArray(attentionView)
          ? attentionView
          : [];
      const entries = Array.isArray(transcriptView?.entries)
        ? transcriptView.entries
        : [];
      const msgEntry = entries.find((e) => e.messageId === messageId);
      const canonicalConvDone =
        msgEntry !== undefined &&
        (msgEntry.state === "Answered" ||
          msgEntry.state === "Cancelled" ||
          msgEntry.state === "NeedsAttention");
      if (msgEntry?.responseBody) {
        lastAnswer = msgEntry.responseBody;
      }
      if (currentWork?.workId) sawWork = true;
      if (verification?.verdict) {
        sawVerification = true;
        lastVerificationVerdict = verification.verdict;
      }
      attentionSources = attentionRows.map((r) => r.source);
      const hasBlockingAttention = attentionRows.some((r) =>
        TERMINAL_ATTENTION_CODES.has(r.source),
      );
      const hasRunningExec = Boolean(activeExec);

      const ready =
        (hasBlockingAttention && !hasRunningExec) ||
        (canonicalConvDone &&
          !hasRunningExec &&
          (!sawWork ||
            currentWork?.status === "Completed" ||
            currentWork?.status === "Cancelled" ||
            sawVerification ||
            (idleSince !== null && Date.now() - idleSince >= 10_000)));

      if (hasRunningExec) {
        idleSince = null;
      } else if (idleSince === null && canonicalConvDone) {
        idleSince = Date.now();
      }
      if (ready) {
        if (idleSince === null) idleSince = Date.now();
        else if (Date.now() - idleSince >= 4500) break;
      }
    }

    if (Date.now() >= deadline) {
      timedOut = true;
    }

    const record = {
      messageId,
      durationMs: Date.now() - turnStartMs,
      timedOut,
      responseText: lastAnswer,
      verificationVerdict: lastVerificationVerdict,
      attentionSources,
    };
    this.turnRecords.push(record);
    return record;
  }

  async triggerManualDream() {
    return this.apiRequest(
      `/api/v1/workspaces/${encodeURIComponent(this.rootWorkspaceId)}/memory/dream`,
      {},
      "POST",
    );
  }

  async getWorkspaceMemoryOverview() {
    return this.apiRequest(
      `/api/v1/workspaces/${encodeURIComponent(this.rootWorkspaceId)}/memory`,
    );
  }

  async cleanupAndCollectTelemetry() {
    await this.stopDaemon();
    rmSync(this.secretFile, { force: true });
    return collectArborSqliteTelemetry(this.dbPath, {
      wireModelName: this.provider?.model,
    });
  }
}
