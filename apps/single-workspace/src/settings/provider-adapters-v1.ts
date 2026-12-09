import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ModelCatalog,
  ModelDeployment,
  PortableModelRequest,
  ProtocolAdapter,
  ProviderExecutionPolicyOverrides,
  ProviderReasoningConfig,
  ProviderRegistry,
  ResolvedModelBinding,
  ResolveModelBindingError,
  SecretRef,
} from "@arbor/ports";
import {
  makeProviderRegistry,
  resolvedModelBindingFingerprint,
  resolveModelBinding,
  secretRef,
} from "@arbor/ports";
import {
  anthropicEndpointOf,
  anthropicRequestBody,
  providerAnthropicAdapter,
  readAnthropicSse,
} from "@arbor/provider-anthropic";
import {
  geminiEndpointOf,
  geminiRequestBody,
  providerGeminiAdapter,
  readGeminiSse,
} from "@arbor/provider-gemini";
import {
  openAIResponsesEndpointOf,
  openAIResponsesRequestBody,
  providerOpenaiResponsesAdapter,
  readOpenAIResponsesSse,
} from "@arbor/provider-openai-responses";

export const V1_PROTOCOL_FAMILIES = [
  "openai-responses",
  "anthropic-messages",
  "gemini-generate-content",
] as const;
export type V1ProviderProtocolFamily = (typeof V1_PROTOCOL_FAMILIES)[number];
export const LEGACY_REMOVED_PROTOCOL_FAMILIES = [
  "openai-chat-completions",
  "openai-chat-completions-sse",
  "openai-compatible",
] as const;
export const validateV1ProtocolFamily = (
  raw: string,
):
  | { readonly ok: true; readonly protocolFamily: V1ProviderProtocolFamily }
  | { readonly ok: false; readonly reason: string } => {
  if ((V1_PROTOCOL_FAMILIES as ReadonlyArray<string>).includes(raw)) {
    return { ok: true, protocolFamily: raw as V1ProviderProtocolFamily };
  }
  if (
    (LEGACY_REMOVED_PROTOCOL_FAMILIES as ReadonlyArray<string>).includes(raw)
  ) {
    return {
      ok: false,
      reason: `Legacy protocolFamily "${raw}" is no longer supported. Reconfigure with "openai-responses", "anthropic-messages", or "gemini-generate-content".`,
    };
  }
  return {
    ok: false,
    reason: `Unsupported protocolFamily "${raw}". Use "openai-responses", "anthropic-messages", or "gemini-generate-content".`,
  };
};
export type V1AdapterId =
  | "provider-openai-responses"
  | "provider-anthropic"
  | "provider-gemini";
export type V1InternalProtocolFamily =
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate-content";
export type V1QualificationBadge = "Verified" | "Experimental";
export type WebSearchProviderKind = "tavily" | "brave" | "custom-json";
export interface V1ModelDeploymentDto {
  readonly deploymentId: string;
  readonly label?: string | null | undefined;
  readonly protocolFamily: V1ProviderProtocolFamily;
  readonly modelRef: string;
  readonly endpoint: string;
  readonly wireModelName?: string | undefined;
  readonly secretConfigured: boolean;
  readonly secretHint?: string | undefined;
  readonly qualificationBadge: V1QualificationBadge;
  readonly isDefault: boolean;
  readonly lastCheckStatus?: "ok" | "failed" | "untested" | undefined;
  readonly reasoning?: V1ProviderReasoningConfig | undefined;
}
export interface V1UpsertModelDeploymentInput {
  readonly deploymentId?: string | undefined;
  readonly label?: string | null | undefined;
  readonly protocolFamily: V1ProviderProtocolFamily;
  readonly modelRef: string;
  readonly endpoint: string;
  readonly wireModelName?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly reasoning?: V1ProviderReasoningConfig | undefined;
  readonly setAsDefault?: boolean | undefined;
}
export type V1TestModelDeploymentInput = {
  readonly [K in keyof Omit<V1UpsertModelDeploymentInput, "setAsDefault">]?:
    | V1UpsertModelDeploymentInput[K]
    | undefined;
};
export interface V1WebSearchSettingsDto {
  readonly providerKind: WebSearchProviderKind;
  readonly endpoint?: string | undefined;
  readonly secretConfigured: boolean;
  readonly enabled: boolean;
}
export interface V1UpsertWebSearchSettingsInput {
  readonly providerKind: WebSearchProviderKind;
  readonly endpoint?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly enabled: boolean;
}
export interface V1GitHttpsCredentialDto {
  readonly projectId: string;
  readonly host: string;
  readonly username?: string | undefined;
  readonly secretConfigured: boolean;
}
export interface V1UpsertGitHttpsCredentialInput {
  readonly projectId: string;
  readonly host: string;
  readonly username?: string | undefined;
  readonly token?: string | undefined;
}
export interface V1ExternalServiceDisclosureDto {
  readonly providers: ReadonlyArray<
    Pick<
      V1ModelDeploymentDto,
      "deploymentId" | "protocolFamily" | "endpoint" | "qualificationBadge"
    >
  >;
  readonly webSearch: Omit<V1WebSearchSettingsDto, "secretConfigured"> | null;
  readonly gitCredentials: ReadonlyArray<
    Pick<V1GitHttpsCredentialDto, "projectId" | "host" | "secretConfigured">
  >;
}
export interface V1ProviderReasoningConfig {
  readonly dialect: "openai" | "deepseek" | "qwen" | "anthropic" | "gemini";
  readonly effort?: "none" | "low" | "medium" | "high" | "xhigh" | undefined;
  readonly enabled?: boolean | undefined;
}
export interface QualifiedModelManifestEntry {
  readonly deploymentId: string;
  readonly adapterId: V1AdapterId;
  readonly protocolFamily: V1ProviderProtocolFamily;
  readonly internalProtocolFamily: V1InternalProtocolFamily;
  readonly modelRef: string;
  readonly wireModelName: string;
  readonly endpoint: string;
  readonly bindingFingerprint: string;
  readonly protocolBindingFingerprint: string;
  readonly allowCustomDeploymentId?: boolean;
  readonly l3Status:
    | "PROVEN"
    | "NOT_RUN"
    | "FAILED"
    | "UNSUPPORTED"
    | "DECLARED";
  readonly capabilities: ReadonlyArray<string>;
}
export interface QualifiedModelsManifest {
  readonly schemaVersion: 1;
  readonly releaseTarget: string;
  readonly generatedAt: string;
  readonly entries: ReadonlyArray<QualifiedModelManifestEntry>;
}
export interface V1DeploymentBindingInput {
  readonly deploymentId: string;
  readonly protocolFamily: V1ProviderProtocolFamily;
  readonly modelRef: string;
  readonly endpoint?: string;
  readonly wireModelName?: string;
  readonly secretRef?: SecretRef;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
  readonly reasoning?: V1ProviderReasoningConfig;
}
export interface V1ProbeDeploymentOptions {
  readonly deploymentId: string;
  readonly protocolFamily: V1ProviderProtocolFamily;
  readonly modelRef: string;
  readonly endpoint: string;
  readonly wireModelName?: string;
  readonly apiKey?: string;
  readonly reasoning?: V1ProviderReasoningConfig;
  readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly manifest?: QualifiedModelsManifest;
  readonly catalog?: ModelCatalog;
}
export interface V1ProbeDeploymentResult {
  readonly ok: boolean;
  readonly qualificationBadge: V1QualificationBadge;
  readonly bindingFingerprint: string;
  readonly checkedAt: string;
  readonly problemCode?: string;
}
export type ResolveV1BindingResult =
  | {
      readonly ok: true;
      readonly binding: ResolvedModelBinding;
      readonly bindingFingerprint: string;
      readonly protocolBindingFingerprint: string;
    }
  | { readonly ok: false; readonly error: ResolveModelBindingError };

export const V1_NATIVE_PROVIDER_ADAPTERS: ReadonlyArray<ProtocolAdapter> = [
  providerOpenaiResponsesAdapter,
  providerAnthropicAdapter,
  providerGeminiAdapter,
];
export const v1ProviderRegistry: ProviderRegistry = makeProviderRegistry(
  V1_NATIVE_PROVIDER_ADAPTERS,
);
export const CANONICAL_PROTOCOL_DEPLOYMENT_ID = "canonical-protocol-binding";

const MAP: Record<
  V1ProviderProtocolFamily,
  {
    readonly adapterId: V1AdapterId;
    readonly internal: V1InternalProtocolFamily;
  }
> = {
  "openai-responses": {
    adapterId: "provider-openai-responses",
    internal: "openai-responses",
  },
  "anthropic-messages": {
    adapterId: "provider-anthropic",
    internal: "anthropic-messages",
  },
  "gemini-generate-content": {
    adapterId: "provider-gemini",
    internal: "gemini-generate-content",
  },
};
export const adapterIdForV1ProtocolFamily = (
  f: V1ProviderProtocolFamily,
): V1AdapterId => MAP[f].adapterId;
export const internalProtocolFamilyForV1 = (
  f: V1ProviderProtocolFamily,
): V1InternalProtocolFamily => MAP[f].internal;
export const v1ProtocolFamilyFromAdapterId = (id: string) =>
  V1_PROTOCOL_FAMILIES.find((f) => MAP[f].adapterId === id);
export const v1ProtocolFamilyFromInternal = (internal: string) =>
  V1_PROTOCOL_FAMILIES.find((f) => MAP[f].internal === internal);

const COMPAT = {
  operationKinds: ["Inference", "CompactionSummary"] as const,
  inputItemKinds: [
    "Message",
    "ToolCall",
    "ToolResult",
    "ControlResult",
    "ContextUpdate",
    "ReasoningAttachment",
    "AttachmentRef",
  ] as const,
};
const prof = (
  modelRef: string,
  adapterId: V1AdapterId,
  family: string,
  contextWindow: number,
  outputCeiling: number,
  r: boolean,
  price?: string,
) => ({
  modelRef,
  adapterId,
  capability: {
    modelRef,
    family,
    contextWindow,
    outputCeiling,
    toolProtocol: "json",
    ...(r ? { portableRequestCompatibility: COMPAT } : {}),
    capabilities: r ? ["text", "tools", "reasoning"] : ["text", "tools"],
  },
  ...(price ? { priceSheetVersion: price } : {}),
});
export const V1_NATIVE_MODEL_CATALOG: ModelCatalog = {
  defaultModelRef: "model-openai-responses",
  entries: [
    prof(
      "model-openai-responses",
      "provider-openai-responses",
      "openai-responses",
      200000,
      16384,
      true,
    ),
    prof(
      "model-anthropic",
      "provider-anthropic",
      "anthropic",
      200000,
      16384,
      true,
    ),
    prof("model-gemini", "provider-gemini", "gemini", 1000000, 16384, true),
  ],
};
export const v1ProtocolFamilyFromModelRef = (
  modelRef: string,
  catalog = V1_NATIVE_MODEL_CATALOG,
): V1ProviderProtocolFamily | undefined => {
  const e = catalog.entries.find((i) => i.modelRef === modelRef);
  if (e) return v1ProtocolFamilyFromAdapterId(e.adapterId);
  if (
    /^model-(?:deepseek|qwen|openrouter|zhipu|kimi|minimax)/u.test(modelRef)
  ) {
    return "anthropic-messages";
  }
  return /^model-openai/u.test(modelRef) ? "openai-responses" : undefined;
};

const opt = <K extends string, V>(k: K, v: V | undefined): { [P in K]?: V } =>
  v === undefined ? {} : ({ [k]: v } as { [P in K]?: V });
export const toPortsReasoningConfig = (
  r: V1ProviderReasoningConfig | undefined,
): ProviderReasoningConfig | undefined =>
  r
    ? {
        dialect: r.dialect as ProviderReasoningConfig["dialect"],
        ...opt("effort", r.effort),
        ...opt("enabled", r.enabled),
      }
    : undefined;
export const protocolBindingFingerprintOf = (b: ResolvedModelBinding): string =>
  resolvedModelBindingFingerprint({
    ...b,
    deployment: {
      ...b.deployment,
      deploymentId: CANONICAL_PROTOCOL_DEPLOYMENT_ID,
    },
  });

export const resolveV1DeploymentBinding = (
  dep: V1DeploymentBindingInput,
  catalog = V1_NATIVE_MODEL_CATALOG,
): ResolveV1BindingResult => {
  const aid = adapterIdForV1ProtocolFamily(dep.protocolFamily);
  const hit = catalog.entries.find((e) => e.modelRef === dep.modelRef);
  if (hit && hit.adapterId !== aid)
    return {
      ok: false,
      error: {
        _tag: "AdapterModelMismatch",
        modelRef: dep.modelRef,
        adapterId: aid,
        catalogAdapterId: hit.adapterId,
      },
    };
  let eff = catalog;
  if (!hit) {
    const base =
      catalog.entries.find((e) => e.adapterId === aid) ??
      V1_NATIVE_MODEL_CATALOG.entries.find((e) => e.adapterId === aid);
    if (!base)
      return { ok: false, error: { _tag: "UnknownAdapter", adapterId: aid } };
    eff = {
      ...catalog,
      entries: [
        ...catalog.entries,
        {
          ...base,
          modelRef: dep.modelRef,
          capability: { ...base.capability, modelRef: dep.modelRef },
        },
      ],
    };
  }
  const portsDep: ModelDeployment = {
    deploymentId: dep.deploymentId,
    modelRef: dep.modelRef,
    ...opt("endpoint", dep.endpoint),
    ...opt("wireModelName", dep.wireModelName),
    ...opt("secretRef", dep.secretRef),
    ...opt("executionPolicyOverrides", dep.executionPolicyOverrides),
    ...opt("extraHeaders", dep.extraHeaders),
    ...opt("reasoning", toPortsReasoningConfig(dep.reasoning)),
  };
  const res = resolveModelBinding(v1ProviderRegistry, eff, portsDep);
  return "_tag" in res
    ? { ok: false, error: res }
    : {
        ok: true,
        binding: res,
        bindingFingerprint: resolvedModelBindingFingerprint(res),
        protocolBindingFingerprint: protocolBindingFingerprintOf(res),
      };
};

export const computeV1DeploymentFingerprints = (
  dep: V1DeploymentBindingInput,
  catalog = V1_NATIVE_MODEL_CATALOG,
): ResolveV1BindingResult =>
  resolveV1DeploymentBinding(
    { ...dep, secretRef: dep.secretRef ?? secretRef("arbor:probe-binding") },
    catalog,
  );

let cachedManifest: QualifiedModelsManifest | undefined;
export const loadQualifiedModelsManifest = (): QualifiedModelsManifest => {
  if (cachedManifest) return cachedManifest;
  for (const p of [
    join(import.meta.dirname, "..", "qualified-models.manifest.json"),
    join(
      import.meta.dirname,
      "..",
      "..",
      "src",
      "qualified-models.manifest.json",
    ),
  ]) {
    if (existsSync(p)) {
      cachedManifest = JSON.parse(
        readFileSync(p, "utf8"),
      ) as QualifiedModelsManifest;
      return cachedManifest;
    }
  }
  return {
    schemaVersion: 1,
    releaseTarget: "1.0.0",
    generatedAt: new Date(0).toISOString(),
    entries: [],
  };
};

export const evaluateQualificationBadge = (
  binding: ResolvedModelBinding,
  manifest = loadQualifiedModelsManifest(),
): V1QualificationBadge => {
  const [fp, pfp] = [
    resolvedModelBindingFingerprint(binding),
    protocolBindingFingerprintOf(binding),
  ];
  const match = manifest.entries.find(
    (e) =>
      e.l3Status === "PROVEN" &&
      (e.bindingFingerprint === fp ||
        (e.allowCustomDeploymentId === true &&
          e.protocolBindingFingerprint === pfp)),
  );
  return match ? "Verified" : "Experimental";
};

export const isLoopbackHost = (h: string): boolean => {
  const l = h.toLowerCase();
  return l === "localhost" || l === "127.0.0.1" || l === "[::1]";
};
export const isSafeServiceEndpoint = (value: string): value is string => {
  const t = value.trim();
  if (!t || /[\\?#]/u.test(t)) return false;
  const m = /^(https?):\/\/([^/?#\s]+?)(\/[^?#\s]*)?$/iu.exec(t);
  const hp =
    m && !(m[2] ?? "").includes("@")
      ? /^(\[[0-9a-f:.]+\]|[^:[\]\s]+)(?::([0-9]{1,5}))?$/iu.exec(m[2] ?? "")
      : null;
  if (!m || !hp) return false;
  const [host, port] = [hp[1] ?? "", hp[2]];
  if (
    !host.startsWith("[") &&
    (host.startsWith(".") || host.endsWith(".") || host.includes(".."))
  )
    return false;
  if (
    port !== undefined &&
    (!Number.isInteger(Number(port)) ||
      Number(port) < 1 ||
      Number(port) > 65535)
  )
    return false;
  return (m[1] ?? "").toLowerCase() === "https" || isLoopbackHost(host);
};

const WIRE: Record<
  V1ProviderProtocolFamily,
  {
    url: (b: string, m: string) => string;
    auth: (k: string) => Record<string, string>;
    body: (
      m: string,
      q: PortableModelRequest,
      r?: ProviderReasoningConfig,
    ) => Record<string, unknown>;
  }
> = {
  "openai-responses": {
    url: (b) => openAIResponsesEndpointOf(b),
    auth: (k) => ({ authorization: `Bearer ${k}` }),
    body: openAIResponsesRequestBody,
  },
  "anthropic-messages": {
    url: (b) => anthropicEndpointOf(b),
    auth: (k) => ({ "anthropic-version": "2023-06-01", "x-api-key": k }),
    body: anthropicRequestBody,
  },
  "gemini-generate-content": {
    url: (b, m) => geminiEndpointOf(b, m),
    auth: (k) => ({ "x-goog-api-key": k }),
    body: geminiRequestBody,
  },
};

const verifyProbe = async (
  family: V1ProviderProtocolFamily,
  response: Response,
): Promise<boolean> => {
  const isSse = (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("text/event-stream");
  if (!isSse) {
    const raw = await response.text();
    if (!/^\s*(?:data|event):/u.test(raw)) {
      try {
        const rec = JSON.parse(raw) as unknown;
        if (typeof rec !== "object" || rec === null || Array.isArray(rec))
          return false;
        const o = rec as Record<string, unknown>;
        if ("error" in o && o.error != null) return false;
        if (family === "openai-responses")
          return (
            typeof o.id === "string" ||
            Array.isArray(o.output) ||
            typeof o.output_text === "string"
          );
        return family === "anthropic-messages"
          ? o.type === "message" || Array.isArray(o.content)
          : Array.isArray(o.candidates);
      } catch {
        return false;
      }
    }
    response = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(raw));
          c.close();
        },
      }),
      { status: 200 },
    );
  }
  const body = response.body as
    | import("node:stream/web").ReadableStream<Uint8Array>
    | null;
  const iter: AsyncIterable<{ readonly type: string }> =
    family === "openai-responses"
      ? readOpenAIResponsesSse(body)
      : family === "anthropic-messages"
        ? readAnthropicSse(
            { ok: true, status: response.status, body },
            { allowUnsignedThinking: true },
          )
        : readGeminiSse({ ok: true, status: response.status, body });
  let saw = false;
  for await (const chunk of iter)
    if (
      chunk.type === "completed" ||
      chunk.type === "text" ||
      chunk.type === "tool_call"
    )
      saw = true;
  return saw;
};

export const probeV1DeploymentConnection = async (
  options: V1ProbeDeploymentOptions,
): Promise<V1ProbeDeploymentResult> => {
  const checkedAt = new Date().toISOString();
  const computed = computeV1DeploymentFingerprints(options, options.catalog);
  if (!computed.ok)
    return {
      ok: false,
      qualificationBadge: "Experimental",
      bindingFingerprint: `p16fp_${"0".repeat(64)}`,
      checkedAt,
      problemCode: "transport/invalid-request",
    };
  const [qualificationBadge, bindingFingerprint] = [
    evaluateQualificationBadge(computed.binding, options.manifest),
    computed.bindingFingerprint,
  ];
  if (!isSafeServiceEndpoint(options.endpoint))
    return {
      ok: false,
      qualificationBadge,
      bindingFingerprint,
      checkedAt,
      problemCode: "transport/invalid-request",
    };
  const apiKey = options.apiKey?.trim();
  if (!isLoopbackHost(new URL(options.endpoint.trim()).hostname) && !apiKey)
    return {
      ok: false,
      qualificationBadge,
      bindingFingerprint,
      checkedAt,
      problemCode: "auth/unauthenticated",
    };
  try {
    const wire = WIRE[options.protocolFamily];
    const model = options.wireModelName ?? options.modelRef;
    const req: PortableModelRequest = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: options.modelRef,
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "Reply with OK." }],
      toolDefinitions: [
        {
          name: "probe_ping",
          description: "Connectivity check tool.",
          schemaJson:
            '{"type":"object","properties":{"ok":{"type":"boolean"}},"additionalProperties":false}',
        },
      ],
      outputContractRef: "probe",
      budget: { maxOutputTokens: options.reasoning ? 2048 : 32 },
      cacheHints: [],
    };
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
      ...(options.protocolFamily === "anthropic-messages"
        ? { "anthropic-version": "2023-06-01" }
        : {}),
      ...(apiKey ? wire.auth(apiKey) : {}),
      ...Object.assign({}, ...(options.extraHeaders ?? [])),
    };
    const res = await (options.fetch ?? globalThis.fetch)(
      wire.url(options.endpoint, model),
      {
        method: "POST",
        headers,
        body: JSON.stringify(
          wire.body(model, req, toPortsReasoningConfig(options.reasoning)),
        ),
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        redirect: "error",
      },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        qualificationBadge,
        bindingFingerprint,
        checkedAt,
        problemCode:
          res.status === 401 || res.status === 403
            ? "auth/unauthenticated"
            : "provider/connection-failed",
      };
    }
    return (await verifyProbe(options.protocolFamily, res))
      ? { ok: true, qualificationBadge, bindingFingerprint, checkedAt }
      : {
          ok: false,
          qualificationBadge,
          bindingFingerprint,
          checkedAt,
          problemCode: "provider/connection-failed",
        };
  } catch {
    return {
      ok: false,
      qualificationBadge,
      bindingFingerprint,
      checkedAt,
      problemCode: "provider/connection-failed",
    };
  }
};
