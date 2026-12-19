import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import type { CommandGatewayService } from "@arbor/application";
import { Principal, parse } from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type {
  BlobStorePortService,
  HealthPortService,
  PersistenceHealthProbeService,
  ProjectDirectoryService,
  SandboxProcessPortService,
  SandboxProcessRunner,
  TransactionPortService,
  VerificationRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { MaintenanceService } from "../maintenance/maintenance-service.js";
import type { AttentionAcknowledgmentStore } from "../runtime/attention-acknowledgment-store.js";
import type { LifecycleHooksRuntime } from "../runtime/lifecycle-hooks-runtime.js";
import type { McpToolBridge } from "../runtime/mcp-tool-bridge.js";
import type { RuntimeInfo } from "../runtime/runtime-info.js";
import type { WorkspaceCheckpointAndBridgeManager } from "../runtime/step-checkpoints.js";
import type { WorkspaceDreamingServiceApi } from "../runtime/workspace-dreaming-service.js";
import type { ExternalServiceSettings } from "../settings/external-service-settings.js";
import type { ModelSetup } from "../settings/model-setup.js";
import type { HostProjectDirectories } from "../settings/project-directories.js";
import type { TrustedProjectDirectories } from "../settings/trusted-project-directories.js";
import { type AuthenticatorService, LOCAL_PRINCIPAL } from "./auth.js";
import { makeProblem, unauthenticatedProblem } from "./errors.js";
import type { HttpShell } from "./http.js";
import {
  readJsonBodyResult,
  sendMethodNotAllowed,
  sendStandardJson,
  sendStandardProblem,
} from "./http-standards.js";
import type { InvalidationFanout } from "./invalidation.js";
import type { V1Wave4Handlers } from "./v1-external-service-handlers.js";
import type {
  WorkDiffProvider,
  WorkspaceDiffProvider,
} from "./v1-permission-diff-handlers.js";
import type {
  EnvironmentRecheckDependencies,
  EnvironmentRecheckService,
  WorkspacePreviewGateway,
  WorkspacePreviewLifecycle,
} from "./v1-runtime-preview-handlers.js";
import type { WorkspaceVerifyCommandRunner } from "./v1-workspace-merge-verify-handlers.js";

export interface V1TransportConfig {
  readonly authenticator?: AuthenticatorService | undefined;
  readonly authenticatorConfigured: boolean;
  readonly host?: string | undefined;
  readonly runtimeInfo?: RuntimeInfo;
  readonly health?: HealthPortService | undefined;
  readonly healthProbe?: PersistenceHealthProbeService | undefined;
  readonly modelSetup?: ModelSetup | undefined;
  readonly probeEnvironment?: () => Promise<Readonly<Record<string, unknown>>>;
  readonly environmentService?: EnvironmentRecheckService | undefined;
  readonly environmentDependencies?: EnvironmentRecheckDependencies | undefined;
  readonly previewLifecycle?: WorkspacePreviewLifecycle | undefined;
  readonly previewGateway?: WorkspacePreviewGateway | undefined;
  readonly wave4Handlers?: V1Wave4Handlers | undefined;
  readonly externalServiceSettings?: ExternalServiceSettings | undefined;
  readonly workDiffProvider?: WorkDiffProvider | undefined;
  readonly workspaceDiffProvider?: WorkspaceDiffProvider | undefined;
  readonly workspaces?:
    | Pick<WorkspaceRepositoryService, "findById">
    | undefined;
  readonly tx?: TransactionPortService | undefined;
  readonly blobs?: Pick<BlobStorePortService, "put" | "get"> | undefined;
  readonly workspaceDreaming?: WorkspaceDreamingServiceApi | undefined;
  readonly sandboxProcessPort?: SandboxProcessPortService | undefined;
  readonly verificationRuntimeDirectory?: string | undefined;
  readonly workspaceVerifyCommandRunner?:
    | WorkspaceVerifyCommandRunner
    | undefined;
  readonly gateway?: CommandGatewayService | undefined;
  readonly verifications?: VerificationRepositoryService | undefined;
  readonly principal?: Principal | undefined;
  readonly triggerVerifySpawn?: (() => Promise<void>) | undefined;
  readonly http?: HttpShell | undefined;
  readonly terminalRunner?: SandboxProcessRunner | undefined;
  readonly terminalRunnerForWorkspace?:
    | ((workspaceId: string) => SandboxProcessRunner | undefined)
    | undefined;
  readonly maintenance?: MaintenanceService | undefined;
  readonly databaseFile?: string | undefined;
  readonly blobRoot?: string | undefined;
  readonly sql?: SqlClient | undefined;
  readonly projectDirectories?: HostProjectDirectories | undefined;
  readonly trustedProjectDirectories?: TrustedProjectDirectories | undefined;
  readonly trustRegistryPath?: string | undefined;
  readonly runRecoverySweep?: (() => Promise<void>) | undefined;
  readonly resolveMcpHost?:
    | ((hostname: string) => Promise<ReadonlyArray<string>>)
    | undefined;
  readonly mcpToolBridge?: McpToolBridge | undefined;
  readonly checkpointManager?: WorkspaceCheckpointAndBridgeManager | undefined;
  readonly lifecycleHooksRuntime?: LifecycleHooksRuntime | undefined;
  readonly sseResponses?: Set<ServerResponse> | undefined;
  readonly invalidationFanout?: InvalidationFanout | undefined;
  readonly projectDirectory?: ProjectDirectoryService | undefined;
  readonly attentionAcknowledgments?: AttentionAcknowledgmentStore | undefined;
}

export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export { sendMethodNotAllowed };

export const sendJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void => {
  sendStandardJson(response, status, body, extraHeaders);
};

export const sendProblem = (
  response: ServerResponse,
  problem: Problem,
  extraHeaders?: Readonly<Record<string, string>>,
): void => {
  sendStandardProblem(response, problem, extraHeaders);
};

export const readJsonBody = async (
  request: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<unknown> => {
  const res = await readJsonBodyResult(request, maxBytes);
  return res.ok ? res.body : null;
};

export type StrictJsonReadOutcome =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false };

export const readStrictJsonBody = async (
  request: IncomingMessage,
  response: ServerResponse,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
  options?: { readonly requireObject?: boolean },
): Promise<StrictJsonReadOutcome> => {
  const res = await readJsonBodyResult(request, maxBytes);
  if (!res.ok) {
    if (res.reason === "payload-too-large") {
      sendProblem(
        response,
        makeProblem(
          "transport/payload-too-large",
          "payload-too-large",
          "non-retryable",
        ),
      );
    } else {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid JSON body" },
        ),
      );
    }
    return { ok: false };
  }
  if (
    options?.requireObject === true &&
    res.body !== undefined &&
    (res.body === null ||
      typeof res.body !== "object" ||
      Array.isArray(res.body))
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "JSON object body is required",
      }),
    );
    return { ok: false };
  }
  return { ok: true, body: res.body };
};

export const safeDecodePathSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

export const runSerializedSqlRead = <A>(
  sql: SqlClient,
  body: Effect.Effect<A, unknown>,
): Promise<A> => Effect.runPromise(withSerializedSqliteRead(sql, body));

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

export const extractWorkspaceBoundaryPath = (
  rawBoundary: string | null | undefined,
): string | undefined => {
  if (typeof rawBoundary !== "string") return undefined;
  try {
    const parsed = JSON.parse(rawBoundary) as {
      readonly isolationRoot?: {
        readonly _tag?: string;
        readonly worktreePath?: string;
        readonly copyPath?: string;
        readonly hostRealPath?: string;
      };
      readonly addresses?: ReadonlyArray<{
        readonly _tag?: string;
        readonly path?: string;
      }>;
    };
    const iso = parsed.isolationRoot;
    const isoPath =
      iso?._tag === "IsolatedGitWorktree"
        ? iso.worktreePath
        : iso?._tag === "IsolatedSnapshotCopy"
          ? iso.copyPath
          : iso?._tag === "ProjectRootDirect"
            ? iso.hostRealPath
            : undefined;
    if (typeof isoPath === "string" && isoPath.length > 0) {
      return isoPath;
    }
    return parsed.addresses?.find(
      (entry) =>
        (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
        typeof entry.path === "string" &&
        entry.path.length > 0,
    )?.path;
  } catch {
    return undefined;
  }
};

export const authorizeV1 = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: Pick<
    V1TransportConfig,
    "authenticator" | "authenticatorConfigured" | "host"
  >,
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
