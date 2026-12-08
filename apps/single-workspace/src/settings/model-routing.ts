import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ModelRoutingConfigDto,
  ModelRoutingRole,
  OllamaModelInfoDto,
} from "@arbor/api-contracts";

/**
 * Role-Based Model Routing (`Planning`, `Execution`, `Subagent`, `Compaction`,
 * `IndependentVerifier`), `apiKeyHelper` metadata, and Ollama Local Model
 * Auto-Discovery (`GET /api/tags`) (Issue 218).
 */

const DEFAULT_ROUTING_CONFIG: ModelRoutingConfigDto = {
  roleBindings: {},
  ollamaBaseUrl: "http://127.0.0.1:11434",
};

export interface ModelRoutingStore {
  readonly read: () => ModelRoutingConfigDto;
  readonly save: (next: ModelRoutingConfigDto) => ModelRoutingConfigDto;
  readonly resolveModelForRole: (
    role: ModelRoutingRole,
    fallbackModelRef: string,
  ) => string;
}

export const makeModelRoutingStore = (
  hostConfigDir: string,
): ModelRoutingStore => {
  const filePath = join(hostConfigDir, "model-routing.json");

  const read = (): ModelRoutingConfigDto => {
    if (!existsSync(filePath)) return DEFAULT_ROUTING_CONFIG;
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<ModelRoutingConfigDto>;
      return {
        roleBindings: parsed.roleBindings ?? {},
        ...(typeof parsed.apiKeyHelperCommand === "string" &&
        parsed.apiKeyHelperCommand.trim().length > 0
          ? { apiKeyHelperCommand: parsed.apiKeyHelperCommand.trim() }
          : {}),
        ollamaBaseUrl:
          typeof parsed.ollamaBaseUrl === "string" &&
          parsed.ollamaBaseUrl.trim().length > 0
            ? parsed.ollamaBaseUrl.trim()
            : DEFAULT_ROUTING_CONFIG.ollamaBaseUrl,
      };
    } catch {
      return DEFAULT_ROUTING_CONFIG;
    }
  };

  return {
    read,
    save: (next) => {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const normalized: ModelRoutingConfigDto = {
        roleBindings: next.roleBindings ?? {},
        ...(typeof next.apiKeyHelperCommand === "string" &&
        next.apiKeyHelperCommand.trim().length > 0
          ? { apiKeyHelperCommand: next.apiKeyHelperCommand.trim() }
          : {}),
        ollamaBaseUrl:
          next.ollamaBaseUrl?.trim() || DEFAULT_ROUTING_CONFIG.ollamaBaseUrl,
      };
      const tmp = `${filePath}.tmp.${randomUUID()}`;
      writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, filePath);
      return normalized;
    },
    resolveModelForRole: (role, fallbackModelRef) => {
      const configured = read().roleBindings[role];
      return typeof configured === "string" && configured.trim().length > 0
        ? configured.trim()
        : fallbackModelRef;
    },
  };
};

export type OllamaFetch = (
  url: string,
  init?: { readonly method?: string; readonly signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

export const discoverOllamaModels = async (
  baseUrl = "http://127.0.0.1:11434",
  fetchImpl?: OllamaFetch,
): Promise<{
  readonly reachable: boolean;
  readonly models: ReadonlyArray<OllamaModelInfoDto>;
}> => {
  const fetchFn: OllamaFetch =
    fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<OllamaFetch>);
  let port = 11434;
  try {
    const parsed = new URL(baseUrl);
    if (
      parsed.hostname !== "127.0.0.1" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "::1"
    ) {
      return { reachable: false, models: [] };
    }
    if (parsed.port.length > 0) {
      const candidate = Number.parseInt(parsed.port, 10);
      if (
        Number.isSafeInteger(candidate) &&
        candidate >= 1 &&
        candidate <= 65535
      ) {
        port = candidate;
      }
    }
  } catch {
    return { reachable: false, models: [] };
  }
  const endpoint = `http://127.0.0.1:${String(port)}/api/tags`;
  try {
    const res = await fetchFn(endpoint, {
      method: "GET",
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { reachable: false, models: [] };
    const parsed = JSON.parse(await res.text()) as {
      readonly models?: ReadonlyArray<{
        readonly name?: string;
        readonly size?: number;
        readonly modified_at?: string;
        readonly details?: { readonly family?: string };
      }>;
    };
    const models: OllamaModelInfoDto[] = Array.isArray(parsed.models)
      ? parsed.models
          .filter((m) => typeof m.name === "string" && m.name.length > 0)
          .map((m) => ({
            name: m.name ?? "",
            sizeBytes: typeof m.size === "number" ? m.size : 0,
            modifiedAt: typeof m.modified_at === "string" ? m.modified_at : "",
            ...(typeof m.details?.family === "string"
              ? { family: m.details.family }
              : {}),
          }))
      : [];
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  }
};
