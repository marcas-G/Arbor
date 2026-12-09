import type { Layer } from "effect";
import type {
  ModelCapability,
  ProviderExecutionPolicyOverrides,
  ProviderPort,
  ProviderRuntimeExecutionPolicy,
  ReasoningEffortLevel,
  SecretRef,
} from "./provider.js";
import {
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  resolveProviderExecutionPolicy,
} from "./provider-policy.js";

/**
 * P16 `01` Provider Extension Architecture — frozen contracts
 * (Gate A FROZEN; Gate B implementation authorized 2026-09-29 with the two
 * acceptance clarifications merged into `02`).
 *
 * Six concepts formalize existing shapes; nothing here supersedes P3 `01`,
 * P12 `12`, or DID §6A.8/§6A.9/§7.5. Profiles/deployments/registries are
 * pure data (INV-P16-7); the only function field is ProtocolAdapter.layerFor.
 */

export type ProtocolAdapterId = string;
/** Supported native provider protocol families plus the test-only in-process family. */
export type ProviderProtocolFamily =
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate-content"
  | "in-process-deterministic"
  | (string & {});

export interface ProviderProfile {
  readonly protocolFamily: ProviderProtocolFamily;
  readonly authMode:
    | { readonly _tag: "BearerSecret" }
    | { readonly _tag: "None" };
  readonly capabilityFlags: {
    /** Declares cache-token reporting. P16: declarative only — extraction is
     * out of scope (scope guard 3); stock adapters declare false. */
    readonly reportsCacheTokens: boolean;
    /** Declares ContinuationState/checkpoint production. P16: declarative
     * only; stock adapters declare false. */
    readonly supportsContinuation: boolean;
    /** Streams TextDelta (conformance A1 applies when true). */
    readonly streamsDeltas: boolean;
  };
  readonly failureTaxonomy: "phase1-v2";
}

export interface AdapterDeploymentBinding {
  /** Base URL; omitted by network-free (in-process deterministic) families. */
  readonly endpoint?: string;
  /** Wire model name override (e.g. modelRef "model-openai" -> "deepseek-chat"). */
  readonly wireModelName?: string;
  /** Default logical modelRef served by this binding; non-matching request.modelRef routes override wireModelName. */
  readonly defaultModelRef?: string;
  /** Credential reference; raw secrets resolve only at the execution boundary
   * (INV-P16-8, P12 `03` no-leak). */
  readonly secretRef?: SecretRef;
  readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
  /** Optional reasoning controls for OpenAI-compatible deployments. */
  readonly reasoning?: ProviderReasoningConfig;
  /** Conformance-test injection point; absent in production. */
  readonly transportOverride?: unknown;
}

export interface ProviderReasoningConfig {
  /** Provider wire dialect used to enable reasoning on compatible endpoints. */
  readonly dialect: "openai" | "deepseek" | "qwen" | "anthropic" | "gemini";
  /** Reasoning effort level, when supported by the model. */
  readonly effort?: ReasoningEffortLevel;
  /** Explicit thinking-mode switch for providers that expose one. */
  readonly enabled?: boolean;
}

export interface ProtocolAdapter {
  readonly adapterId: ProtocolAdapterId;
  /** Protocol behavior declaration (P16 `01` §3); registry enforces uniqueness. */
  readonly profile: ProviderProfile;
  /** Composition-Root-only Layer factory. Same adapter may serve multiple
   * deployments (different endpoints/credentials) with identical behavior
   * semantics (guaranteed by the conformance suite). */
  readonly layerFor: (
    binding: AdapterDeploymentBinding,
  ) => Layer.Layer<ProviderPort>;
}

export interface ModelProfile {
  readonly modelRef: string;
  readonly adapterId: ProtocolAdapterId;
  readonly capability: ModelCapability;
  /** Usage cost only (P12 `04`); never authority. */
  readonly priceSheetVersion?: string;
  /** Optional declared deployment ids (qualification evidence lookup). */
  readonly knownDeployments?: ReadonlyArray<string>;
}

export interface ModelCatalog {
  readonly entries: ReadonlyArray<ModelProfile>;
  readonly defaultModelRef: string;
}

export interface ModelDeployment {
  /** Stable identity bound to qualification evidence. `dep-<family>-<site>`. */
  readonly deploymentId: string;
  readonly modelRef: string;
  readonly endpoint?: string;
  readonly wireModelName?: string;
  readonly secretRef?: SecretRef;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
  readonly reasoning?: ProviderReasoningConfig;
}

export interface ResolvedModelBinding {
  readonly deployment: ModelDeployment;
  readonly adapter: ProtocolAdapter;
  readonly capability: ModelCapability;
  /** Final policy: defaults ⊕ deployment overrides. */
  readonly executionPolicy: ProviderRuntimeExecutionPolicy;
}

export type ResolveModelBindingError =
  | { readonly _tag: "UnknownModelRef"; readonly modelRef: string }
  | { readonly _tag: "UnknownAdapter"; readonly adapterId: string }
  | {
      readonly _tag: "DeploymentIncomplete";
      readonly deploymentId: string;
      readonly missing: ReadonlyArray<string>;
    }
  | {
      readonly _tag: "AdapterModelMismatch";
      readonly modelRef: string;
      readonly adapterId: string;
      readonly catalogAdapterId: string;
    };

export interface ProviderRegistry {
  /** Static closed list; constructed at the Composition Root. */
  readonly adapters: ReadonlyArray<ProtocolAdapter>;
  readonly find: (adapterId: ProtocolAdapterId) => ProtocolAdapter | undefined;
}

/** Duplicate adapterId throws at construction (fail-fast). */
export const makeProviderRegistry = (
  adapters: ReadonlyArray<ProtocolAdapter>,
): ProviderRegistry => {
  const seen = new Set<string>();
  for (const adapter of adapters) {
    if (seen.has(adapter.adapterId)) {
      throw new Error(
        `provider registry: duplicate adapterId "${adapter.adapterId}"`,
      );
    }
    seen.add(adapter.adapterId);
  }
  return {
    adapters,
    find: (adapterId) =>
      adapters.find((adapter) => adapter.adapterId === adapterId),
  };
};

/**
 * Deterministic deployment resolution (P16 `01` §5). Any failure is the typed
 * `ResolveModelBindingError` — never a silent fallback (SD §6.2, INV-P16-4).
 */
export const resolveModelBinding = (
  registry: ProviderRegistry,
  catalog: ModelCatalog,
  deployment: ModelDeployment,
): ResolvedModelBinding | ResolveModelBindingError => {
  const entry = catalog.entries.find(
    (candidate) => candidate.modelRef === deployment.modelRef,
  );
  if (entry === undefined) {
    return { _tag: "UnknownModelRef", modelRef: deployment.modelRef };
  }
  const adapter = registry.find(entry.adapterId);
  if (adapter === undefined) {
    return { _tag: "UnknownAdapter", adapterId: entry.adapterId };
  }
  if (adapter.adapterId !== entry.adapterId) {
    return {
      _tag: "AdapterModelMismatch",
      modelRef: deployment.modelRef,
      adapterId: adapter.adapterId,
      catalogAdapterId: entry.adapterId,
    };
  }
  const missing: string[] = [];
  if (
    adapter.profile.protocolFamily !== "in-process-deterministic" &&
    (deployment.endpoint === undefined || deployment.endpoint.length === 0)
  ) {
    missing.push("endpoint");
  }
  if (
    adapter.profile.authMode._tag === "BearerSecret" &&
    deployment.secretRef === undefined
  ) {
    missing.push("secretRef");
  }
  if (missing.length > 0) {
    return {
      _tag: "DeploymentIncomplete",
      deploymentId: deployment.deploymentId,
      missing,
    };
  }
  const executionPolicy = resolveProviderExecutionPolicy({
    systemDefault: DEFAULT_PROVIDER_EXECUTION_POLICY,
    ...(deployment.executionPolicyOverrides === undefined
      ? {}
      : { modelDeploymentOverride: deployment.executionPolicyOverrides }),
  });
  return {
    deployment,
    adapter,
    capability: { ...entry.capability, providerRef: entry.adapterId },
    executionPolicy,
  };
};

/**
 * Deterministic fingerprint of a ResolvedModelBinding's stable identity
 * fields (P16 `01` §7, Gate B acceptance clarification 2). Any identity or
 * capability change changes the fingerprint and invalidates qualification
 * evidence. SHA-256 (per the frozen contract) over canonical JSON (sorted
 * keys), implemented in pure TypeScript so `ports` stays environment-neutral
 * — no node:crypto import, no host hash dependency.
 */
export const resolvedModelBindingFingerprint = (
  binding: ResolvedModelBinding,
): string => `p16fp_${sha256Hex(resolvedModelBindingCanonicalJson(binding))}`;

/** Canonical (sorted-key, stable-stringified) identity JSON of a binding —
 * exported so audits and tests can recompute the fingerprint independently
 * and compare against a reference SHA-256 implementation. */
export const resolvedModelBindingCanonicalJson = (
  binding: ResolvedModelBinding,
): string => {
  const canonical = {
    adapterId: binding.adapter.adapterId,
    authMode: binding.adapter.profile.authMode._tag,
    capability: {
      contextWindow: binding.capability.contextWindow,
      outputCeiling: binding.capability.outputCeiling,
      toolProtocol: binding.capability.toolProtocol,
      capabilities: binding.capability.capabilities ?? [],
    },
    deploymentId: binding.deployment.deploymentId,
    endpoint: binding.deployment.endpoint ?? "",
    executionPolicy: {
      connectTimeoutMs: binding.executionPolicy.connectTimeoutMs,
      firstEventTimeoutMs: binding.executionPolicy.firstEventTimeoutMs,
      maxAttempts: binding.executionPolicy.maxAttempts,
      retryBackoffMs: binding.executionPolicy.retryBackoffMs,
      streamIdleTimeoutMs: binding.executionPolicy.streamIdleTimeoutMs,
      turnTimeoutMs: binding.executionPolicy.turnTimeoutMs,
    },
    failureTaxonomy: binding.adapter.profile.failureTaxonomy,
    modelRef: binding.deployment.modelRef,
    protocolFamily: binding.adapter.profile.protocolFamily,
    reasoning: binding.deployment.reasoning ?? null,
    wireModelName:
      binding.deployment.wireModelName ?? binding.deployment.modelRef,
  };
  return canonicalJson(canonical);
};

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
};

// ---------------------------------------------------------------------------
// Pure TypeScript SHA-256 (FIPS 180-4). Synchronous, dependency-free, and
// environment-neutral: the same digest on Node, browsers, and workers.
// ---------------------------------------------------------------------------

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

const rotr = (value: number, bits: number): number =>
  (value >>> bits) | (value << (32 - bits));

export const sha256Hex = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bitLength >>> 0);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const a15 = w[index - 15] ?? 0;
      const a2 = w[index - 2] ?? 0;
      const a16 = w[index - 16] ?? 0;
      const a7 = w[index - 7] ?? 0;
      const s0 = rotr(a15, 7) ^ rotr(a15, 18) ^ (a15 >>> 3);
      const s1 = rotr(a2, 17) ^ rotr(a2, 19) ^ (a2 >>> 10);
      w[index] = (a16 + s0 + a7 + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 =
        (h + s1 + ch + (SHA256_K[index] ?? 0) + (w[index] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
};

// ---------------------------------------------------------------------------
// Gate C `03` §1 — Canonical usage (Unknown ≠ 0)
// ---------------------------------------------------------------------------

/**
 * The single provider-neutral usage vocabulary (P16 Gate C C1, FROZEN).
 * Every field is `number | null`: null = unknown / not reported. Zero is a
 * *reported* measurement (INV-C1-1: unknown must never be forged as 0).
 *
 * R2.4c invariant: `inputTokens` is always the **uncached** prompt token count
 * (never includes `cacheReadTokens`).
 */
export interface CanonicalUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

export const UNKNOWN_USAGE: CanonicalUsage = {
  inputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
};

/**
 * Aggregate a UsageReported canonical event into the canonical usage model.
 * Adapter translates native → event; ONLY this normalization (and the
 * ProviderRuntime settleTurn aggregation over it) produces persisted usage.
 */
export const canonicalUsageOfEvent = (
  event: Extract<
    import("./provider.js").CanonicalProviderEvent,
    { readonly _tag: "UsageReported" }
  >,
): CanonicalUsage => ({
  inputTokens: event.inputTokens,
  outputTokens: event.outputTokens,
  reasoningTokens: event.reasoningTokens ?? null,
  cacheReadTokens: event.cacheReadTokens ?? null,
  cacheWriteTokens: event.cacheWriteTokens ?? null,
});

/**
 * INV-C1-2 gate: an adapter whose profile declares `reportsCacheTokens:
 * false` must never emit cache token values. Returns the violation
 * diagnostic (or undefined when the event is admissible).
 */
export const cacheUsageGateViolation = (
  reportsCacheTokens: boolean,
  event: Extract<
    import("./provider.js").CanonicalProviderEvent,
    { readonly _tag: "UsageReported" }
  >,
): string | undefined =>
  reportsCacheTokens ||
  (event.cacheReadTokens === undefined && event.cacheWriteTokens === undefined)
    ? undefined
    : "adapter declared reportsCacheTokens=false but emitted cache token values";

// ---------------------------------------------------------------------------
// Gate C `03` §2 — ReasoningRoundTripState attachment (opaque, bound)
// ---------------------------------------------------------------------------

/**
 * A provider-native reasoning payload attached to a conversation turn
 * (P16 Gate C C2/C3, FROZEN). The semantic owner is Model Context (preserve
 * / inject / discard-during-compaction only); the wire owner is the
 * Protocol Adapter (opaque payload — never parsed, never modified).
 * Bound to the exact model + protocol + deployment; cross-model or
 * cross-protocol reuse is a contract violation (INV-C2-1).
 */
export interface ReasoningAttachment {
  readonly attachmentType: "provider-reasoning-v1";
  readonly modelRef: string;
  readonly protocolFamily: ProviderProtocolFamily;
  /** Binding fingerprint of the deployment that produced the payload. */
  readonly bindingFingerprint: string;
  /** Opaque provider-native payload (verbatim wire content). */
  readonly opaquePayload: string;
  readonly receivedAt: string;
}

/** Stable blob encoding. Only the envelope is decoded; opaquePayload is
 * never interpreted or normalized outside the protocol adapter. */
export const encodeReasoningAttachment = (
  attachment: ReasoningAttachment,
): Uint8Array => new TextEncoder().encode(JSON.stringify(attachment));

export const decodeReasoningAttachment = (
  bytes: Uint8Array,
): ReasoningAttachment | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.attachmentType !== "provider-reasoning-v1" ||
    typeof record.modelRef !== "string" ||
    record.modelRef.length === 0 ||
    typeof record.protocolFamily !== "string" ||
    record.protocolFamily.length === 0 ||
    typeof record.bindingFingerprint !== "string" ||
    !/^p16fp_[0-9a-f]{64}$/.test(record.bindingFingerprint) ||
    typeof record.opaquePayload !== "string" ||
    record.opaquePayload.length === 0 ||
    typeof record.receivedAt !== "string" ||
    record.receivedAt.length === 0
  ) {
    return undefined;
  }
  return {
    attachmentType: "provider-reasoning-v1",
    modelRef: record.modelRef,
    protocolFamily: record.protocolFamily,
    bindingFingerprint: record.bindingFingerprint,
    opaquePayload: record.opaquePayload,
    receivedAt: record.receivedAt,
  };
};

/** Model Context's complete decision set over a reasoning attachment. */
export type ReasoningAttachmentDecision =
  | { readonly _tag: "Preserve" }
  | { readonly _tag: "Inject" }
  | { readonly _tag: "DiscardForCompaction" };

/**
 * Binding admissibility: an attachment may only be injected when its
 * model/protocol/fingerprint match the target binding. Cross-model or
 * cross-protocol reuse is rejected here (mechanically).
 */
export const reasoningAttachmentAdmissible = (
  attachment: ReasoningAttachment,
  target: {
    readonly modelRef: string;
    readonly protocolFamily: ProviderProtocolFamily;
    readonly bindingFingerprint: string;
  },
): boolean =>
  attachment.modelRef === target.modelRef &&
  attachment.protocolFamily === target.protocolFamily &&
  attachment.bindingFingerprint === target.bindingFingerprint;

// ---------------------------------------------------------------------------
// Gate C `04` §2 — Capability qualification record (frozen shape)
// ---------------------------------------------------------------------------

export type QualificationCapability =
  | "text"
  | "streaming"
  | "tool-simple"
  | "tool-fragmented-args"
  | "tool-multiple"
  | "reasoning"
  | "reasoning-with-tools"
  | "structured-output"
  | "cache-usage"
  | "provider-continuation"
  | "reasoning-round-trip"
  | "cancellation";

export type QualificationStatus =
  | "DECLARED"
  | "PROVEN"
  | "UNSUPPORTED"
  | "FAILED"
  | "NOT_RUN";

export interface CapabilityQualificationEntry {
  readonly capability: QualificationCapability;
  readonly status: QualificationStatus;
  readonly evidence: ReadonlyArray<{
    readonly layer: "L1" | "L2" | "L3";
    readonly artifact: string;
  }>;
}

/** Qualification record for one deployment (extends the Gate B record with
 * the per-capability matrix; INV-P16-10 still holds — evidence never writes
 * back to ModelProfile declarations). */
export interface CapabilityQualificationRecord {
  readonly deploymentId: string;
  readonly adapterId: ProtocolAdapterId;
  readonly modelRef: string;
  readonly bindingFingerprint: string;
  readonly identity: {
    readonly adapterId: ProtocolAdapterId;
    readonly adapterVersion?: string;
    readonly providerSite: string;
    readonly wireModelName: string;
    readonly modelRevision?: string;
    readonly serverBuildId?: string;
    readonly parserProfile?: string;
    readonly protocolFamily: ProviderProtocolFamily;
    readonly failureTaxonomy: string;
  };
  readonly qualificationRunnerVersion: string;
  readonly capabilities: ReadonlyArray<CapabilityQualificationEntry>;
  readonly qualifiedAt: string;
}

/** INV-C3-1/INV-C3-2 mechanical validation of a record's status machine. */
export const qualificationRecordViolations = (
  record: CapabilityQualificationRecord,
  declared: {
    readonly reportsCacheTokens: boolean;
    readonly supportsContinuation: boolean;
    readonly capabilities: ReadonlyArray<string>;
  },
): ReadonlyArray<string> => {
  const violations: string[] = [];
  const byCapability = new Map(
    record.capabilities.map((entry) => [entry.capability, entry]),
  );
  // declared-but-marked-unsupported / undeclared-but-proven ⇒ FAILED-grade inconsistency
  const declaredCaps = declared.capabilities ?? [];
  const toolCapabilities: ReadonlyArray<QualificationCapability> = [
    "tool-simple",
    "tool-fragmented-args",
    "tool-multiple",
  ];
  for (const [capability, entry] of byCapability) {
    const isDeclared =
      (toolCapabilities.includes(capability) &&
        declaredCaps.includes("tools")) ||
      (capability === "cache-usage" && declared.reportsCacheTokens) ||
      (capability === "provider-continuation" &&
        declared.supportsContinuation) ||
      (!toolCapabilities.includes(capability) &&
        capability !== "cache-usage" &&
        capability !== "provider-continuation");
    if (entry.status === "PROVEN" && !isDeclared) {
      violations.push(`${capability}: PROVEN but not declared (INV-C3-2)`);
    }
    if (entry.status === "UNSUPPORTED" && isDeclared) {
      violations.push(`${capability}: UNSUPPORTED but declared (INV-C3-2)`);
    }
    if (entry.status === "PROVEN" && entry.evidence.length === 0) {
      violations.push(`${capability}: PROVEN without evidence (INV-C3-1)`);
    }
  }
  return violations;
};

export const QUALIFICATION_CAPABILITIES: ReadonlyArray<QualificationCapability> =
  [
    "text",
    "streaming",
    "tool-simple",
    "tool-fragmented-args",
    "tool-multiple",
    "reasoning",
    "reasoning-with-tools",
    "structured-output",
    "cache-usage",
    "provider-continuation",
    "reasoning-round-trip",
    "cancellation",
  ];
