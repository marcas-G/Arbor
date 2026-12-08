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
import { downloadPublicHttp } from "../transport/public-http-client.js";

export interface ProductionToolExecutorsOptions {
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}

export const makeProductionToolExecutors = (
  options?: ProductionToolExecutorsOptions,
): ReadonlyArray<ToolExecutor> =>
  BUILTIN_EXECUTORS.map((executor) => {
    if (executor.name === "fetch") {
      return makeFetchExecutor({ download: downloadPublicHttp });
    }
    if (executor.name === "load_skill") {
      return makeLoadSkillExecutor({
        isWorkspaceRootTrusted:
          options?.isWorkspaceRootTrusted ?? (() => false),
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
    "getExternalServiceDisclosure" | "resolveWebSearchApiKey"
  >;
  readonly configPath?: string;
}): WebSearchPortService => ({
  search: (input) =>
    Effect.suspend(() => {
      const settings =
        options?.settings ??
        makeExternalServiceSettings(
          options?.configPath === undefined
            ? {}
            : { configPath: options.configPath },
        );
      const current = settings.getExternalServiceDisclosure().webSearch;
      if (current === null || !current.enabled) {
        return Effect.fail({ _tag: "WebSearchNotConfigured" as const });
      }
      const apiKey = settings.resolveWebSearchApiKey();
      if (apiKey === undefined || apiKey.trim().length === 0) {
        return Effect.fail({ _tag: "WebSearchNotConfigured" as const });
      }
      const endpoint =
        current.endpoint ??
        (current.providerKind === "tavily"
          ? "https://api.tavily.com/search"
          : current.providerKind === "brave"
            ? "https://api.search.brave.com/res/v1/web/search"
            : undefined);
      if (endpoint === undefined || endpoint.trim().length === 0) {
        return Effect.fail({ _tag: "WebSearchNotConfigured" as const });
      }
      return makeWebSearchPort({
        providerKind: current.providerKind,
        endpoint,
        apiKey,
      }).search(input);
    }),
});
