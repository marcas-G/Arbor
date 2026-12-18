import type { WebSearchPortService } from "@arbor/ports";
import {
  BUILTIN_EXECUTORS,
  makeFetchExecutor,
  makeLoadSkillExecutor,
  makeWebSearchPort,
  type ToolExecutor,
} from "@arbor/tool-runtime";
import { Effect } from "effect";
import {
  type ExternalServiceSettings,
  makeExternalServiceSettings,
} from "../settings/external-service-settings.js";
import { discoverEnabledPluginSkillRoots } from "../settings/mcp-and-plugins.js";
import { makeSkillStateStore } from "../settings/skills-store.js";
import { downloadPublicHttp } from "../transport/public-http-client.js";

export interface ProductionToolExecutorsOptions {
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
  readonly hostConfigDir?: string;
}

export const makeProductionToolExecutors = (
  options?: ProductionToolExecutorsOptions,
): ReadonlyArray<ToolExecutor> =>
  BUILTIN_EXECUTORS.map((executor) => {
    if (executor.name === "fetch") {
      return makeFetchExecutor({ download: downloadPublicHttp });
    }
    if (executor.name === "load_skill") {
      const hostConfigDir = options?.hostConfigDir;
      return makeLoadSkillExecutor({
        isWorkspaceRootTrusted:
          options?.isWorkspaceRootTrusted ?? (() => false),
        resolveExtraSkillRoots: (trustedWorkspaceRoot) =>
          discoverEnabledPluginSkillRoots({
            ...(hostConfigDir !== undefined ? { hostConfigDir } : {}),
            ...(trustedWorkspaceRoot !== undefined
              ? { workspaceRoot: trustedWorkspaceRoot }
              : {}),
          }).map((entry) => entry.rootDir),
        ...(hostConfigDir !== undefined
          ? {
              isSkillEnabled: (skillId) =>
                makeSkillStateStore(hostConfigDir).isEnabled(skillId),
            }
          : {}),
      });
    }
    return executor;
  });

export const productionToolExecutors: ReadonlyArray<ToolExecutor> =
  makeProductionToolExecutors();

/** Production WebSearchPort backed by live ExternalServiceSettings so enabling,
 * updating, or disabling the configured search provider takes effect without a
 * daemon restart and fails closed when unconfigured or disabled. */
export const makeProductionWebSearchPort = (options?: {
  readonly settings?: Pick<
    ExternalServiceSettings,
    "getWebSearchSettings" | "resolveWebSearchApiKey"
  >;
  readonly configPath?: string;
}): WebSearchPortService => ({
  search: (input) =>
    Effect.gen(function* () {
      const { current, apiKey } = yield* Effect.try({
        try: () => {
          const settings =
            options?.settings ??
            makeExternalServiceSettings(
              options?.configPath === undefined
                ? {}
                : { configPath: options.configPath },
            );
          return {
            current: settings.getWebSearchSettings(),
            apiKey: settings.resolveWebSearchApiKey(),
          };
        },
        catch: (err) => ({
          _tag: "WebSearchRequestFailed" as const,
          reason:
            err instanceof Error
              ? `websearch settings error: ${err.message}`
              : `websearch settings error: ${String(err)}`,
        }),
      });
      if (current === null || !current.enabled) {
        return yield* Effect.fail({ _tag: "WebSearchNotConfigured" as const });
      }
      if (apiKey === undefined || apiKey.trim().length === 0) {
        return yield* Effect.fail({ _tag: "WebSearchNotConfigured" as const });
      }
      const endpoint =
        current.endpoint ??
        (current.providerKind === "tavily"
          ? "https://api.tavily.com/search"
          : current.providerKind === "brave"
            ? "https://api.search.brave.com/res/v1/web/search"
            : undefined);
      if (endpoint === undefined || endpoint.trim().length === 0) {
        return yield* Effect.fail({ _tag: "WebSearchNotConfigured" as const });
      }
      return yield* makeWebSearchPort({
        providerKind: current.providerKind,
        endpoint,
        apiKey,
      }).search(input);
    }),
});
