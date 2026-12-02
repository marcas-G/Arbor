import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import { Principal, parse, type SealedRecordReasonCode } from "@arbor/domain";
import { Effect, Exit, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  type MaintenanceService,
  makeMaintenanceService,
} from "../maintenance/maintenance-service.js";
import type { HostProjectDirectories } from "../settings/project-directories.js";
import { type AuthenticatorService, LOCAL_PRINCIPAL } from "./auth.js";
import {
  failureResponse,
  makeProblem,
  unauthenticatedProblem,
} from "./errors.js";

export interface Wave5TransportConfig {
  readonly authenticator?: AuthenticatorService | undefined;
  readonly authenticatorConfigured: boolean;
  readonly host?: string | undefined;
  readonly maintenance?: MaintenanceService | undefined;
  readonly databaseFile?: string | undefined;
  readonly blobRoot?: string | undefined;
  readonly sql?: SqlClient | undefined;
  readonly projectDirectories?: HostProjectDirectories | undefined;
}

const MAX_V1_BODY_BYTES = 1024 * 1024;

const NonEmptyTrimmedString = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(1)),
);
const NonNegativeInt = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThanOrEqualTo(0)),
);
const WorkIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^wrk_[A-Za-z0-9_-]+$/u)),
);
const SealedRecordReasonCodeSchema = Schema.Literals([
  "WorkIntegrityCorrupted",
  "OriginEvidenceMissing",
  "ProjectDirectoryUnbound",
  "SchemaUpgradeIncompatible",
]);

const SealWorkInputSchema = Schema.Struct({
  reasonCode: Schema.optional(SealedRecordReasonCodeSchema),
  auditSummary: Schema.optional(NonEmptyTrimmedString),
});

const CreateReplacementWorkInputSchema = Schema.Struct({
  sealedWorkId: WorkIdSchema,
  objective: Schema.optional(NonEmptyTrimmedString),
  confirmFromSealed: Schema.Literal(true),
});

const RebindProjectDirectoryInputSchema = Schema.Struct({
  directoryPath: NonEmptyTrimmedString,
  expectedRevision: NonNegativeInt,
  confirmRebind: Schema.Literal(true),
  auditSummary: Schema.optional(NonEmptyTrimmedString),
});

const CreateBackupInputSchema = Schema.Struct({
  label: Schema.optional(NonEmptyTrimmedString),
});

const RecoverMissingBlobsInputSchema = Schema.Struct({
  backupId: Schema.optional(NonEmptyTrimmedString),
  blobRefs: Schema.optional(Schema.Array(NonEmptyTrimmedString)),
});

export const sendJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
): void => {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": bytes.byteLength,
  });
  response.end(bytes);
};

const sendProblem = (response: ServerResponse, problem: Problem): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
};

export const readJsonBody = (
  request: IncomingMessage,
  maxBytes = MAX_V1_BODY_BYTES,
): Promise<unknown> =>
  new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes <= maxBytes) chunks.push(chunk);
    });
    request.on("end", () => {
      if (bytes > maxBytes) {
        resolveBody(null);
        return;
      }
      if (chunks.length === 0) {
        resolveBody(undefined);
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolveBody(null);
      }
    });
    request.on("error", () => resolveBody(null));
  });

export const bearerToken = (
  authorization: string | undefined,
): string | null => {
  if (authorization === undefined) return null;

  const separatorIndex = authorization.search(/[ \t]/u);
  if (separatorIndex < 0) return null;
  const scheme = authorization.slice(0, separatorIndex);
  if (scheme !== "Basic" && scheme !== "Bearer") return null;

  let credentialStart = separatorIndex;
  while (
    credentialStart < authorization.length &&
    (authorization[credentialStart] === " " ||
      authorization[credentialStart] === "\t")
  ) {
    credentialStart += 1;
  }
  if (credentialStart === authorization.length) return null;

  const credential = authorization.slice(credentialStart);
  if (
    credential.includes("\r") ||
    credential.includes("\n") ||
    credential.trim().length === 0
  ) {
    return null;
  }
  return scheme === "Basic" ? authorization : credential;
};

export const isLoopbackListenerHost = (host: string | undefined): boolean => {
  const normalized = (host ?? "127.0.0.1")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    return isLoopbackListenerHost(normalized.slice("::ffff:".length));
  }
  const octets = normalized.split(".");
  return (
    octets.length === 4 &&
    octets.every((octet) => /^(0|[1-9][0-9]{0,2})$/u.test(octet)) &&
    octets.every((octet) => Number(octet) <= 255) &&
    Number(octets[0]) === 127
  );
};

const authorizeLocalV1 = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: Wave5TransportConfig,
): Promise<Principal | null> => {
  if (!config.authenticatorConfigured && !isLoopbackListenerHost(config.host)) {
    sendProblem(
      response,
      makeProblem(
        "auth/local-listener-required",
        "unavailable",
        "non-retryable",
      ),
    );
    return null;
  }
  const token = bearerToken(request.headers.authorization);
  const principal = !config.authenticatorConfigured
    ? parse(Principal)(LOCAL_PRINCIPAL)
    : config.authenticator === undefined
      ? null
      : await Effect.runPromise(
          config.authenticator.authenticate(token === null ? null : { token }),
        ).catch(() => null);
  if (principal === null) {
    sendProblem(response, unauthenticatedProblem());
    return null;
  }
  if (String(principal) !== LOCAL_PRINCIPAL) {
    sendProblem(
      response,
      makeProblem("api/forbidden", "forbidden", "non-retryable"),
    );
    return null;
  }
  return principal;
};

const decodeBody = <A>(
  schema: Schema.Decoder<A>,
  body: unknown,
):
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly problem: Problem } => {
  const exit = Schema.decodeUnknownExit(schema)(body);
  if (Exit.isSuccess(exit)) {
    return { ok: true, value: exit.value };
  }
  return {
    ok: false,
    problem: makeProblem(
      "transport/invalid-request",
      "validation",
      "non-retryable",
      { detail: String(exit.cause) },
    ),
  };
};

const safeDecodePathSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const problemForCommandFailure = (failure: {
  readonly _tag: string;
  readonly [key: string]: unknown;
}): Problem => {
  switch (failure._tag) {
    case "WorkNotFound":
    case "WorkspaceNotFound":
    case "ProjectNotFound":
      return makeProblem("transport/not-found", "not-found", "non-retryable", {
        tag: failure._tag,
      });
    case "RevisionConflict":
    case "SealedWorkAlreadyReplaced":
      return makeProblem("work/sealed-read-only", "stale", "non-retryable", {
        tag: failure._tag,
      });
    case "TerminalLifecycleMutation":
      return makeProblem("work/sealed-read-only", "stale", "non-retryable", {
        tag: failure._tag,
      });
    case "IdempotencyConflict":
      return makeProblem(
        "command/idempotency-conflict",
        "stale",
        "non-retryable",
        {
          commandId: String(failure.commandId ?? ""),
        },
      );
    case "AuthorityDenied":
      return makeProblem("authority/denied", "forbidden", "non-retryable", {
        reason: String(failure.reason ?? "denied"),
      });
    case "DirectoryPreparationFailed":
      return makeProblem(
        "project/directory-rebind-required",
        "validation",
        "non-retryable",
        { reason: String(failure.reason ?? "invalid directory") },
      );
    default:
      return makeProblem(
        "transport/invalid-request",
        "unavailable",
        "non-retryable",
        { tag: failure._tag },
      );
  }
};

const readAndDecode = async <A>(
  request: IncomingMessage,
  response: ServerResponse,
  schema: Schema.Decoder<A>,
  allowEmptyBody: boolean,
): Promise<A | null> => {
  const rawBody = await readJsonBody(request, MAX_V1_BODY_BYTES);
  if (rawBody === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid or oversized JSON body",
      }),
    );
    return null;
  }
  const candidate = rawBody === undefined && allowEmptyBody ? {} : rawBody;
  const decoded = decodeBody(schema, candidate);
  if (!decoded.ok) {
    sendProblem(response, decoded.problem);
    return null;
  }
  return decoded.value;
};

export const isWave5V1Route = (method: string, path: string): boolean => {
  if (method === "GET" && path === "/api/v1/maintenance/backups") return true;
  if (
    method === "POST" &&
    (path === "/api/v1/maintenance/backups" ||
      path === "/api/v1/maintenance/blobs/scan" ||
      path === "/api/v1/maintenance/blobs/recover" ||
      path === "/api/v1/maintenance/version-check" ||
      /^\/api\/v1\/works\/[^/]+\/seal$/u.test(path) ||
      /^\/api\/v1\/works\/[^/]+\/replacement$/u.test(path) ||
      /^\/api\/v1\/projects\/[^/]+\/rebind$/u.test(path))
  ) {
    return true;
  }
  return false;
};

export const handleWave5V1Request = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: Wave5TransportConfig,
): Promise<void> => {
  try {
    await handleWave5V1RequestInner(request, response, path, method, config);
  } catch (error) {
    if (!response.headersSent) {
      const detail =
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);
      sendProblem(
        response,
        makeProblem("transport/unavailable", "unavailable", "retryable", {
          detail,
        }),
      );
    }
  }
};

const handleWave5V1RequestInner = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: Wave5TransportConfig,
): Promise<void> => {
  const principal = await authorizeLocalV1(request, response, config);
  if (principal === null) return;

  for (const segment of path.split("/")) {
    if (safeDecodePathSegment(segment) === null) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid URL percent-encoding" },
        ),
      );
      return;
    }
  }

  const maintenance =
    config.maintenance ??
    (config.databaseFile !== undefined && config.sql !== undefined
      ? makeMaintenanceService({
          databaseFile: config.databaseFile,
          ...(config.blobRoot !== undefined
            ? { blobRoot: config.blobRoot }
            : {}),
          sql: config.sql,
          ...(config.projectDirectories !== undefined
            ? { projectDirectories: config.projectDirectories }
            : {}),
        })
      : undefined);
  if (maintenance === undefined) {
    sendProblem(
      response,
      makeProblem(
        "transport/not-implemented",
        "not-implemented",
        "non-retryable",
        { feature: path, targetWave: "Wave 5" },
      ),
    );
    return;
  }

  if (method === "GET" && path === "/api/v1/maintenance/backups") {
    const backups = maintenance.listBackups().map((entry) => ({
      backupId: entry.backupId,
      kind: entry.kind,
      createdAt: entry.createdAt,
      ...(entry.fromVersion !== undefined
        ? { fromVersion: entry.fromVersion }
        : {}),
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
      blobCount: entry.blobCount,
    }));
    sendJson(response, 200, { ok: true, status: 200, body: { backups } });
    return;
  }

  if (method === "POST" && path === "/api/v1/maintenance/backups") {
    const body = await readAndDecode(
      request,
      response,
      CreateBackupInputSchema,
      true,
    );
    if (body === null) return;
    const entry = await maintenance.createBackup(body.label);
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        backupId: entry.backupId,
        kind: entry.kind,
        createdAt: entry.createdAt,
        ...(entry.fromVersion !== undefined
          ? { fromVersion: entry.fromVersion }
          : {}),
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
        blobCount: entry.blobCount,
      },
    });
    return;
  }

  if (method === "POST" && path === "/api/v1/maintenance/blobs/scan") {
    const report = maintenance.scanMissingBlobs();
    sendJson(response, 200, { ok: true, status: 200, body: report });
    return;
  }

  if (method === "POST" && path === "/api/v1/maintenance/blobs/recover") {
    const body = await readAndDecode(
      request,
      response,
      RecoverMissingBlobsInputSchema,
      true,
    );
    if (body === null) return;
    const recovered = maintenance.recoverMissingBlobs({
      ...(body.backupId !== undefined ? { backupId: body.backupId } : {}),
      ...(body.blobRefs !== undefined ? { blobRefs: body.blobRefs } : {}),
    });
    sendJson(response, 200, { ok: true, status: 200, body: recovered });
    return;
  }

  if (method === "POST" && path === "/api/v1/maintenance/version-check") {
    const versionRes = await maintenance.checkVersionManual();
    sendJson(response, 200, { ok: true, status: 200, body: versionRes });
    return;
  }

  const sealMatch = /^\/api\/v1\/works\/([^/]+)\/seal$/u.exec(path);
  const rawIdempotencyKey =
    request.headers["idempotency-key"] ?? request.headers["x-arbor-command-id"];
  const commandIdHeader =
    typeof rawIdempotencyKey === "string" && rawIdempotencyKey.trim().length > 0
      ? rawIdempotencyKey.trim()
      : undefined;

  if (method === "POST" && sealMatch !== null) {
    const workId = safeDecodePathSegment(sealMatch[1] ?? "");
    if (workId === null || !/^wrk_[A-Za-z0-9_-]+$/u.test(workId)) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "invalid workId",
          },
        ),
      );
      return;
    }
    const body = await readAndDecode(
      request,
      response,
      SealWorkInputSchema,
      true,
    );
    if (body === null) return;
    const outcome = await maintenance.sealWorkRecord({
      workId,
      reasonCode: (body.reasonCode ??
        "WorkIntegrityCorrupted") as SealedRecordReasonCode,
      auditSummary: body.auditSummary ?? "sealed via operator maintenance API",
      principal,
      ...(commandIdHeader !== undefined ? { commandId: commandIdHeader } : {}),
    });
    if (!outcome.ok) {
      sendProblem(response, problemForCommandFailure(outcome.error));
      return;
    }
    sendJson(response, 200, { ok: true, status: 200, body: outcome.value });
    return;
  }

  const replaceMatch = /^\/api\/v1\/works\/([^/]+)\/replacement$/u.exec(path);
  if (method === "POST" && replaceMatch !== null) {
    const pathWorkId = safeDecodePathSegment(replaceMatch[1] ?? "");
    const body = await readAndDecode(
      request,
      response,
      CreateReplacementWorkInputSchema,
      false,
    );
    if (body === null) return;
    if (pathWorkId !== body.sealedWorkId) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "path workId does not match sealedWorkId",
          },
        ),
      );
      return;
    }
    const outcome = await maintenance.createReplacementWork({
      sealedWorkId: body.sealedWorkId,
      ...(body.objective !== undefined ? { objective: body.objective } : {}),
      confirmFromSealed: body.confirmFromSealed,
      principal,
      ...(commandIdHeader !== undefined ? { commandId: commandIdHeader } : {}),
    });
    if (!outcome.ok) {
      sendProblem(response, problemForCommandFailure(outcome.error));
      return;
    }
    sendJson(response, 200, { ok: true, status: 200, body: outcome.value });
    return;
  }

  const rebindMatch = /^\/api\/v1\/projects\/([^/]+)\/rebind$/u.exec(path);
  if (method === "POST" && rebindMatch !== null) {
    const projectId = safeDecodePathSegment(rebindMatch[1] ?? "");
    if (projectId === null || !/^prj_[A-Za-z0-9_-]+$/u.test(projectId)) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "invalid projectId",
          },
        ),
      );
      return;
    }
    const body = await readAndDecode(
      request,
      response,
      RebindProjectDirectoryInputSchema,
      false,
    );
    if (body === null) return;
    const outcome = await maintenance.rebindProjectDirectory({
      projectId,
      directoryPath: body.directoryPath,
      expectedRevision: body.expectedRevision,
      confirmRebind: body.confirmRebind,
      ...(body.auditSummary !== undefined
        ? { auditSummary: body.auditSummary }
        : {}),
      principal,
      ...(commandIdHeader !== undefined ? { commandId: commandIdHeader } : {}),
    });
    if (!outcome.ok) {
      sendProblem(response, problemForCommandFailure(outcome.error));
      return;
    }
    sendJson(response, 200, { ok: true, status: 200, body: outcome.value });
    return;
  }

  sendProblem(
    response,
    makeProblem("transport/not-found", "not-found", "non-retryable", {
      path,
      method,
    }),
  );
};
