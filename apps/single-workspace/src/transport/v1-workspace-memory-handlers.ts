import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  BlobTextPreviewDto,
  DreamingGuardrailPolicyDto,
  DreamingTriggerResultDto,
  WorkspaceMemoryOverviewDto,
  WorkspaceMemoryTopicDetailDto,
} from "@arbor/api-contracts";
import {
  DEFAULT_DREAMING_GUARDRAIL_POLICY,
  type DreamingGuardrailPolicy,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { makeProblem } from "./errors.js";
import {
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const WORKSPACE_MEMORY_RE = /^\/api\/v1\/workspaces\/([^/]+)\/memory$/u;
const WORKSPACE_MEMORY_INDEX_RE =
  /^\/api\/v1\/workspaces\/([^/]+)\/memory\/index$/u;
const WORKSPACE_MEMORY_DREAM_RE =
  /^\/api\/v1\/workspaces\/([^/]+)\/memory\/dream$/u;
const WORKSPACE_MEMORY_TOPIC_RE =
  /^\/api\/v1\/workspaces\/([^/]+)\/memory\/topics\/([^/]+)$/u;
const DREAMING_POLICY_PATH = "/api/v1/settings/dreaming-policy";
const BLOB_PREVIEW_RE = /^\/api\/v1\/blobs\/([^/]+)$/u;

const SAFE_TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_BLOB_PREVIEW_BYTES = 128 * 1024;

export const isWorkspaceMemoryOrBlobRoute = (path: string): boolean =>
  path === DREAMING_POLICY_PATH ||
  WORKSPACE_MEMORY_RE.test(path) ||
  WORKSPACE_MEMORY_INDEX_RE.test(path) ||
  WORKSPACE_MEMORY_DREAM_RE.test(path) ||
  WORKSPACE_MEMORY_TOPIC_RE.test(path) ||
  BLOB_PREVIEW_RE.test(path);

const parseWorkspaceIdOrReject = (
  rawSegment: string,
  response: ServerResponse,
): WorkspaceId | null => {
  const decoded = safeDecodePathSegment(rawSegment);
  if (decoded === null || decoded.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return null;
  }
  try {
    return parse(WorkspaceId)(decoded);
  } catch {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "workspaceId is not a valid canonical WorkspaceId",
      }),
    );
    return null;
  }
};

const ensureWorkspaceExists = async (
  workspaceId: WorkspaceId,
  config: V1TransportConfig,
  response: ServerResponse,
): Promise<boolean> => {
  if (config.workspaces === undefined || config.tx === undefined) return true;
  try {
    const found = await Effect.runPromise(
      config.tx.transact(config.workspaces.findById(workspaceId)),
    );
    if (Option.isNone(found)) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable", {
          workspaceId,
        }),
      );
      return false;
    }
    return true;
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to verify workspace existence",
      }),
    );
    return false;
  }
};

const normalizeBlobRef = (raw: string): string | null => {
  const decoded = safeDecodePathSegment(raw);
  if (decoded === null) return null;
  const trimmed = decoded.trim();
  const stripped = trimmed.startsWith("blob:sha256:")
    ? trimmed.slice("blob:sha256:".length)
    : trimmed.startsWith("blob:")
      ? trimmed.slice("blob:".length)
      : trimmed;
  return SHA256_HEX_RE.test(stripped) ? stripped : null;
};

const toOverviewDto = (
  overview: Awaited<
    ReturnType<
      NonNullable<
        V1TransportConfig["workspaceDreaming"]
      >["getWorkspaceMemoryOverview"]
    > extends Effect.Effect<infer A, unknown>
      ? Promise<A>
      : never
  >,
): WorkspaceMemoryOverviewDto => {
  const indexMarkdown = overview.longTerm.indexMarkdown;
  const indexLineCount =
    indexMarkdown.length === 0 ? 0 : indexMarkdown.split(/\r?\n/u).length;
  const indexByteLength = Buffer.byteLength(indexMarkdown, "utf8");
  return {
    workspaceId: String(overview.workspaceId),
    frontierEpoch: overview.frontierEpoch,
    indexMarkdown,
    indexLineCount,
    indexByteLength,
    indexTruncated: overview.longTerm.indexTruncated,
    topics: overview.longTerm.topics.map((topic) => ({
      slug: topic.slug,
      filename: topic.filename,
      byteLength: topic.sizeBytes,
      updatedAt: topic.updatedAt,
    })),
    activeWorkingNotes: overview.activeWorkingNotes,
    latestDreamRun:
      overview.latestDreamRun === null
        ? null
        : {
            dreamRunId: overview.latestDreamRun.dreamRunId,
            workspaceId: String(overview.latestDreamRun.workspaceId),
            triggerKind: overview.latestDreamRun.triggerKind,
            status: overview.latestDreamRun.status,
            summary: overview.latestDreamRun.summaryText,
            startedAt: overview.latestDreamRun.startedAt,
            finishedAt: overview.latestDreamRun.finishedAt,
            errorMessage: overview.latestDreamRun.errorDetail,
          },
    dreamingPolicy: overview.dreamingPolicy,
  };
};

const handleDreamingPolicyRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (method === "GET") {
    const policy: DreamingGuardrailPolicyDto =
      config.workspaceDreaming !== undefined
        ? await Effect.runPromise(config.workspaceDreaming.getDreamingPolicy())
        : DEFAULT_DREAMING_GUARDRAIL_POLICY;
    sendJson(response, 200, { ok: true, status: 200, body: { policy } });
    return true;
  }
  if (method === "PUT") {
    const read = await readStrictJsonBody(request, response, 16 * 1024, {
      requireObject: true,
    });
    if (!read.ok) return true;
    const raw = (read.body ?? {}) as Record<string, unknown>;
    const patch: {
      enabled?: boolean;
      minIdleMinutes?: number;
      maxDailyAutoRunsPerWorkspace?: number;
    } = {};
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== "boolean") {
        sendProblem(
          response,
          makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            { detail: "enabled must be a boolean" },
          ),
        );
        return true;
      }
      patch.enabled = raw.enabled;
    }
    if (raw.minIdleMinutes !== undefined) {
      if (
        typeof raw.minIdleMinutes !== "number" ||
        !Number.isFinite(raw.minIdleMinutes) ||
        raw.minIdleMinutes < 1 ||
        raw.minIdleMinutes > 1440
      ) {
        sendProblem(
          response,
          makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            { detail: "minIdleMinutes must be a number between 1 and 1440" },
          ),
        );
        return true;
      }
      patch.minIdleMinutes = Math.round(raw.minIdleMinutes);
    }
    if (raw.maxDailyAutoRunsPerWorkspace !== undefined) {
      if (
        typeof raw.maxDailyAutoRunsPerWorkspace !== "number" ||
        !Number.isFinite(raw.maxDailyAutoRunsPerWorkspace) ||
        raw.maxDailyAutoRunsPerWorkspace < 0 ||
        raw.maxDailyAutoRunsPerWorkspace > 24
      ) {
        sendProblem(
          response,
          makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            {
              detail:
                "maxDailyAutoRunsPerWorkspace must be a number between 0 and 24",
            },
          ),
        );
        return true;
      }
      patch.maxDailyAutoRunsPerWorkspace = Math.round(
        raw.maxDailyAutoRunsPerWorkspace,
      );
    }
    if (config.workspaceDreaming === undefined) {
      sendProblem(
        response,
        makeProblem("runtime/unavailable", "unavailable", "retryable", {
          detail: "Dreaming policy service is not configured",
        }),
      );
      return true;
    }
    const policy: DreamingGuardrailPolicy = await Effect.runPromise(
      config.workspaceDreaming.updateDreamingPolicy(patch),
    );
    sendJson(response, 200, { ok: true, status: 200, body: { policy } });
    return true;
  }
  return false;
};

const handleBlobPreviewRoute = async (
  rawBlobId: string,
  response: ServerResponse,
  config: V1TransportConfig,
): Promise<boolean> => {
  const normalized = normalizeBlobRef(rawBlobId);
  if (normalized === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid content-addressed blob reference",
      }),
    );
    return true;
  }
  if (config.blobs?.get === undefined) {
    sendProblem(
      response,
      makeProblem("runtime/unavailable", "unavailable", "retryable", {
        detail: "blob store is not available",
      }),
    );
    return true;
  }
  try {
    const bytes = await Effect.runPromise(config.blobs.get(normalized));
    const truncated = bytes.byteLength > MAX_BLOB_PREVIEW_BYTES;
    const slice = truncated ? bytes.subarray(0, MAX_BLOB_PREVIEW_BYTES) : bytes;
    const isBinary = slice.includes(0);
    const preview: BlobTextPreviewDto = {
      blobId: normalized,
      byteLength: bytes.byteLength,
      truncated,
      encoding: isBinary ? "binary-base64-preview" : "utf-8",
      content: isBinary
        ? Buffer.from(slice.subarray(0, 4096)).toString("base64")
        : new TextDecoder("utf-8", { fatal: false }).decode(slice),
    };
    sendJson(response, 200, { ok: true, status: 200, body: preview });
  } catch {
    sendProblem(
      response,
      makeProblem("blob/not-found", "not-found", "non-retryable", {
        blobId: normalized,
      }),
    );
  }
  return true;
};

type DreamingApi = NonNullable<V1TransportConfig["workspaceDreaming"]>;

const handleMemoryOverviewRoute = async (
  rawWorkspaceId: string,
  response: ServerResponse,
  config: V1TransportConfig,
  dreaming: DreamingApi,
): Promise<boolean> => {
  const workspaceId = parseWorkspaceIdOrReject(rawWorkspaceId, response);
  if (workspaceId === null) return true;
  if (!(await ensureWorkspaceExists(workspaceId, config, response))) {
    return true;
  }
  try {
    const overview = await Effect.runPromise(
      dreaming.getWorkspaceMemoryOverview(workspaceId),
    );
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: toOverviewDto(overview),
    });
  } catch {
    sendProblem(
      response,
      makeProblem("memory/read-failed", "unavailable", "retryable", {
        workspaceId,
      }),
    );
  }
  return true;
};

const handleMemoryIndexRoute = async (
  rawWorkspaceId: string,
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
  dreaming: DreamingApi,
): Promise<boolean> => {
  const workspaceId = parseWorkspaceIdOrReject(rawWorkspaceId, response);
  if (workspaceId === null) return true;
  if (!(await ensureWorkspaceExists(workspaceId, config, response))) {
    return true;
  }
  const read = await readStrictJsonBody(
    request,
    response,
    MAX_MARKDOWN_BYTES + 4096,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const raw = (read.body ?? {}) as Record<string, unknown>;
  if (typeof raw.markdown !== "string") {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "markdown string is required",
      }),
    );
    return true;
  }
  try {
    await Effect.runPromise(
      dreaming.updateLongTermIndex(workspaceId, raw.markdown),
    );
    const overview = await Effect.runPromise(
      dreaming.getWorkspaceMemoryOverview(workspaceId),
    );
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: toOverviewDto(overview),
    });
  } catch {
    sendProblem(
      response,
      makeProblem("memory/write-failed", "unavailable", "retryable", {
        workspaceId,
      }),
    );
  }
  return true;
};

const handleMemoryDreamRoute = async (
  rawWorkspaceId: string,
  response: ServerResponse,
  config: V1TransportConfig,
  dreaming: DreamingApi,
): Promise<boolean> => {
  const workspaceId = parseWorkspaceIdOrReject(rawWorkspaceId, response);
  if (workspaceId === null) return true;
  if (!(await ensureWorkspaceExists(workspaceId, config, response))) {
    return true;
  }
  try {
    const result: DreamingTriggerResultDto = await Effect.runPromise(
      dreaming.triggerManualDream(workspaceId),
    );
    sendJson(response, 200, { ok: true, status: 200, body: result });
  } catch {
    sendProblem(
      response,
      makeProblem("memory/dream-failed", "unavailable", "retryable", {
        workspaceId,
      }),
    );
  }
  return true;
};

const handleMemoryTopicRoute = async (
  rawWorkspaceId: string,
  rawSlug: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
  dreaming: DreamingApi,
): Promise<boolean> => {
  const workspaceId = parseWorkspaceIdOrReject(rawWorkspaceId, response);
  if (workspaceId === null) return true;
  const slug = safeDecodePathSegment(rawSlug);
  if (slug === null || !SAFE_TOPIC_SLUG_RE.test(slug)) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail:
          "invalid topic slug (expected lowercase alphanumeric, hyphen, or underscore)",
      }),
    );
    return true;
  }
  if (!(await ensureWorkspaceExists(workspaceId, config, response))) {
    return true;
  }
  if (method === "GET") {
    try {
      const markdown = await Effect.runPromise(
        dreaming.readTopic(workspaceId, slug),
      );
      if (markdown === null) {
        sendProblem(
          response,
          makeProblem("memory/topic-not-found", "not-found", "non-retryable", {
            workspaceId,
            slug,
          }),
        );
        return true;
      }
      const detail: WorkspaceMemoryTopicDetailDto = {
        workspaceId: String(workspaceId),
        slug,
        markdown,
      };
      sendJson(response, 200, { ok: true, status: 200, body: detail });
    } catch {
      sendProblem(
        response,
        makeProblem("memory/read-failed", "unavailable", "retryable", {
          workspaceId,
          slug,
        }),
      );
    }
    return true;
  }
  if (method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_MARKDOWN_BYTES + 4096,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const raw = (read.body ?? {}) as Record<string, unknown>;
    if (typeof raw.markdown !== "string") {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "markdown string is required" },
        ),
      );
      return true;
    }
    try {
      await Effect.runPromise(
        dreaming.upsertLongTermTopic(workspaceId, slug, raw.markdown),
      );
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { workspaceId: String(workspaceId), slug, saved: true },
      });
    } catch {
      sendProblem(
        response,
        makeProblem("memory/write-failed", "unavailable", "retryable", {
          workspaceId,
          slug,
        }),
      );
    }
    return true;
  }
  if (method === "DELETE") {
    try {
      const deleted = await Effect.runPromise(
        dreaming.deleteLongTermTopic(workspaceId, slug),
      );
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { workspaceId: String(workspaceId), slug, deleted },
      });
    } catch {
      sendProblem(
        response,
        makeProblem("memory/delete-failed", "unavailable", "retryable", {
          workspaceId,
          slug,
        }),
      );
    }
    return true;
  }
  return false;
};

export const handleWorkspaceMemoryOrBlobRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (path === DREAMING_POLICY_PATH) {
    return handleDreamingPolicyRoute(request, response, method, config);
  }

  const blobMatch = BLOB_PREVIEW_RE.exec(path);
  if (blobMatch?.[1] !== undefined && method === "GET") {
    return handleBlobPreviewRoute(blobMatch[1], response, config);
  }

  const dreaming = config.workspaceDreaming;
  if (dreaming === undefined) {
    sendProblem(
      response,
      makeProblem("runtime/unavailable", "unavailable", "retryable", {
        detail: "workspace memory service is not configured",
      }),
    );
    return true;
  }

  const overviewMatch = WORKSPACE_MEMORY_RE.exec(path);
  if (overviewMatch?.[1] !== undefined && method === "GET") {
    return handleMemoryOverviewRoute(
      overviewMatch[1],
      response,
      config,
      dreaming,
    );
  }

  const indexMatch = WORKSPACE_MEMORY_INDEX_RE.exec(path);
  if (indexMatch?.[1] !== undefined && method === "PUT") {
    return handleMemoryIndexRoute(
      indexMatch[1],
      request,
      response,
      config,
      dreaming,
    );
  }

  const dreamMatch = WORKSPACE_MEMORY_DREAM_RE.exec(path);
  if (dreamMatch?.[1] !== undefined && method === "POST") {
    return handleMemoryDreamRoute(dreamMatch[1], response, config, dreaming);
  }

  const topicMatch = WORKSPACE_MEMORY_TOPIC_RE.exec(path);
  if (topicMatch?.[1] !== undefined && topicMatch[2] !== undefined) {
    return handleMemoryTopicRoute(
      topicMatch[1],
      topicMatch[2],
      method,
      request,
      response,
      config,
      dreaming,
    );
  }

  return false;
};
