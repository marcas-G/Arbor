import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import { failureResponse, methodNotAllowedProblem } from "./errors.js";
import { currentRequestId } from "./request-context.js";

/** Baseline security headers applied to every API and static HTTP response. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

export const SECURITY_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": CONTENT_SECURITY_POLICY,
};

export const sendStandardJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
  headOnly = false,
): void => {
  const bytes = Buffer.from(JSON.stringify(body));
  const isHead =
    headOnly ||
    (
      response as { readonly req?: IncomingMessage }
    ).req?.method?.toUpperCase() === "HEAD";
  const requestId = currentRequestId();
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(requestId !== null ? { "x-request-id": requestId } : {}),
    ...(status === 413 ? { connection: "close" } : {}),
    ...SECURITY_RESPONSE_HEADERS,
    ...extraHeaders,
    "content-length": bytes.byteLength,
  });
  response.end(isHead ? undefined : bytes);
};

export type JsonBodyReadResult =
  | { readonly ok: true; readonly body: unknown }
  | {
      readonly ok: false;
      readonly reason: "payload-too-large" | "invalid-json";
    };

export const readJsonBodyResult = (
  request: IncomingMessage,
  maxBytes: number,
): Promise<JsonBodyReadResult> =>
  new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;

    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
      request.off("close", onClose);
    };

    const finish = (result: JsonBodyReadResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveBody(result);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        if (typeof request.pause === "function") request.pause();
        chunks.length = 0;
        finish({ ok: false, reason: "payload-too-large" });
        setImmediate(() => {
          if (typeof request.destroy === "function" && !request.destroyed) {
            request.destroy();
          }
        });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (bytes > maxBytes) {
        finish({ ok: false, reason: "payload-too-large" });
        return;
      }
      if (chunks.length === 0) {
        finish({ ok: true, body: undefined });
        return;
      }
      try {
        finish({
          ok: true,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      } catch {
        finish({ ok: false, reason: "invalid-json" });
      }
    };

    const onError = () => finish({ ok: false, reason: "invalid-json" });
    const onAborted = () => finish({ ok: false, reason: "invalid-json" });
    const onClose = () => {
      if (!request.complete) {
        finish({ ok: false, reason: "invalid-json" });
      }
    };

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("aborted", onAborted);
    request.on("close", onClose);
  });

export const sendStandardProblem = (
  response: ServerResponse,
  problem: Problem,
  extraHeaders?: Readonly<Record<string, string>>,
): void => {
  const res = failureResponse(problem);
  sendStandardJson(response, res.status, res, extraHeaders);
};

export const sendMethodNotAllowed = (
  response: ServerResponse,
  allowedMethods: ReadonlyArray<string>,
): void => {
  sendStandardProblem(response, methodNotAllowedProblem(allowedMethods), {
    allow: allowedMethods.join(", "),
  });
};

export const isJsonContentTypeAcceptable = (
  request: IncomingMessage,
): boolean => {
  const raw = request.headers["content-type"];
  if (raw === undefined || raw.trim() === "") return true;
  const mediaType = (raw.split(";")[0] ?? "").trim().toLowerCase();
  if (mediaType === "application/json") return true;
  return /^application\/[a-z0-9.+-]+\+json$/u.test(mediaType);
};

const HOST_CONFIG_SUCCESSOR: Readonly<Record<string, string>> = {
  "/host-config/models": "/api/v1/settings/models",
  "/host-config/websearch": "/api/v1/settings/search",
  "/host-config/external-services": "/api/v1/settings/external-services",
  "/host-config/mcp": "/api/v1/settings/mcp",
  "/host-config/plugins": "/api/v1/settings/plugins",
  "/host-config/hooks": "/api/v1/settings/hooks",
  "/host-config/finops": "/api/v1/settings/finops",
  "/host-config/notifications": "/api/v1/settings/notifications",
  "/host-config/memory": "/api/v1/settings/memory",
  "/host-config/migrate": "/api/v1/settings/migrate",
  "/host-config/routing": "/api/v1/settings/routing",
  "/host-config/agent-preferences": "/api/v1/settings/agent-preferences",
  "/host-config/ollama": "/api/v1/settings/ollama",
  "/host-config/schedules": "/api/v1/settings/schedules",
};

const HOST_WORKSPACE_BATCH4_SUCCESSOR: Readonly<Record<string, string>> = {
  "/host-workspace/global-search": "/api/v1/global-search",
};

const HOST_WORKSPACE_WITHOUT_V1_SUCCESSOR = new Set([
  "/host-workspace/checkpoints",
  "/host-workspace/ide-bridge",
  "/host-workspace/git-pr",
  "/host-workspace/arena",
  "/host-workspace/evals",
]);

export const resolveLegacySuccessorPath = (path: string): string | null => {
  if (path in HOST_CONFIG_SUCCESSOR) {
    return HOST_CONFIG_SUCCESSOR[path] ?? null;
  }
  if (path in HOST_WORKSPACE_BATCH4_SUCCESSOR) {
    return HOST_WORKSPACE_BATCH4_SUCCESSOR[path] ?? null;
  }
  if (HOST_WORKSPACE_WITHOUT_V1_SUCCESSOR.has(path)) {
    return null;
  }
  if (path.startsWith("/host-workspace/")) {
    const suffix = path.slice("/host-workspace/".length);
    return suffix.length > 0
      ? `/api/v1/workspaces/{workspaceId}/${suffix}`
      : null;
  }
  return null;
};

const sanitizeLinkTarget = (target: string): string | null => {
  for (let i = 0; i < target.length; i += 1) {
    const code = target.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      code === 60 || // <
      code === 62 || // >
      code === 59 || // ;
      code === 34 // "
    ) {
      return null;
    }
  }
  return encodeURI(target).replaceAll("%7B", "{").replaceAll("%7D", "}");
};

export const applyLegacyDeprecationHeaders = (
  response: ServerResponse,
  path: string,
): void => {
  const successor = resolveLegacySuccessorPath(path);
  if (successor === null) return;
  const safeTarget = sanitizeLinkTarget(successor);
  if (safeTarget === null) return;
  response.setHeader("deprecation", "true");
  response.setHeader("link", `<${safeTarget}>; rel="successor-version"`);
};

export const allowedMethodsForKnownV1Path = (
  path: string,
): ReadonlyArray<string> | null => {
  if (
    path === "/api/v1/runtime" ||
    path === "/api/v1/health" ||
    path === "/api/v1/environment" ||
    path === "/api/v1/projects" ||
    path === "/api/v1/settings/external-services" ||
    path === "/api/v1/settings/ollama"
  ) {
    return ["GET"];
  }
  if (
    path === "/api/v1/environment/recheck" ||
    path === "/api/v1/settings/migrate" ||
    path === "/api/v1/settings/mcp/import" ||
    path === "/api/v1/settings/hooks/test" ||
    path === "/api/v1/settings/notifications/test" ||
    path === "/api/v1/maintenance/blobs/scan" ||
    path === "/api/v1/maintenance/blobs/recover" ||
    path === "/api/v1/maintenance/version-check"
  ) {
    return ["POST"];
  }
  if (
    path === "/api/v1/settings/models" ||
    path === "/api/v1/settings/mcp" ||
    path === "/api/v1/settings/skills" ||
    path === "/api/v1/settings/plugins" ||
    path === "/api/v1/settings/memory" ||
    path === "/api/v1/settings/schedules" ||
    path === "/api/v1/global-search" ||
    path === "/api/v1/maintenance/backups"
  ) {
    return ["GET", "POST"];
  }
  if (path === "/api/v1/settings/trusted-directories") {
    return ["GET", "POST", "DELETE"];
  }
  if (
    /^\/api\/v1\/settings\/models\/[^/]+\/test$/u.test(path) ||
    /^\/api\/v1\/settings\/mcp\/[^/]+\/test$/u.test(path) ||
    /^\/api\/v1\/settings\/schedules\/[^/]+\/run$/u.test(path)
  ) {
    return ["POST"];
  }
  if (/^\/api\/v1\/settings\/models\/[^/]+$/u.test(path)) {
    return ["GET", "PUT", "DELETE"];
  }
  if (
    /^\/api\/v1\/settings\/mcp\/[^/]+$/u.test(path) ||
    /^\/api\/v1\/settings\/skills\/[^/]+$/u.test(path)
  ) {
    return ["GET", "PUT", "DELETE"];
  }
  if (/^\/api\/v1\/settings\/plugins\/[^/]+$/u.test(path)) {
    return ["PUT"];
  }
  if (
    /^\/api\/v1\/settings\/memory\/[^/]+$/u.test(path) ||
    /^\/api\/v1\/settings\/schedules\/[^/]+$/u.test(path)
  ) {
    return ["PUT", "DELETE"];
  }
  if (
    path === "/api/v1/settings/search" ||
    path === "/api/v1/settings/git-credentials"
  ) {
    return ["GET", "PUT", "DELETE"];
  }
  if (
    path === "/api/v1/settings/hooks" ||
    path === "/api/v1/settings/finops" ||
    path === "/api/v1/settings/notifications" ||
    path === "/api/v1/settings/routing" ||
    path === "/api/v1/settings/agent-preferences"
  ) {
    return ["GET", "POST", "PUT"];
  }
  if (/^\/api\/v1\/works\/[^/]+\/diff$/u.test(path)) return ["GET"];
  if (/^\/api\/v1\/workspaces\/[^/]+\/diff$/u.test(path)) return ["GET"];
  if (/^\/api\/v1\/workspaces\/[^/]+\/merge-to-parent$/u.test(path)) {
    return ["POST"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/verify$/u.test(path)) {
    return ["GET", "POST"];
  }
  if (/^\/api\/v1\/works\/[^/]+\/(?:seal|replacement)$/u.test(path)) {
    return ["POST"];
  }
  if (/^\/api\/v1\/projects\/[^/]+\/rebind$/u.test(path)) return ["POST"];
  if (
    /^\/api\/v1\/projects\/[^/]+\/attention\/acknowledge$/u.test(path) ||
    /^\/api\/v1\/projects\/[^/]+\/verifications\/[^/]+\/abandon$/u.test(path) ||
    /^\/api\/v1\/projects\/[^/]+\/outcome-unknown\/resolve-fallback$/u.test(
      path,
    )
  ) {
    return ["POST"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/permission-mode$/u.test(path)) {
    return ["GET", "PUT"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/preview$/u.test(path)) {
    return ["GET", "POST", "DELETE"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/code-intelligence$/u.test(path)) {
    return ["GET", "POST"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/background-processes$/u.test(path)) {
    return ["GET", "POST", "DELETE"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/background-processes\/[^/]+$/u.test(path)
  ) {
    return ["DELETE"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/terminal\/session$/u.test(path)) {
    return ["GET"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/(?:terminal(?:\/(?:stream|cancel))?|attachments\/upload|resources\/activate|resolve-mentions|session-action|clarifications\/(?:answer|dismiss))$/u.test(
      path,
    ) ||
    /^\/api\/v1\/workspaces\/[^/]+\/clarifications\/[^/]+\/(?:answer|dismiss)$/u.test(
      path,
    ) ||
    /^\/api\/v1\/workspaces\/[^/]+\/blockers\/[^/]+\/dismiss$/u.test(path)
  ) {
    return ["POST"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/(?:files\/(?:tree|read|download|archive)|resources\/activation-status|mentions|customizations)$/u.test(
      path,
    )
  ) {
    return ["GET"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/files\/write$/u.test(path)) {
    return ["POST", "PUT"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/peers$/u.test(path)) {
    return ["GET"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/merge-staging$/u.test(path)) {
    return ["GET", "DELETE"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/merge-staging\/(?:promote|discard)$/u.test(
      path,
    )
  ) {
    return ["POST"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/clarifications$/u.test(path)) {
    return ["GET", "POST"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/memory$/u.test(path)) {
    return ["GET"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/memory\/index$/u.test(path)) {
    return ["PUT"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/memory\/dream$/u.test(path)) {
    return ["POST"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/memory\/topics\/[^/]+$/u.test(path)) {
    return ["GET", "PUT", "DELETE"];
  }
  if (path === "/api/v1/settings/dreaming-policy") {
    return ["GET", "PUT"];
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/checkpoints$/u.test(path)) {
    return ["GET", "POST"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/checkpoints\/[^/]+\/preview$/u.test(path)
  ) {
    return ["GET"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/checkpoints\/[^/]+\/rewind$/u.test(path)
  ) {
    return ["POST"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/git\/(?:status|prs|prs\/[0-9]+\/feedback)$/u.test(
      path,
    )
  ) {
    return ["GET"];
  }
  if (
    /^\/api\/v1\/workspaces\/[^/]+\/git\/(?:branch|commit|push|pr|prs\/[0-9]+\/address-comments)$/u.test(
      path,
    )
  ) {
    return ["POST"];
  }
  if (/^\/api\/v1\/blobs\/[^/]+$/u.test(path)) {
    return ["GET"];
  }
  return null;
};
