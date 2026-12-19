import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProjectDirectoryItem } from "@arbor/api-contracts";
import { PersistenceHealthProbe } from "@arbor/ports";
import { Effect } from "effect";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import {
  findArborConfigFile,
  processExecutionModeOfConfig,
} from "../settings/provider-config.js";
import { makeProblem, unsupportedMediaTypeProblem } from "./errors.js";
import {
  allowedMethodsForKnownV1Path,
  isJsonContentTypeAcceptable,
  sendMethodNotAllowed,
} from "./http-standards.js";
import {
  applyProjectDirectoryEnrichment,
  loadProjectDirectoryEnrichment,
} from "./server/project-directory-enrichment.js";
import {
  handleProjectAttentionActionRoute,
  isProjectAttentionActionRoute,
} from "./v1-attention-actions-handlers.js";
import {
  handleBatch4PlatformRoute,
  isBatch4PlatformRoute,
} from "./v1-batch4-platform-handlers.js";
import {
  handleWave4SettingsRequest,
  isPreSetupWave4SettingsPath,
  isWave4V1Route,
  makeV1Wave4Handlers,
} from "./v1-external-service-handlers.js";
import {
  handleWave5V1Request,
  isWave5V1Route,
} from "./v1-maintenance-sealing-handlers.js";
import {
  handleMcpHooksTerminalRoute,
  isMcpHooksTerminalRoute,
} from "./v1-mcp-hooks-terminal-handlers.js";
import {
  handleMergeStagingRoute,
  isMergeStagingRoute,
} from "./v1-merge-staging-handlers.js";
import {
  handleWave3V1Request,
  isWave3V1Route,
} from "./v1-permission-diff-handlers.js";
import {
  handleWave2V1Route,
  isWave2V1Route,
} from "./v1-runtime-preview-handlers.js";
import {
  handleSkillsSettingsRoute,
  isSkillsSettingsRoute,
} from "./v1-skills-handlers.js";
import {
  authorizeV1,
  bearerToken,
  isLoopbackListenerHost,
  readJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  handleTrustedDirectoriesRequest,
  TRUSTED_DIRECTORIES_V1_PATH,
} from "./v1-trusted-directories-handlers.js";
import {
  handleWorkspaceBlockerDismissRoute,
  isWorkspaceBlockerDismissRoute,
} from "./v1-workspace-blocker-handlers.js";
import {
  handleWorkspaceFilesFinOpsRoute,
  isWorkspaceFilesFinOpsRoute,
} from "./v1-workspace-files-handlers.js";
import {
  handleWorkspaceCheckpointOrGitRoute,
  isWorkspaceCheckpointOrGitRoute,
} from "./v1-workspace-git-pr-handlers.js";
import {
  handleWorkspaceInteractionRoute,
  isWorkspaceInteractionRoute,
} from "./v1-workspace-interactions-handlers.js";
import {
  handleWorkspaceMemoryOrBlobRoute,
  isWorkspaceMemoryOrBlobRoute,
} from "./v1-workspace-memory-handlers.js";
import {
  handleWorkspaceMergeToParentRoute,
  handleWorkspaceVerifyRoute,
  isWorkspaceMergeToParentRoute,
  isWorkspaceVerifyRoute,
} from "./v1-workspace-merge-verify-handlers.js";

export {
  authorizeV1,
  bearerToken,
  isLoopbackListenerHost,
  readJsonBody,
  sendJson,
  sendMethodNotAllowed,
  sendProblem,
  type V1TransportConfig,
};

export const isPreSetupV1Path = (path: string, method: string): boolean =>
  (method === "GET" &&
    (path === "/api/v1/runtime" ||
      path === "/api/v1/health" ||
      path === "/api/v1/environment" ||
      path === "/api/v1/settings/models")) ||
  isPreSetupWave4SettingsPath(path, method);

const sanitizedModelDeployments = (config: V1TransportConfig) => {
  const status = config.modelSetup?.status() ?? {
    configured: false,
    model: null,
  };
  if (config.modelSetup !== undefined && !status.configured) {
    return { configured: false, deployments: [] };
  }
  const hasExplicitConfig =
    process.env.ARBOR_CONFIG !== undefined &&
    process.env.ARBOR_CONFIG.length > 0;
  const loaded =
    config.modelSetup === undefined || hasExplicitConfig
      ? findArborConfigFile()
      : undefined;
  if (loaded?.ok === true) {
    const provider = loaded.config.provider;
    return {
      configured: status.configured,
      deployments: [
        {
          deploymentId: provider.deploymentId,
          modelRef: provider.modelRef,
          ...(provider.endpoint !== undefined
            ? { endpoint: provider.endpoint }
            : {}),
          ...(provider.wireModelName !== undefined
            ? { wireModelName: provider.wireModelName }
            : {}),
          secretConfigured: provider.secret !== undefined,
          isDefault: true,
          ...(provider.reasoning !== undefined
            ? { reasoning: provider.reasoning }
            : {}),
        },
      ],
    };
  }
  if (status.configured) {
    return {
      configured: true,
      deployments: [
        {
          deploymentId: "active-deployment",
          modelRef: status.model ?? "configured-model",
          ...(status.model !== null ? { wireModelName: status.model } : {}),
          secretConfigured: true,
          isDefault: true,
        },
      ],
    };
  }
  return { configured: false, deployments: [] };
};

export const evaluateTransportReadiness = async (
  config: Pick<V1TransportConfig, "health" | "healthProbe">,
) => {
  if (config.health === undefined) {
    return {
      ready: true,
      readiness: {
        dbOpen: true,
        migrationBaseline: true,
        t1RecoveryComplete: true,
      },
    };
  }
  const fallbackProbe = config.healthProbe ?? {
    probe: () =>
      Effect.succeed({
        dbOpen: false,
        migrationBaseline: false,
        t1RecoveryComplete: false,
      }),
  };
  const readiness = await Effect.runPromise(
    config.health
      .readiness()
      .pipe(Effect.provideService(PersistenceHealthProbe, fallbackProbe)),
  );
  const ready =
    readiness.dbOpen &&
    readiness.migrationBaseline &&
    readiness.t1RecoveryComplete;
  return { ready, readiness };
};

const dispatchSecondaryV1Routes = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  dispatchMethod: string,
  principal: Parameters<typeof handleProjectAttentionActionRoute>[4],
  config: V1TransportConfig,
): Promise<boolean> => {
  if (isWorkspaceInteractionRoute(path)) {
    if (
      await handleWorkspaceInteractionRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
      )
    ) {
      return true;
    }
  }
  if (isWorkspaceMergeToParentRoute(path)) {
    if (
      await handleWorkspaceMergeToParentRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
        { alreadyAuthorized: true },
      )
    ) {
      return true;
    }
  }
  if (isWorkspaceVerifyRoute(path)) {
    if (
      await handleWorkspaceVerifyRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
        { alreadyAuthorized: true },
      )
    ) {
      return true;
    }
  }
  if (isMergeStagingRoute(path)) {
    if (
      await handleMergeStagingRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
      )
    ) {
      return true;
    }
  }
  if (isWorkspaceBlockerDismissRoute(path)) {
    if (
      await handleWorkspaceBlockerDismissRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
        { alreadyAuthorized: true },
      )
    ) {
      return true;
    }
  }
  if (isProjectAttentionActionRoute(path)) {
    if (
      await handleProjectAttentionActionRoute(
        request,
        response,
        path,
        dispatchMethod,
        principal,
        config,
      )
    ) {
      return true;
    }
  }
  if (isWorkspaceMemoryOrBlobRoute(path)) {
    if (
      await handleWorkspaceMemoryOrBlobRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
      )
    ) {
      return true;
    }
  }
  if (isWorkspaceCheckpointOrGitRoute(path)) {
    if (
      await handleWorkspaceCheckpointOrGitRoute(
        request,
        response,
        path,
        dispatchMethod,
        principal,
        config,
      )
    ) {
      return true;
    }
  }
  if (isSkillsSettingsRoute(path)) {
    if (
      await handleSkillsSettingsRoute(
        request,
        response,
        path,
        dispatchMethod,
        config,
      )
    ) {
      return true;
    }
  }
  return false;
};

export const handleV1Request = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<void> => {
  const dispatchMethod = method === "HEAD" ? "GET" : method;
  const principal = await authorizeV1(request, response, config);
  if (principal === null) return;

  if (
    config.modelSetup?.configured === false &&
    !isPreSetupV1Path(path, dispatchMethod)
  ) {
    sendProblem(
      response,
      makeProblem("model/configuration-required", "unavailable", "retryable"),
    );
    return;
  }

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

  // Resolve 404 Not Found and 405 Method Not Allowed before 415 Content-Type checks.
  const allowed = allowedMethodsForKnownV1Path(path);
  if (allowed === null) {
    sendProblem(
      response,
      makeProblem("transport/not-found", "not-found", "non-retryable", {
        path,
        method,
      }),
    );
    return;
  }
  if (!allowed.includes(dispatchMethod)) {
    sendMethodNotAllowed(response, allowed);
    return;
  }

  if (
    (method === "POST" || method === "PUT" || method === "PATCH") &&
    !isJsonContentTypeAcceptable(request)
  ) {
    sendProblem(
      response,
      unsupportedMediaTypeProblem(request.headers["content-type"] ?? ""),
    );
    return;
  }

  if (dispatchMethod === "GET" && path === "/api/v1/health") {
    const { ready, readiness } = await evaluateTransportReadiness(config);
    if (!ready) {
      sendJson(response, 503, {
        ok: false,
        status: 503,
        problem: makeProblem("health/not-ready", "unavailable", "retryable", {
          dbOpen: readiness.dbOpen,
          migrationBaseline: readiness.migrationBaseline,
          t1RecoveryComplete: readiness.t1RecoveryComplete,
        }),
        body: {
          readiness,
          runtime: config.runtimeInfo ?? null,
          modelSetup: config.modelSetup?.status() ?? null,
        },
      });
      return;
    }
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        readiness,
        runtime: config.runtimeInfo ?? null,
        modelSetup: config.modelSetup?.status() ?? null,
      },
    });
    return;
  }

  if (dispatchMethod === "GET" && path === "/api/v1/runtime") {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        runtime: config.runtimeInfo ?? null,
        modelSetup: config.modelSetup?.status() ?? null,
      },
    });
    return;
  }

  if (dispatchMethod === "GET" && path === "/api/v1/projects") {
    let baseProjects: ReadonlyArray<ProjectDirectoryItem>;
    try {
      if (config.projectDirectory !== undefined) {
        const listed = await Effect.runPromise(config.projectDirectory.list());
        const paths = new Map<string, string | undefined>();
        if (
          config.projectDirectories !== undefined &&
          config.sql !== undefined
        ) {
          const boundaries = await runSerializedSqlRead(
            config.sql,
            config.sql.unsafe<{
              readonly project_id: string;
              readonly resource_boundary: string;
            }>(
              "SELECT p.project_id, w.resource_boundary FROM projects p JOIN workspaces w ON w.workspace_id = p.root_workspace_id",
            ),
          );
          for (const row of boundaries) {
            try {
              const boundary = JSON.parse(row.resource_boundary) as {
                addresses?: ReadonlyArray<{ _tag?: string; path?: string }>;
              };
              const filePath = boundary?.addresses?.find(
                (address) =>
                  address._tag === "FileTree" &&
                  typeof address.path === "string",
              )?.path;
              paths.set(row.project_id, filePath);
            } catch {
              paths.set(row.project_id, undefined);
            }
          }
        }
        baseProjects = listed.map((row) => ({
          projectId: row.projectId,
          name: row.name,
          lifecycle: row.lifecycle,
          rootWorkspaceId: row.rootWorkspaceId,
          revision: row.revision,
          updatedAt: row.updatedAt,
          resourceSource: row.resourceSource,
          ...(config.projectDirectories === undefined
            ? {}
            : { directoryPath: paths.get(row.projectId) ?? null }),
        }));
      } else if (config.sql !== undefined) {
        const rows = await runSerializedSqlRead(
          config.sql,
          config.sql.unsafe<{
            readonly project_id: string;
            readonly name: string;
            readonly lifecycle: "Open" | "Closed";
            readonly root_workspace_id: string;
            readonly revision: number;
            readonly updated_at: string;
          }>(
            "SELECT project_id, name, lifecycle, root_workspace_id, revision, updated_at FROM projects ORDER BY updated_at DESC, project_id ASC",
          ),
        );
        baseProjects = rows.map((row) => ({
          projectId: row.project_id,
          name: row.name,
          lifecycle: row.lifecycle,
          rootWorkspaceId: row.root_workspace_id,
          revision: Number(row.revision),
          updatedAt: row.updated_at,
          resourceSource: { _tag: "LegacyUnknown" as const },
        }));
      } else {
        baseProjects = [];
      }
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to load project directory",
        }),
      );
      return;
    }
    const enrichment = await loadProjectDirectoryEnrichment(config.sql);
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        projects: applyProjectDirectoryEnrichment(baseProjects, enrichment),
      },
    });
    return;
  }

  if (dispatchMethod === "GET" && path === "/api/v1/environment") {
    if (config.environmentService !== undefined) {
      await handleWave2V1Route(request, response, path, dispatchMethod, config);
      return;
    }
    const hasExplicitConfig =
      process.env.ARBOR_CONFIG !== undefined &&
      process.env.ARBOR_CONFIG.length > 0;
    const modelStatus = config.modelSetup?.status();
    const isUnconfigured =
      config.modelSetup !== undefined &&
      (!config.modelSetup.configured || modelStatus?.configured === false);
    const loaded =
      isUnconfigured && !hasExplicitConfig ? undefined : findArborConfigFile();
    const processExecutionMode =
      loaded?.ok === true
        ? processExecutionModeOfConfig(loaded.config)
        : "Disabled";
    const sandbox =
      config.probeEnvironment !== undefined
        ? await config.probeEnvironment()
        : null;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        platform: process.platform,
        arch: process.arch,
        processExecutionMode,
        sandbox,
      },
    });
    return;
  }

  if (isWave2V1Route(path, dispatchMethod)) {
    const handled = await handleWave2V1Route(
      request,
      response,
      path,
      dispatchMethod,
      config,
    );
    if (handled) return;
  }

  if (path === TRUSTED_DIRECTORIES_V1_PATH) {
    const handled = await handleTrustedDirectoriesRequest(
      request,
      response,
      dispatchMethod,
      principal,
      config,
    );
    if (handled) return;
  }

  if (isWave3V1Route(path, dispatchMethod)) {
    const handled = await handleWave3V1Request(
      request,
      response,
      path,
      dispatchMethod,
      config,
      String(principal),
    );
    if (handled) return;
  }

  if (isWave4V1Route(path, dispatchMethod)) {
    const hasExplicitWave4 =
      config.wave4Handlers !== undefined ||
      config.externalServiceSettings !== undefined;
    if (
      !hasExplicitWave4 &&
      dispatchMethod === "GET" &&
      path === "/api/v1/settings/models"
    ) {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: sanitizedModelDeployments(config),
      });
      return;
    }
    const handlers =
      config.wave4Handlers ??
      makeV1Wave4Handlers(
        config.externalServiceSettings ??
          makeExternalServiceSettings({
            ...(config.modelSetup?.configPath !== undefined
              ? { configPath: config.modelSetup.configPath }
              : {}),
            ...(config.modelSetup?.firstRunProcessExecutionMode !== undefined
              ? {
                  firstRunProcessExecutionMode:
                    config.modelSetup.firstRunProcessExecutionMode,
                }
              : {}),
            onConfiguredChange: (configured) => {
              config.modelSetup?.notifyConfiguredChange?.(configured);
            },
          }),
      );
    const handled = await handleWave4SettingsRequest(
      request,
      response,
      path,
      dispatchMethod,
      handlers,
      { isConfigured: () => config.modelSetup?.configured !== false },
    );
    if (handled) return;
  }

  if (isWorkspaceFilesFinOpsRoute(path)) {
    const handled = await handleWorkspaceFilesFinOpsRoute(
      request,
      response,
      path,
      dispatchMethod,
      config,
    );
    if (handled) return;
  }

  if (isMcpHooksTerminalRoute(path)) {
    const handled = await handleMcpHooksTerminalRoute(
      request,
      response,
      path,
      dispatchMethod,
      config,
    );
    if (handled) return;
  }

  if (isBatch4PlatformRoute(path)) {
    const handled = await handleBatch4PlatformRoute(
      request,
      response,
      path,
      dispatchMethod,
      config,
    );
    if (handled) return;
  }

  if (
    await dispatchSecondaryV1Routes(
      request,
      response,
      path,
      dispatchMethod,
      principal,
      config,
    )
  ) {
    return;
  }

  if (isWave5V1Route(dispatchMethod, path)) {
    await handleWave5V1Request(request, response, path, dispatchMethod, config);
    return;
  }

  sendMethodNotAllowed(response, allowed);
};
