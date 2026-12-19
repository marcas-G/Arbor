import { randomBytes } from "node:crypto";
import { readDaemonToken } from "./user-runtime.mjs";

/**
 * Canonical HTTP + SSE API client for the running Arbor daemon.
 * Used by `arbor run` (headless CLI) and `arbor tui` (interactive TUI).
 */

export const newUuidV7 = () => {
  const bytes = randomBytes(16);
  const now = BigInt(Date.now());
  bytes[0] = Number((now >> 40n) & 0xffn);
  bytes[1] = Number((now >> 32n) & 0xffn);
  bytes[2] = Number((now >> 24n) & 0xffn);
  bytes[3] = Number((now >> 16n) & 0xffn);
  bytes[4] = Number((now >> 8n) & 0xffn);
  bytes[5] = Number(now & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const parseTokenFromAuthTokensEnv = (raw) => {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf("=");
    const token = eq > 0 ? trimmed.slice(0, eq).trim() : trimmed;
    if (token.length > 0) return token;
  }
  return null;
};

export const resolveCliAuthToken = ({
  explicitToken,
  dataDir,
  env = process.env,
} = {}) => {
  if (typeof explicitToken === "string" && explicitToken.trim().length > 0) {
    return explicitToken.trim();
  }
  if (
    typeof env.ARBOR_DAEMON_TOKEN === "string" &&
    env.ARBOR_DAEMON_TOKEN.trim().length > 0
  ) {
    return env.ARBOR_DAEMON_TOKEN.trim();
  }
  const fromAuthList = parseTokenFromAuthTokensEnv(env.ARBOR_AUTH_TOKENS);
  if (fromAuthList !== null) return fromAuthList;
  if (typeof dataDir === "string" && dataDir.length > 0) {
    return readDaemonToken(dataDir);
  }
  return null;
};

const normalizeBaseUrl = (raw) =>
  String(raw ?? "http://127.0.0.1:8787").replace(/\/+$/u, "");

const extractProblemMessage = (json, fallback) => {
  if (typeof json === "object" && json !== null) {
    const problem = json.problem;
    if (typeof problem === "object" && problem !== null) {
      if (typeof problem.message === "string" && problem.message.length > 0) {
        return problem.message;
      }
      if (typeof problem.code === "string" && problem.code.length > 0) {
        return problem.code;
      }
    }
    if (typeof json.error === "string" && json.error.length > 0) {
      return json.error;
    }
  }
  return fallback;
};

const unwrapEnvelopeBody = (json) => {
  if (typeof json !== "object" || json === null) return json;
  if (Object.hasOwn(json, "body") && json.body !== undefined) return json.body;
  return json;
};

export const createDaemonApiClient = ({
  baseUrl,
  token,
  actor = "user:local",
  fetchImpl = globalThis.fetch,
}) => {
  const rootUrl = normalizeBaseUrl(baseUrl);

  const buildHeaders = (extra = {}) => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  const requestJson = async (path, options = {}) => {
    const method = options.method ?? "GET";
    const headers = buildHeaders(
      options.body !== undefined
        ? { "content-type": "application/json", ...(options.headers ?? {}) }
        : (options.headers ?? {}),
    );
    let response;
    try {
      response = await fetchImpl(`${rootUrl}${path}`, {
        method,
        headers,
        ...(options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        unreachable: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok || (parsed !== null && parsed.ok === false)) {
      return {
        ok: false,
        status: response.status,
        unreachable: false,
        problem: parsed?.problem ?? null,
        error: extractProblemMessage(parsed, `HTTP ${response.status}`),
        raw: parsed,
      };
    }
    return {
      ok: true,
      status: response.status,
      body: unwrapEnvelopeBody(parsed),
      raw: parsed,
    };
  };

  const checkHealth = async () => {
    const v1 = await requestJson("/api/v1/health");
    if (v1.ok || v1.status === 401 || v1.status === 403) return v1;
    return requestJson("/healthz");
  };

  const listProjects = async () => {
    const res = await requestJson("/api/v1/projects");
    if (res.ok) {
      const projects = Array.isArray(res.body?.projects)
        ? res.body.projects
        : [];
      return { ok: true, projects };
    }
    if (res.status === 404) {
      const fallback = await requestJson("/projects");
      if (fallback.ok) {
        const projects = Array.isArray(fallback.body?.projects)
          ? fallback.body.projects
          : [];
        return { ok: true, projects };
      }
      return fallback;
    }
    return res;
  };

  const queryView = async (viewName, payload) => {
    const res = await requestJson(`/views/${viewName}`, {
      method: "POST",
      body: payload,
    });
    if (!res.ok) return res;
    const value =
      res.body &&
      typeof res.body === "object" &&
      Object.hasOwn(res.body, "value")
        ? res.body.value
        : res.body;
    return { ok: true, status: res.status, value };
  };

  const submitCommand = async (commandType, projectId, payload) => {
    const commandId = `cmd_${newUuidV7()}`;
    const res = await requestJson("/commands", {
      method: "POST",
      body: {
        commandType,
        commandId,
        projectId,
        actor,
        issuedAt: new Date().toISOString(),
        payload,
      },
    });
    return { ...res, commandId };
  };

  const resolveTargetContext = async ({
    projectSelector,
    workspaceSelector,
  } = {}) => {
    const projRes = await listProjects();
    if (!projRes.ok) return projRes;
    const projects = projRes.projects;
    if (projects.length === 0) {
      return {
        ok: false,
        status: 404,
        error: "No projects found on Arbor daemon",
      };
    }
    let project = null;
    if (projectSelector) {
      const needle = projectSelector.trim().toLowerCase();
      project =
        projects.find((p) => p.projectId === projectSelector) ??
        projects.find((p) => String(p.name ?? "").toLowerCase() === needle) ??
        projects.find((p) =>
          String(p.name ?? "")
            .toLowerCase()
            .includes(needle),
        ) ??
        null;
      if (project === null) {
        return {
          ok: false,
          status: 404,
          error: `Project not found: ${projectSelector}`,
        };
      }
    } else {
      project =
        projects.find((p) => p.lifecycle === "Open") ?? projects[0] ?? null;
    }

    const treeRes = await queryView("responsibility-tree", {
      projectId: project.projectId,
    });
    const nodes =
      treeRes.ok && Array.isArray(treeRes.value?.nodes)
        ? treeRes.value.nodes
        : [];

    let workspace = null;
    if (workspaceSelector) {
      const needle = workspaceSelector.trim().toLowerCase();
      workspace =
        nodes.find((n) => n.workspaceId === workspaceSelector) ??
        nodes.find((n) => String(n.name ?? "").toLowerCase() === needle) ??
        nodes.find((n) =>
          String(n.name ?? "")
            .toLowerCase()
            .includes(needle),
        ) ??
        null;
      if (workspace === null && workspaceSelector === project.rootWorkspaceId) {
        workspace = {
          workspaceId: project.rootWorkspaceId,
          name: project.name,
          status: "Idle",
        };
      }
      if (workspace === null) {
        return {
          ok: false,
          status: 404,
          error: `Workspace not found: ${workspaceSelector}`,
        };
      }
    } else {
      workspace = nodes.find(
        (n) => n.workspaceId === project.rootWorkspaceId,
      ) ??
        nodes[0] ?? {
          workspaceId: project.rootWorkspaceId,
          name: project.name,
          status: "Idle",
        };
    }

    return {
      ok: true,
      project,
      workspace,
      nodes,
    };
  };

  const streamConversationProgress = async (
    messageId,
    { signal, onEvent } = {},
  ) => {
    let response;
    try {
      response = await fetchImpl(
        `${rootUrl}/conversation-progress/${encodeURIComponent(messageId)}`,
        {
          method: "GET",
          headers: buildHeaders({ Accept: "text/event-stream" }),
          ...(signal !== undefined ? { signal } : {}),
        },
      );
    } catch (error) {
      return {
        ok: false,
        status: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!response.ok || response.body === null || response.body === undefined) {
      return {
        ok: false,
        status: response.status,
        error: `Conversation progress stream unavailable (HTTP ${response.status})`,
      };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let terminalEvent = null;

    const processFrame = (rawFrame) => {
      const dataLines = [];
      for (const line of rawFrame.split(/\r?\n/u)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      let parsed;
      try {
        parsed = JSON.parse(dataLines.join("\n"));
      } catch {
        return;
      }
      const event =
        parsed && typeof parsed === "object" && parsed.event !== undefined
          ? parsed.event
          : parsed;
      if (
        event &&
        typeof event === "object" &&
        typeof event.type === "string"
      ) {
        onEvent?.(event);
        if (event.type === "settled" || event.type === "interrupted") {
          terminalEvent = event;
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf("\n\n");
        while (sep >= 0) {
          const chunk = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          processFrame(chunk);
          sep = buffer.indexOf("\n\n");
        }
        if (terminalEvent !== null) break;
      }
      if (buffer.trim().length > 0 && terminalEvent === null) {
        processFrame(buffer);
      }
    } catch (error) {
      if (signal?.aborted) {
        return { ok: true, aborted: true, terminalEvent };
      }
      return {
        ok: false,
        status: response.status,
        error: error instanceof Error ? error.message : String(error),
        terminalEvent,
      };
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel failure
      }
    }
    return { ok: true, terminalEvent };
  };

  const wsPath = (workspaceId, suffix) =>
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${suffix}`;

  return {
    baseUrl: rootUrl,
    actor,
    requestJson,
    checkHealth,
    listProjects,
    queryView,
    submitCommand,
    resolveTargetContext,
    streamConversationProgress,
    getPermissionMode: (workspaceId) =>
      requestJson(wsPath(workspaceId, "permission-mode")),
    setPermissionMode: (workspaceId, permissionMode) =>
      requestJson(wsPath(workspaceId, "permission-mode"), {
        method: "PUT",
        body: { permissionMode },
      }),
    listCheckpoints: (workspaceId) =>
      requestJson(wsPath(workspaceId, "checkpoints")),
    rewindCheckpoint: (workspaceId, checkpointId) =>
      requestJson(
        wsPath(
          workspaceId,
          `checkpoints/${encodeURIComponent(checkpointId)}/rewind`,
        ),
        { method: "POST", body: {} },
      ),
    getGitStatus: (workspaceId) =>
      requestJson(wsPath(workspaceId, "git/status")),
    getDiff: (workspaceId) => requestJson(wsPath(workspaceId, "diff")),
    triggerVerify: (workspaceId) =>
      requestJson(wsPath(workspaceId, "verify"), { method: "POST", body: {} }),
  };
};
