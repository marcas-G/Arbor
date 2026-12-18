import type { ProviderAdmissionService } from "@arbor/ports";
import { isLoopbackEndpointUrl } from "@arbor/provider-runtime";
import { Effect, Result } from "effect";
import {
  computeV1DeploymentFingerprints,
  evaluateQualificationBadge,
  isLoopbackHost,
  isSafeServiceEndpoint,
  probeV1DeploymentConnection,
  type V1ProbeDeploymentOptions,
  type V1ProbeDeploymentResult,
} from "./provider-adapters-v1.js";

const ACTIVE_STREAM_FRESHNESS_MS = 15_000;
const LIGHTWEIGHT_LIVENESS_TIMEOUT_MS = 5_000;

const openAiModelsUrlOf = (endpoint: string): string => {
  const trimmed = endpoint.trim().replace(/\/+$/u, "");
  if (trimmed.endsWith("/responses")) {
    return `${trimmed.slice(0, -"/responses".length)}/models`;
  }
  if (trimmed.endsWith("/chat/completions")) {
    return `${trimmed.slice(0, -"/chat/completions".length)}/models`;
  }
  if (/\/v\d+(?:alpha|beta)?$/iu.test(trimmed)) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
};

const tryLightweightOpenAiLiveness = async (
  options: V1ProbeDeploymentOptions,
): Promise<"ok" | "unauthenticated" | "fallback"> => {
  if (options.protocolFamily !== "openai-responses") {
    return "fallback";
  }
  const apiKey = options.apiKey?.trim();
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    ...Object.assign({}, ...(options.extraHeaders ?? [])),
  };
  try {
    const res = await (options.fetch ?? globalThis.fetch)(
      openAiModelsUrlOf(options.endpoint),
      {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(
          Math.min(
            options.timeoutMs ?? LIGHTWEIGHT_LIVENESS_TIMEOUT_MS,
            LIGHTWEIGHT_LIVENESS_TIMEOUT_MS,
          ),
        ),
        redirect: "error",
      },
    );
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      return "unauthenticated";
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return "fallback";
    }
    const raw = await res.text();
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return "fallback";
    }
    const data = (parsed as { readonly data?: unknown }).data;
    if (!Array.isArray(data)) {
      return "fallback";
    }
    const expectedModel = options.wireModelName ?? options.modelRef;
    if (data.length > 0) {
      const listed = data.some(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          "id" in entry &&
          (entry as { readonly id?: unknown }).id === expectedModel,
      );
      if (!listed) {
        return "fallback";
      }
    }
    return "ok";
  } catch {
    return "fallback";
  }
};

interface AdmissionAwareProbeOptions {
  readonly baseProbe?: typeof probeV1DeploymentConnection;
  readonly nowMs?: () => number;
}

/**
 * Wraps model connection testing with the shared ProviderAdmission coordinator:
 * 1. When the target deployment is actively streaming healthy output, validates
 *    credentials/endpoint via a lightweight liveness check without contending
 *    against long in-flight turns.
 * 2. Otherwise jumps ahead of queued turns via the P0 "probe" lane and reports
 *    probe outcomes back to the per-deployment AIMD controller.
 */
export const makeAdmissionAwareDeploymentProbe = (
  admission: ProviderAdmissionService,
  config: AdmissionAwareProbeOptions = {},
): typeof probeV1DeploymentConnection => {
  const baseProbe = config.baseProbe ?? probeV1DeploymentConnection;
  const nowMs = config.nowMs ?? (() => Date.now());

  return async (
    options: V1ProbeDeploymentOptions,
  ): Promise<V1ProbeDeploymentResult> => {
    const checkedAt = new Date(nowMs()).toISOString();
    const computed = computeV1DeploymentFingerprints(options, options.catalog);
    if (!computed.ok) {
      return {
        ok: false,
        qualificationBadge: "Experimental",
        bindingFingerprint: `p16fp_${"0".repeat(64)}`,
        checkedAt,
        problemCode: "transport/invalid-request",
      };
    }
    const qualificationBadge = evaluateQualificationBadge(
      computed.binding,
      options.manifest,
    );
    const bindingFingerprint = computed.bindingFingerprint;
    if (!isSafeServiceEndpoint(options.endpoint)) {
      return {
        ok: false,
        qualificationBadge,
        bindingFingerprint,
        checkedAt,
        problemCode: "transport/invalid-request",
      };
    }
    const apiKey = options.apiKey?.trim();
    if (!isLoopbackHost(new URL(options.endpoint.trim()).hostname) && !apiKey) {
      return {
        ok: false,
        qualificationBadge,
        bindingFingerprint,
        checkedAt,
        problemCode: "auth/unauthenticated",
      };
    }

    const deploymentKey = options.deploymentId;
    const isLocalEndpoint = isLoopbackEndpointUrl(options.endpoint);
    const snap = admission.inspect(deploymentKey);
    const isActivelyHealthy =
      snap.inFlight > 0 &&
      snap.lastHealthyAtMs !== null &&
      nowMs() - snap.lastHealthyAtMs <= ACTIVE_STREAM_FRESHNESS_MS;

    if (isActivelyHealthy) {
      const liveness = await tryLightweightOpenAiLiveness(options);
      if (liveness === "unauthenticated") {
        return {
          ok: false,
          qualificationBadge,
          bindingFingerprint,
          checkedAt,
          problemCode: "auth/unauthenticated",
        };
      }
      if (liveness === "ok") {
        return {
          ok: true,
          qualificationBadge,
          bindingFingerprint,
          checkedAt,
        };
      }
    }

    const queueWaitTimeoutMs = Math.min(options.timeoutMs ?? 15_000, 15_000);
    const probeOutcome = await Effect.runPromise(
      Effect.result(
        admission.withPermit(
          {
            deploymentKey,
            isLocalEndpoint,
            lane: "probe",
            fairKey: "probe",
            queueWaitTimeoutMs,
          },
          ({ setOutcome }) =>
            Effect.tryPromise({
              try: async () => {
                const probeStartMs = nowMs();
                const result = await baseProbe(options);
                setOutcome(
                  result.ok
                    ? {
                        _tag: "Healthy",
                        ttftMs: Math.max(0, nowMs() - probeStartMs),
                        approxInputTokens: 1_000,
                      }
                    : result.problemCode === "auth/unauthenticated"
                      ? { _tag: "OtherFailure" }
                      : { _tag: "Timeout" },
                );
                return result;
              },
              catch: (cause) => ({
                _tag: "ProbeExecutionThrew" as const,
                cause,
              }),
            }),
        ),
      ),
    );
    if (Result.isFailure(probeOutcome)) {
      if (probeOutcome.failure._tag === "ProbeExecutionThrew") {
        throw probeOutcome.failure.cause;
      }
      const postSnap = admission.inspect(deploymentKey);
      if (
        postSnap.lastHealthyAtMs !== null &&
        nowMs() - postSnap.lastHealthyAtMs <= ACTIVE_STREAM_FRESHNESS_MS
      ) {
        const liveness = await tryLightweightOpenAiLiveness(options);
        if (liveness === "ok") {
          return {
            ok: true,
            qualificationBadge,
            bindingFingerprint,
            checkedAt,
          };
        }
        if (liveness === "unauthenticated") {
          return {
            ok: false,
            qualificationBadge,
            bindingFingerprint,
            checkedAt,
            problemCode: "auth/unauthenticated",
          };
        }
      }
      return {
        ok: false,
        qualificationBadge,
        bindingFingerprint,
        checkedAt,
        problemCode: "provider/connection-failed",
      };
    }

    return probeOutcome.success;
  };
};
