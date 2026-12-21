import type { makeBlobStorePortLive } from "@arbor/blob-local";
import { type ProjectId, parse, WorkspaceId } from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { BlobStorePort } from "@arbor/ports";
import { makeNativePosixSandboxProcessPort } from "@arbor/sandbox-native-posix";
import { Effect } from "effect";
import type { SqlClient as SqlClientService } from "effect/unstable/sql/SqlClient";
import { probeInstalledLinuxSandbox } from "../sandbox/sandbox-linux-capability.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import { defaultArborConfigPath } from "../settings/provider-config.js";
import type { BrowserSandboxBrokerRegistry } from "../transport/headless-browser-launch.js";
import { openNetworkProxyBrokerV2 } from "../transport/network-proxy-broker-v2.js";
import type { SingleWorkspaceConfig } from "./config.js";
import type { DomainEgressRuntimeWiring } from "./domain-egress-wiring.js";

const ALLOWED_GIT_REMOTE_SUBCOMMANDS = new Set([
  "fetch",
  "pull",
  "push",
  "clone",
  "ls-remote",
]);
const SAFE_GIT_GLOBAL_FLAGS_NO_ARG = new Set([
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "-p",
  "--paginate",
]);

/** R1.3: Only direct `git` remote operations without config/helper overrides
 * may be granted host `gitCredentials` / `git-cred.sock`. */
export const isAuthorizedGitRemoteOperation = (context?: {
  readonly executionId?: unknown;
  readonly executable?: string;
  readonly args?: ReadonlyArray<string>;
}): boolean => {
  if (context === undefined || typeof context.executable !== "string") {
    return false;
  }
  if (
    context.executable !== "git" &&
    context.executable !== "/usr/bin/git" &&
    context.executable !== "/bin/git"
  ) {
    return false;
  }
  const args = context.args;
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  for (const arg of args) {
    if (
      arg === "-c" ||
      arg.startsWith("-c") ||
      arg === "--config" ||
      arg.startsWith("--config=") ||
      arg === "-u" ||
      arg.startsWith("-u") ||
      arg === "--config-env" ||
      arg.startsWith("--config-env=") ||
      arg === "--exec" ||
      arg.startsWith("--exec=") ||
      arg === "--exec-path" ||
      arg.startsWith("--exec-path=") ||
      arg === "--upload-pack" ||
      arg.startsWith("--upload-pack=") ||
      arg === "--receive-pack" ||
      arg.startsWith("--receive-pack=") ||
      arg === "--git-dir" ||
      arg.startsWith("--git-dir=") ||
      arg === "--work-tree" ||
      arg.startsWith("--work-tree=")
    ) {
      return false;
    }
  }
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined) break;
    if (arg === "-C") {
      index += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      index += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_FLAGS_NO_ARG.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return false;
    }
    if (!ALLOWED_GIT_REMOTE_SUBCOMMANDS.has(arg)) {
      return false;
    }
    for (let j = index + 1; j < args.length; j += 1) {
      const subArg = args[j] ?? "";
      if (/^(?:ext|fd)::/iu.test(subArg)) {
        return false;
      }
    }
    return true;
  }
  return false;
};

export const createProjectGitCredentialConfig = async (input: {
  readonly configPath: string;
  readonly projectId?: string | undefined;
  readonly executionId?: string | undefined;
  readonly sql?: SqlClientService | undefined;
}) => {
  const settings = makeExternalServiceSettings({
    configPath: input.configPath,
  });
  let resolvedProjectId = input.projectId;
  if (input.sql !== undefined && input.executionId !== undefined) {
    const sql = input.sql;
    const executionId = input.executionId;
    try {
      const rows = await Effect.runPromise(
        withSerializedSqliteRead(
          sql,
          sql.unsafe<{ readonly project_id: string }>(
            "SELECT project_id FROM executions WHERE execution_id = ? LIMIT 1",
            [executionId],
          ),
        ),
      );
      if (typeof rows[0]?.project_id === "string") {
        resolvedProjectId = rows[0].project_id;
      }
    } catch {
      // Leave project scope unresolved rather than widening credentials.
    }
  }
  const disclosure = settings
    .getExternalServiceDisclosure()
    .gitCredentials.filter(
      (entry) =>
        entry.secretConfigured && entry.projectId === resolvedProjectId,
    );
  if (disclosure.length === 0 || resolvedProjectId === undefined) {
    return undefined;
  }
  const hosts = [
    ...new Set(
      disclosure
        .map((entry) => entry.host?.trim().toLowerCase())
        .filter((h): h is string => h !== undefined && h.length > 0),
    ),
  ];
  const scopedProjectId = resolvedProjectId;
  return {
    projectId: scopedProjectId as ProjectId,
    hosts,
    resolveCredential: async ({
      projectId,
      host,
    }: {
      readonly projectId: ProjectId;
      readonly host: string;
    }) => {
      if (String(projectId) !== scopedProjectId) {
        return null;
      }
      const resolved = settings.resolveGitCredential(scopedProjectId, host);
      return resolved === undefined
        ? null
        : {
            username: resolved.username ?? "x-access-token",
            password: resolved.token,
          };
    },
  };
};

const resolveExecutionWorkspaceId = async (
  sql: SqlClientService | undefined,
  executionId: unknown,
): Promise<WorkspaceId | undefined> => {
  if (sql === undefined || executionId === undefined) return undefined;
  try {
    const rows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{ readonly workspace_id: string }>(
          "SELECT workspace_id FROM executions WHERE execution_id = ? LIMIT 1",
          [String(executionId)],
        ),
      ),
    );
    const raw = rows[0]?.workspace_id;
    return typeof raw === "string" && raw.length > 0
      ? parse(WorkspaceId)(raw)
      : undefined;
  } catch {
    return undefined;
  }
};

export const buildNativePosixSandboxPort = (
  config: SingleWorkspaceConfig,
  blobStore: ReturnType<typeof makeBlobStorePortLive>,
  sql?: SqlClientService,
  browserBrokerRegistry?: BrowserSandboxBrokerRegistry,
  domainEgressWiring?: DomainEgressRuntimeWiring,
) =>
  makeNativePosixSandboxProcessPort({
    networkBrokerFactory: async (networkPolicy, protocol = "V2", context) => {
      if (protocol !== "V2") {
        throw new Error("sandbox/network-v1-retired");
      }
      if (
        browserBrokerRegistry !== undefined &&
        context?.executionId !== undefined
      ) {
        const key = String(context.executionId);
        const browserBrokerFactory = browserBrokerRegistry.get(key);
        if (browserBrokerFactory !== undefined) {
          browserBrokerRegistry.delete(key);
          return browserBrokerFactory();
        }
      }
      // DRP-5: Plaintext credentials remain on the host behind git-proxy.sock's
      // strict Git Smart HTTP allowlist and host TLS outbound proxy, so any
      // sandboxed command in a credentialed project may use the bridge.
      const gitCredentials = await createProjectGitCredentialConfig({
        configPath: defaultArborConfigPath(
          config.databaseFile,
          config.explicitConfigPath,
        ),
        projectId:
          config.projectId !== undefined ? String(config.projectId) : undefined,
        executionId:
          context?.executionId !== undefined
            ? String(context.executionId)
            : undefined,
        sql,
      });
      const bridgeRegistry = config.resolvePreviewBridge?.();
      const workspaceId =
        bridgeRegistry !== undefined
          ? await resolveExecutionWorkspaceId(sql, context?.executionId)
          : undefined;
      return openNetworkProxyBrokerV2(networkPolicy, {
        ...(gitCredentials === undefined ? {} : { gitCredentials }),
        ...(bridgeRegistry !== undefined && workspaceId !== undefined
          ? {
              previewBridge: {
                registerControl: (socketPath) =>
                  bridgeRegistry.registerControl(workspaceId, socketPath),
              },
            }
          : {}),
        ...(domainEgressWiring !== undefined &&
        networkPolicy.mode === "Restricted"
          ? {
              authorizeConnect: ({ hostname, port, signal }) =>
                domainEgressWiring.authorizeProxyConnect({
                  executionId: context?.executionId,
                  networkPolicy,
                  isVerificationCopy: context?.isVerificationCopy,
                  hostname,
                  port,
                  signal,
                  sql,
                }),
              authorizeGitReceivePack: ({
                host,
                repoPath,
                targetRepo,
                phase,
                signal,
              }) =>
                domainEgressWiring.authorizeGitReceivePack({
                  executionId: context?.executionId,
                  isVerificationCopy: context?.isVerificationCopy,
                  host,
                  repoPath,
                  targetRepo,
                  phase,
                  signal,
                  sql,
                }),
            }
          : {}),
      });
    },
    linuxProbe: () =>
      probeInstalledLinuxSandbox(config.trustedHostConfigurationSource),
    readVerificationQualificationEvidence: async (ref) => {
      const digest = ref.slice("blob:sha256:".length);
      try {
        const bytes = await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const blobs = yield* BlobStorePort;
              return yield* blobs.get(digest);
            }),
            blobStore,
          ),
        );
        return new TextDecoder().decode(bytes);
      } catch {
        return undefined;
      }
    },
  });
