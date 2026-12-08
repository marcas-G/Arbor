/**
 * Controlled local host surfaces (TR-WPU-V1 §2.2):
 * - `/host-preview`: read/toggle isolated 127.0.0.1 sandbox web preview mapping
 * - `/api/v1/maintenance/*`: SQLite + .blobs backup inventory, manual snapshot, missing-blob scan/recover, and manual version check
 *
 * Domain state mutations continue to go exclusively through `POST /commands`.
 */
import type { Problem } from "@arbor/api-contracts";
import type { ViewFetchOptions, ViewOutcome } from "./transport.js";

export interface SandboxPreviewPortEntry {
  readonly internalPort: number;
  readonly protocol?: "http" | "https" | undefined;
  readonly label?: string | undefined;
  readonly enabled: boolean;
  readonly isolatedOriginUrl: string | null;
  readonly hmrSupported?: boolean | undefined;
  readonly stoppedWithExecution?: boolean | undefined;
}

export interface HostPreviewStatusDto {
  readonly endpointMounted: boolean;
  readonly workspaceId: string;
  readonly ports: ReadonlyArray<SandboxPreviewPortEntry>;
}

export type HostBackupKind = "automatic" | "manual";

export interface HostBackupEntry {
  readonly backupId: string;
  readonly kind: HostBackupKind;
  readonly createdAt: string;
  readonly sizeBytes: number;
  readonly path: string;
  readonly restoreCommand: string;
}

export interface MissingBlobDiagnosticEntry {
  readonly blobHash: string;
  readonly referencedBy?: string | undefined;
  readonly candidateBackupIds: ReadonlyArray<string>;
}

export interface HostBackupsDto {
  readonly endpointMounted: boolean;
  readonly backups: ReadonlyArray<HostBackupEntry>;
  readonly missingBlobs: ReadonlyArray<MissingBlobDiagnosticEntry>;
}

export interface HostBuildInfo {
  readonly currentVersion?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly sandboxQualification?: string | undefined;
}

export interface HostVersionCheckDto {
  readonly endpointMounted: boolean;
  readonly currentVersion?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly sandboxQualification?: string | undefined;
  readonly updateAvailable: boolean;
  readonly latestVersion?: string | undefined;
  readonly releaseSummary?: string | undefined;
  readonly releaseUrl?: string | undefined;
  readonly sha256?: string | undefined;
  readonly upgradeCommand: string;
}

const isSpaHtmlResponse = (response: Response): boolean =>
  response.status === 404 ||
  (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("text/html");

const isUnsupportedDaemonRoute = (
  response: Response,
  parsed: unknown,
): boolean => {
  if (
    response.status !== 400 ||
    typeof parsed !== "object" ||
    parsed === null
  ) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.ok !== false ||
    typeof record.problem !== "object" ||
    record.problem === null
  ) {
    return false;
  }
  const problem = record.problem as Record<string, unknown>;
  const safeDetails =
    typeof problem.safeDetails === "object" && problem.safeDetails !== null
      ? (problem.safeDetails as Record<string, unknown>)
      : null;
  return (
    problem.code === "transport/invalid-request" &&
    typeof safeDetails?.detail === "string" &&
    safeDetails.detail.startsWith("unsupported route ")
  );
};

const hostProblem = (
  code: string,
  category: Problem["category"] = "unavailable",
  retryDisposition: Problem["retryDisposition"] = "retryable",
): Problem => ({
  code,
  category,
  message: code,
  correlationId: null,
  retryDisposition,
  safeDetails: {},
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isProblem = (value: unknown): value is Problem =>
  isRecord(value) &&
  typeof value.code === "string" &&
  typeof value.category === "string" &&
  typeof value.message === "string" &&
  (value.retryDisposition === "retryable" ||
    value.retryDisposition === "non-retryable") &&
  isRecord(value.safeDetails);

/**
 * Security guardrail (Q-012): local preview links may ONLY point to an isolated
 * loopback origin (`127.0.0.1`, `localhost`, or `*.localhost`) over HTTP(S).
 * LAN addresses, external hosts, and `javascript:`/`data:` URIs are rejected.
 */
export const sanitizeLoopbackPreviewUrl = (raw: unknown): string | null => {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === "127.0.0.1" ||
      host === "localhost" ||
      host.endsWith(".localhost");
    return isLoopback ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const parsePortEntry = (raw: unknown): SandboxPreviewPortEntry | null => {
  if (!isRecord(raw)) {
    return null;
  }
  const portNum =
    typeof raw.internalPort === "number"
      ? raw.internalPort
      : typeof raw.port === "number"
        ? raw.port
        : null;
  if (
    portNum === null ||
    !Number.isInteger(portNum) ||
    portNum < 1 ||
    portNum > 65535
  ) {
    return null;
  }
  return {
    internalPort: portNum,
    protocol: raw.protocol === "https" ? "https" : "http",
    ...(typeof raw.label === "string" && raw.label.trim().length > 0
      ? { label: raw.label.trim() }
      : {}),
    enabled: raw.enabled === true,
    isolatedOriginUrl:
      typeof raw.isolatedOriginUrl === "string"
        ? raw.isolatedOriginUrl
        : typeof raw.previewUrl === "string"
          ? raw.previewUrl
          : null,
    hmrSupported: raw.hmrSupported !== false,
    stoppedWithExecution: raw.stoppedWithExecution === true,
  };
};

/**
 * Safely reads optional projected sandbox web service ports from a
 * WorkspaceDetailRes or TreeViewNode DTO without assuming non-frozen fields.
 */
export const extractProjectedPreviewPorts = (
  dto: unknown,
): ReadonlyArray<SandboxPreviewPortEntry> => {
  if (!isRecord(dto)) {
    return [];
  }
  const directCandidates = [
    dto.previewPorts,
    dto.sandboxWebServices,
    isRecord(dto.localPreview) ? dto.localPreview.ports : undefined,
  ];
  for (const candidate of directCandidates) {
    if (Array.isArray(candidate)) {
      return candidate
        .map(parsePortEntry)
        .filter((item): item is SandboxPreviewPortEntry => item !== null);
    }
  }
  return [];
};

const authHeaders = (
  token: string | null,
  jsonBody = false,
): Record<string, string> => ({
  ...(jsonBody ? { "content-type": "application/json" } : {}),
  ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
});

const unwrapEnvelopeBody = (
  parsed: unknown,
  status: number | undefined,
  options: ViewFetchOptions,
  unauthenticatedCode: string,
  invalidResponseCode: string,
):
  | { readonly kind: "body"; readonly body: Record<string, unknown> }
  | { readonly kind: "problem"; readonly problem: Problem } => {
  if (status === 401) {
    const unauth =
      isRecord(parsed) && isProblem(parsed.problem)
        ? parsed.problem
        : hostProblem(unauthenticatedCode, "unauthenticated", "non-retryable");
    options.onUnauthenticated?.(unauth);
    return { kind: "problem", problem: unauth };
  }
  if (isRecord(parsed)) {
    if (parsed.ok === false && isProblem(parsed.problem)) {
      if (parsed.problem.category === "unauthenticated") {
        options.onUnauthenticated?.(parsed.problem);
      }
      return { kind: "problem", problem: parsed.problem };
    }
    if (parsed.ok === true && isRecord(parsed.body)) {
      return { kind: "body", body: parsed.body };
    }
    if (!("ok" in parsed)) {
      return { kind: "body", body: parsed };
    }
  }
  return {
    kind: "problem",
    problem: hostProblem(invalidResponseCode),
  };
};

export const fetchHostPreviewStatus = async (
  projectId: string,
  workspaceId: string,
  options: ViewFetchOptions,
): Promise<ViewOutcome<HostPreviewStatusDto>> => {
  const query = new URLSearchParams({ projectId, workspaceId }).toString();
  let response: Response;
  try {
    response = await fetch(`/host-preview?${query}`, {
      headers: authHeaders(options.token),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, problem: hostProblem("host-preview/fetch-failed") };
  }
  if (isSpaHtmlResponse(response)) {
    return {
      ok: true,
      dto: { endpointMounted: false, workspaceId, ports: [] },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, problem: hostProblem("host-preview/non-json-body") };
  }
  if (isUnsupportedDaemonRoute(response, parsed)) {
    return {
      ok: true,
      dto: { endpointMounted: false, workspaceId, ports: [] },
    };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-preview:unauthenticated",
    "host-preview:invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  const rawPorts = Array.isArray(unwrapped.body.ports)
    ? unwrapped.body.ports
    : null;
  if (rawPorts === null) {
    return {
      ok: true,
      dto: { endpointMounted: false, workspaceId, ports: [] },
    };
  }
  return {
    ok: true,
    dto: {
      endpointMounted: true,
      workspaceId,
      ports: rawPorts
        .map(parsePortEntry)
        .filter((entry): entry is SandboxPreviewPortEntry => entry !== null),
    },
  };
};

export const toggleHostPreviewPort = async (
  request: {
    readonly projectId: string;
    readonly workspaceId: string;
    readonly internalPort: number;
    readonly enabled: boolean;
  },
  options: ViewFetchOptions,
): Promise<ViewOutcome<HostPreviewStatusDto>> => {
  let response: Response;
  try {
    response = await fetch("/host-preview", {
      method: "POST",
      headers: authHeaders(options.token, true),
      body: JSON.stringify(request),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, problem: hostProblem("host-preview/toggle-failed") };
  }
  if (response.status === 404) {
    return {
      ok: true,
      dto: {
        endpointMounted: false,
        workspaceId: request.workspaceId,
        ports: [],
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, problem: hostProblem("host-preview/non-json-body") };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-preview:unauthenticated",
    "host-preview:invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  const rawPorts = Array.isArray(unwrapped.body.ports)
    ? unwrapped.body.ports
    : [];
  return {
    ok: true,
    dto: {
      endpointMounted: true,
      workspaceId: request.workspaceId,
      ports: rawPorts
        .map(parsePortEntry)
        .filter((entry): entry is SandboxPreviewPortEntry => entry !== null),
    },
  };
};

const safeCliRestoreCommand = (path: string, provided: unknown): string => {
  if (typeof provided === "string" && provided.trim().length > 0) {
    return provided.trim();
  }
  const escaped = path.replace(/(["\\$`])/g, "\\$1");
  return `arbor backup restore "${escaped}" --data-dir "<new-dir>"`;
};

const parseBackupEntry = (raw: unknown): HostBackupEntry | null => {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.backupId !== "string" ||
    typeof raw.createdAt !== "string" ||
    typeof raw.sizeBytes !== "number"
  ) {
    return null;
  }
  const path =
    typeof raw.path === "string" && raw.path.trim().length > 0
      ? raw.path
      : raw.backupId;
  const kind: HostBackupKind = raw.kind === "manual" ? "manual" : "automatic";
  return {
    backupId: raw.backupId,
    kind,
    createdAt: raw.createdAt,
    sizeBytes: Math.max(0, raw.sizeBytes),
    path,
    restoreCommand: safeCliRestoreCommand(path, raw.restoreCommand),
  };
};

const parseMissingBlobEntry = (
  raw: unknown,
): MissingBlobDiagnosticEntry | null => {
  if (!isRecord(raw) || typeof raw.blobHash !== "string") return null;
  const candidateBackupIds = Array.isArray(raw.candidateBackupIds)
    ? raw.candidateBackupIds.filter(
        (id): id is string => typeof id === "string",
      )
    : [];
  return {
    blobHash: raw.blobHash,
    ...(typeof raw.referencedBy === "string"
      ? { referencedBy: raw.referencedBy }
      : {}),
    candidateBackupIds,
  };
};

const extractMissingBlobs = (
  body: Record<string, unknown>,
  backups: ReadonlyArray<HostBackupEntry>,
): ReadonlyArray<MissingBlobDiagnosticEntry> => {
  if (Array.isArray(body.missingBlobs)) {
    return body.missingBlobs
      .map(parseMissingBlobEntry)
      .filter((item): item is MissingBlobDiagnosticEntry => item !== null);
  }
  if (Array.isArray(body.missingBlobRefs)) {
    const candidateBackupIds =
      body.recoverable === false ? [] : backups.map((b) => b.backupId);
    return body.missingBlobRefs
      .filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
      .map((blobHash) => ({ blobHash, candidateBackupIds }));
  }
  return [];
};

export const fetchHostBackups = async (
  options: ViewFetchOptions,
): Promise<ViewOutcome<HostBackupsDto>> => {
  let response: Response;
  try {
    response = await fetch("/api/v1/maintenance/backups", {
      headers: authHeaders(options.token),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return {
      ok: false,
      problem: hostProblem("host-maintenance/backups-fetch-failed"),
    };
  }
  if (isSpaHtmlResponse(response)) {
    return {
      ok: true,
      dto: { endpointMounted: false, backups: [], missingBlobs: [] },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      ok: false,
      problem: hostProblem("host-maintenance/backups-non-json"),
    };
  }
  if (isUnsupportedDaemonRoute(response, parsed)) {
    return {
      ok: true,
      dto: { endpointMounted: false, backups: [], missingBlobs: [] },
    };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-maintenance:backups-unauthenticated",
    "host-maintenance:backups-invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  if (!Array.isArray(unwrapped.body.backups)) {
    return {
      ok: true,
      dto: { endpointMounted: false, backups: [], missingBlobs: [] },
    };
  }
  const backups = unwrapped.body.backups
    .map(parseBackupEntry)
    .filter((item): item is HostBackupEntry => item !== null);
  let missingBlobs = extractMissingBlobs(unwrapped.body, backups);
  if (!Array.isArray(unwrapped.body.missingBlobs)) {
    try {
      const scanRes = await fetch("/api/v1/maintenance/blobs/scan", {
        method: "POST",
        headers: authHeaders(options.token),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      if (scanRes.ok) {
        const scanJson = (await scanRes.json()) as unknown;
        const scanUnwrapped = unwrapEnvelopeBody(
          scanJson,
          scanRes.status,
          options,
          "host-maintenance:backups-unauthenticated",
          "host-maintenance:backups-invalid-response",
        );
        if (scanUnwrapped.kind === "body") {
          missingBlobs = extractMissingBlobs(scanUnwrapped.body, backups);
        }
      }
    } catch {
      // Best-effort blob scan; backup inventory remains valid.
    }
  }
  return {
    ok: true,
    dto: { endpointMounted: true, backups, missingBlobs },
  };
};

export const createHostBackupNow = async (
  options: ViewFetchOptions,
): Promise<
  ViewOutcome<{
    readonly created: HostBackupEntry | null;
    readonly inventory: HostBackupsDto;
  }>
> => {
  let response: Response;
  try {
    response = await fetch("/api/v1/maintenance/backups", {
      method: "POST",
      headers: authHeaders(options.token, true),
      body: JSON.stringify({}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return {
      ok: false,
      problem: hostProblem("host-maintenance/backup-create-failed"),
    };
  }
  if (response.status === 404) {
    return {
      ok: true,
      dto: {
        created: null,
        inventory: { endpointMounted: false, backups: [], missingBlobs: [] },
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      ok: false,
      problem: hostProblem("host-maintenance/backup-create-non-json"),
    };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-maintenance:backups-unauthenticated",
    "host-maintenance:backups-invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  const created = parseBackupEntry(
    isRecord(unwrapped.body.created) ? unwrapped.body.created : unwrapped.body,
  );
  const backups = Array.isArray(unwrapped.body.backups)
    ? unwrapped.body.backups
        .map(parseBackupEntry)
        .filter((item): item is HostBackupEntry => item !== null)
    : created === null
      ? []
      : [created];
  const missingBlobs = extractMissingBlobs(unwrapped.body, backups);
  return {
    ok: true,
    dto: {
      created,
      inventory: { endpointMounted: true, backups, missingBlobs },
    },
  };
};

export const restoreMissingHostBlobs = async (
  backupId: string,
  blobHashes: ReadonlyArray<string>,
  options: ViewFetchOptions,
): Promise<
  ViewOutcome<{
    readonly restoredCount: number;
    readonly inventory: HostBackupsDto;
  }>
> => {
  let response: Response;
  try {
    response = await fetch("/api/v1/maintenance/blobs/recover", {
      method: "POST",
      headers: authHeaders(options.token, true),
      body: JSON.stringify({
        backupId,
        blobRefs: blobHashes,
      }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return {
      ok: false,
      problem: hostProblem("host-maintenance/restore-blobs-failed"),
    };
  }
  if (response.status === 404) {
    return {
      ok: false,
      problem: hostProblem(
        "host-maintenance/backups-not-mounted",
        "not-found",
        "non-retryable",
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      ok: false,
      problem: hostProblem("host-maintenance/restore-blobs-non-json"),
    };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-maintenance:backups-unauthenticated",
    "host-maintenance:backups-invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  const restoredCount =
    typeof unwrapped.body.restoredCount === "number"
      ? unwrapped.body.restoredCount
      : Array.isArray(unwrapped.body.recoveredBlobRefs)
        ? unwrapped.body.recoveredBlobRefs.length
        : blobHashes.length;
  const backups = Array.isArray(unwrapped.body.backups)
    ? unwrapped.body.backups
        .map(parseBackupEntry)
        .filter((item): item is HostBackupEntry => item !== null)
    : [];
  const missingBlobs = extractMissingBlobs(unwrapped.body, backups);
  return {
    ok: true,
    dto: {
      restoredCount,
      inventory: { endpointMounted: true, backups, missingBlobs },
    },
  };
};

export const fetchHostVersionCheck = async (
  options: ViewFetchOptions,
): Promise<ViewOutcome<HostVersionCheckDto>> => {
  let response: Response;
  try {
    response = await fetch("/api/v1/maintenance/version-check", {
      method: "POST",
      headers: authHeaders(options.token),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return {
      ok: false,
      problem: hostProblem("host-maintenance/version-check-failed"),
    };
  }
  if (isSpaHtmlResponse(response)) {
    return {
      ok: true,
      dto: {
        endpointMounted: false,
        updateAvailable: false,
        upgradeCommand: "arbor upgrade",
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      ok: false,
      problem: hostProblem("host-maintenance/version-check-non-json"),
    };
  }
  if (isUnsupportedDaemonRoute(response, parsed)) {
    return {
      ok: true,
      dto: {
        endpointMounted: false,
        updateAvailable: false,
        upgradeCommand: "arbor upgrade",
      },
    };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-maintenance:version-check-unauthenticated",
    "host-maintenance:version-check-invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  const body = unwrapped.body;
  return {
    ok: true,
    dto: {
      endpointMounted: true,
      ...(typeof body.currentVersion === "string"
        ? { currentVersion: body.currentVersion }
        : {}),
      ...(typeof body.commitSha === "string"
        ? { commitSha: body.commitSha }
        : {}),
      ...(typeof body.sandboxQualification === "string"
        ? { sandboxQualification: body.sandboxQualification }
        : {}),
      updateAvailable: body.updateAvailable === true,
      ...(typeof body.latestVersion === "string"
        ? { latestVersion: body.latestVersion }
        : {}),
      ...(typeof body.releaseSummary === "string"
        ? { releaseSummary: body.releaseSummary }
        : {}),
      ...(typeof body.releaseUrl === "string" &&
      /^https?:\/\//iu.test(body.releaseUrl.trim())
        ? { releaseUrl: body.releaseUrl.trim() }
        : {}),
      ...(typeof body.sha256 === "string" ? { sha256: body.sha256 } : {}),
      upgradeCommand:
        typeof body.upgradeCommand === "string" &&
        body.upgradeCommand.trim().length > 0
          ? body.upgradeCommand.trim()
          : "arbor upgrade",
    },
  };
};
