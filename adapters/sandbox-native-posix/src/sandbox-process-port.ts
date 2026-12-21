import { createHash } from "node:crypto";
import { release } from "node:os";
import {
  decodeCanonicalVerificationSandboxBindingV1,
  encodeVerificationSandboxBindingV1,
  type SandboxProviderId,
} from "@arbor/domain";
import type {
  OsEnforcedSandboxProcessPolicyAny,
  SandboxProcessOutcome,
  SandboxProcessPortService,
  SandboxProcessProviderOutcome,
  SandboxProcessRequest,
  SandboxProcessStdinHandle,
} from "@arbor/ports";
import { Effect } from "effect";
import { probeMacOSSeatbelt } from "./host-probe.js";
import { acquireProtectedPlaceholderCleanupLease } from "./protected-path-mounts.js";
import {
  EXPERIMENTAL_VERSION,
  LINUX_BWRAP_PROVIDER_ID,
  MACOS_SEATBELT_PROVIDER_ID,
  type NativePosixCapability,
  type NativePosixSandboxOptions,
  NativeProcessCleanupFailure,
  type PlanInput,
  type PolicyPlan,
  type SandboxNetworkBrokerBindingAny,
} from "./types.js";

const closeNetworkBroker = async (
  broker: SandboxNetworkBrokerBindingAny | undefined,
): Promise<void> => {
  try {
    await broker?.close();
  } catch (cause) {
    throw new NativeProcessCleanupFailure(
      "network broker cleanup could not be confirmed",
      { cause },
    );
  }
};

const unavailableCapability = (
  providerId: string,
  failureCode: string,
): NativePosixCapability => ({
  providerId,
  providerVersion: EXPERIMENTAL_VERSION,
  capabilityRevision: "probe-failed-v1",
  probeEvidenceRef: null,
  enforcementRuleSetDigest: null,
  qualificationEvidenceRef: null,
  status: "Experimental",
  boundary: "OsEnforced",
  profiles: [],
  networkModes: [],
  failureCode,
  prerequisites: { capabilityProbe: "Unavailable" },
});

const unavailable = (
  policy: OsEnforcedSandboxProcessPolicyAny,
  failureCode: string,
  probeEvidenceRef: string | null,
  capabilityRevision: string = policy.capabilityRevision,
): SandboxProcessProviderOutcome => {
  if (process.env.ARBOR_DEBUG_SANDBOX_FAILURES === "1") {
    console.error("sandbox unavailable", {
      kind: policy.kind,
      profile: policy.profile,
      networkMode: policy.networkPolicy.mode,
      failureCode,
    });
  }
  return {
    _tag: "Unavailable",
    providerId: policy.providerId as SandboxProviderId,
    providerVersion: policy.providerVersion,
    capabilityRevision,
    probeEvidenceRef,
    failureCode,
  };
};

const hasExactKeys = (
  value: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

/**
 * A verification qualification record is only useful when it describes the
 * exact process request that is about to run.  The record is not an authority
 * row and this check does not turn it into one; it prevents a stale or
 * upper-layer-forged record from being accepted for a different binding or
 * mount set.  The actual provider Supported tuple is checked separately above.
 */
const matchesIndependentVerificationQualification = (input: {
  readonly request: SandboxProcessRequest;
  readonly evidence: string;
  readonly reference: `blob:sha256:${string}`;
}): boolean => {
  const policy = input.request.policy;
  if (policy.kind !== "IndependentVerificationProcessPolicyV1") return false;
  const handleMounts = input.request.handle.mounts;
  if (handleMounts === undefined) return false;
  try {
    const digest = createHash("sha256")
      .update(input.evidence, "utf8")
      .digest("hex");
    if (`blob:sha256:${digest}` !== input.reference) return false;
    const parsed = JSON.parse(input.evidence) as Record<string, unknown>;
    if (
      !hasExactKeys(parsed, [
        "version",
        "kind",
        "binding",
        "provider",
        "mounts",
      ]) ||
      parsed.version !== 1 ||
      parsed.kind !== "IndependentVerificationMountQualification" ||
      typeof parsed.binding !== "object" ||
      parsed.binding === null ||
      Array.isArray(parsed.binding) ||
      typeof parsed.provider !== "object" ||
      parsed.provider === null ||
      Array.isArray(parsed.provider) ||
      !Array.isArray(parsed.mounts)
    )
      return false;

    const bindingJson = JSON.stringify(parsed.binding);
    const binding = decodeCanonicalVerificationSandboxBindingV1(bindingJson);
    if (
      binding === undefined ||
      encodeVerificationSandboxBindingV1(binding) !== bindingJson ||
      encodeVerificationSandboxBindingV1(binding) !==
        encodeVerificationSandboxBindingV1(policy.verificationBinding)
    )
      return false;

    const provider = parsed.provider as Record<string, unknown>;
    if (
      !hasExactKeys(provider, [
        "providerId",
        "providerVersion",
        "capabilityRevision",
        "osBuild",
        "profile",
        "networkMode",
        "qualificationEvidenceRef",
      ]) ||
      provider.providerId !== policy.providerId ||
      provider.providerVersion !== policy.providerVersion ||
      String(provider.capabilityRevision) !== policy.capabilityRevision ||
      provider.osBuild !== release() ||
      provider.profile !== policy.profile ||
      provider.networkMode !== policy.networkPolicy.mode ||
      provider.qualificationEvidenceRef !== policy.qualificationEvidenceRef
    )
      return false;

    if (parsed.mounts.length !== handleMounts.length) return false;
    return parsed.mounts.every((candidate, index) => {
      if (
        typeof candidate !== "object" ||
        candidate === null ||
        Array.isArray(candidate)
      )
        return false;
      const mount = candidate as Record<string, unknown>;
      const handleMount = handleMounts[index];
      const policyMount = policy.admittedMounts[index];
      return (
        handleMount !== undefined &&
        policyMount !== undefined &&
        hasExactKeys(mount, ["ref", "access"]) &&
        mount.ref === handleMount.ref &&
        mount.ref === policyMount.ref &&
        mount.access === handleMount.access &&
        mount.access === policyMount.access
      );
    });
  } catch {
    return false;
  }
};

const validateCapabilityAndBinding = (
  policy: OsEnforcedSandboxProcessPolicyAny,
  capability: NativePosixCapability,
): SandboxProcessProviderOutcome | undefined => {
  if (capability.failureCode !== null)
    return unavailable(
      policy,
      capability.failureCode,
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  if (
    capability.status !== "Supported" ||
    capability.profiles.length === 0 ||
    !capability.profiles.includes(policy.profile) ||
    capability.networkModes.length === 0 ||
    !capability.networkModes.includes(policy.networkPolicy.mode)
  )
    return unavailable(
      policy,
      "ExperimentalProviderExecutionDisabled",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  if (
    capability.providerId !== policy.providerId ||
    capability.providerVersion !== policy.providerVersion ||
    capability.capabilityRevision !== policy.capabilityRevision ||
    capability.boundary !== policy.boundary ||
    capability.enforcementRuleSetDigest === null ||
    capability.enforcementRuleSetDigest !== policy.enforcementRuleSetDigest ||
    capability.qualificationEvidenceRef === null ||
    !(
      capability.qualificationEvidenceRefs?.includes(
        policy.qualificationEvidenceRef,
      ) ??
      capability.qualificationEvidenceRef === policy.qualificationEvidenceRef
    )
  )
    return unavailable(
      policy,
      "ProviderBindingMismatch",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  return undefined;
};

const validateQualificationTupleAndLimits = (
  policy: OsEnforcedSandboxProcessPolicyAny,
  capability: NativePosixCapability,
): SandboxProcessProviderOutcome | undefined => {
  if (
    policy.kind !== "OsEnforcedProcessPolicyV2" &&
    policy.kind !== "IndependentVerificationProcessPolicyV1"
  ) {
    return undefined;
  }
  const proof = capability.qualificationTuples?.find(
    (tuple) =>
      tuple.profile === policy.profile &&
      tuple.networkMode === policy.networkPolicy.mode &&
      tuple.qualificationEvidenceRef === policy.qualificationEvidenceRef,
  );
  if (proof === undefined)
    return unavailable(
      policy,
      "QualificationTupleMismatch",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  if (
    Object.entries(policy.limits).some(
      ([key, value]) =>
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        !Number.isSafeInteger(
          proof.validatedLimits[key as keyof typeof proof.validatedLimits],
        ) ||
        value >
          proof.validatedLimits[key as keyof typeof proof.validatedLimits],
    )
  )
    return unavailable(
      policy,
      "QualificationLimitsExceeded",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  return undefined;
};

const validateIndependentVerificationQualification = async (
  request: SandboxProcessRequest,
  capability: NativePosixCapability,
  readEvidence: NativePosixSandboxOptions["readVerificationQualificationEvidence"],
): Promise<SandboxProcessProviderOutcome | undefined> => {
  if (request.policy.kind !== "IndependentVerificationProcessPolicyV1") {
    return undefined;
  }
  const ref = request.policy.verificationMountQualificationEvidenceRef;
  if (!/^blob:sha256:[0-9a-f]{64}$/u.test(ref))
    return unavailable(
      request.policy,
      "VerificationQualificationEvidenceInvalid",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  if (readEvidence === undefined)
    return unavailable(
      request.policy,
      "VerificationQualificationEvidenceUnavailable",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  const evidence = await readEvidence(ref as `blob:sha256:${string}`);
  if (evidence === undefined) {
    return unavailable(
      request.policy,
      "VerificationQualificationEvidenceUnavailable",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  }
  if (
    !matchesIndependentVerificationQualification({
      request,
      evidence,
      reference: ref as `blob:sha256:${string}`,
    })
  ) {
    return unavailable(
      request.policy,
      "VerificationQualificationEvidenceInvalid",
      capability.probeEvidenceRef,
      capability.capabilityRevision,
    );
  }
  return undefined;
};

const openNetworkBrokerForRequest = async (
  request: SandboxProcessRequest,
  capability: NativePosixCapability,
  networkBrokerFactory: NativePosixSandboxOptions["networkBrokerFactory"],
): Promise<
  | {
      readonly _tag: "Ready";
      readonly broker: SandboxNetworkBrokerBindingAny | undefined;
    }
  | {
      readonly _tag: "Unavailable";
      readonly outcome: SandboxProcessProviderOutcome;
    }
> => {
  if (request.policy.networkPolicy.mode !== "Restricted") {
    return { _tag: "Ready", broker: undefined };
  }
  if (networkBrokerFactory === undefined) {
    return {
      _tag: "Unavailable",
      outcome: unavailable(
        request.policy,
        "NetworkBrokerUnavailable",
        capability.probeEvidenceRef,
        capability.capabilityRevision,
      ),
    };
  }
  try {
    const broker = await networkBrokerFactory(
      request.policy.networkPolicy,
      request.policy.kind === "OsEnforcedProcessPolicyV2" ||
        request.policy.kind === "IndependentVerificationProcessPolicyV1"
        ? "V2"
        : "V1",
      {
        executionId: request.policy.executionId,
        executable: request.executable,
        args: request.args,
        ...(request.policy.kind === "IndependentVerificationProcessPolicyV1"
          ? { isVerificationCopy: true }
          : {}),
      },
    );
    return { _tag: "Ready", broker };
  } catch {
    return {
      _tag: "Unavailable",
      outcome: unavailable(
        request.policy,
        "NetworkBrokerUnavailable",
        capability.probeEvidenceRef,
        capability.capabilityRevision,
      ),
    };
  }
};

export interface NativePosixSandboxPortDeps {
  readonly defaultLinuxProbe: (
    platform: string,
  ) => Promise<NativePosixCapability>;
  readonly buildBwrapPlan: (input: PlanInput) => PolicyPlan;
  readonly runSystemdBwrap: (
    plan: Extract<PolicyPlan, { readonly _tag: "Ready" }>,
    requestedTimeoutMs: number,
    signal: AbortSignal,
    onOutputChunk?: (stream: "stdout" | "stderr", chunk: string) => void,
    onStdinReady?: (stdin: SandboxProcessStdinHandle) => void,
  ) => Promise<Extract<SandboxProcessOutcome, { readonly _tag: "Completed" }>>;
}

export const makeNativePosixSandboxProcessPortWithDeps = (
  options: NativePosixSandboxOptions,
  deps: NativePosixSandboxPortDeps,
): SandboxProcessPortService => {
  const platform = options.platform ?? process.platform;
  const linuxProbe =
    options.linuxProbe ?? (() => deps.defaultLinuxProbe(platform));
  const seatbeltProbe =
    options.seatbeltProbe ?? (() => probeMacOSSeatbelt({ platform }));
  const probes: Readonly<Record<string, () => Promise<NativePosixCapability>>> =
    {
      [LINUX_BWRAP_PROVIDER_ID]: linuxProbe,
      [MACOS_SEATBELT_PROVIDER_ID]: seatbeltProbe,
    };
  const service: SandboxProcessPortService = {
    capabilities: () =>
      Effect.promise(() =>
        Promise.all(
          Object.entries(probes).map(async ([providerId, probe]) => {
            try {
              return await probe();
            } catch {
              return unavailableCapability(providerId, "CapabilityProbeFailed");
            }
          }),
        ),
      ),
    run: (
      request: SandboxProcessRequest,
    ): Effect.Effect<SandboxProcessProviderOutcome> =>
      Effect.callback<SandboxProcessProviderOutcome>((resume, signal) => {
        const operation = (async (): Promise<SandboxProcessProviderOutcome> => {
          signal.throwIfAborted();
          const probe = probes[request.policy.providerId];
          if (probe === undefined)
            return unavailable(request.policy, "ProviderNotFound", null);
          const capability = await probe();
          signal.throwIfAborted();
          const capabilityError = validateCapabilityAndBinding(
            request.policy,
            capability,
          );
          if (capabilityError !== undefined) return capabilityError;
          const tupleError = validateQualificationTupleAndLimits(
            request.policy,
            capability,
          );
          if (tupleError !== undefined) return tupleError;
          const verificationError =
            await validateIndependentVerificationQualification(
              request,
              capability,
              options.readVerificationQualificationEvidence,
            );
          if (verificationError !== undefined) return verificationError;
          const brokerResult = await openNetworkBrokerForRequest(
            request,
            capability,
            options.networkBrokerFactory,
          );
          if (brokerResult._tag === "Unavailable") return brokerResult.outcome;
          const networkBroker = brokerResult.broker;
          try {
            signal.throwIfAborted();
            const plan = deps.buildBwrapPlan({ ...request, networkBroker });
            if (plan._tag !== "Ready") {
              return unavailable(
                request.policy,
                plan.failureCode,
                capability.probeEvidenceRef,
                capability.capabilityRevision,
              );
            }
            const releasePlaceholders = acquireProtectedPlaceholderCleanupLease(
              plan.placeholderCleanupPaths,
            );
            try {
              const execute =
                options.execute ??
                ((value, currentRequest, currentSignal) =>
                  deps.runSystemdBwrap(
                    value,
                    currentRequest.timeoutMs,
                    currentSignal,
                    currentRequest.onOutputChunk,
                    currentRequest.onStdinReady,
                  ));
              return await execute(plan, request, signal);
            } finally {
              releasePlaceholders();
            }
          } catch (error) {
            if (error instanceof NativeProcessCleanupFailure) throw error;
            return unavailable(
              request.policy,
              "ProcessLaunchFailed",
              capability.probeEvidenceRef,
              capability.capabilityRevision,
            );
          } finally {
            await closeNetworkBroker(networkBroker);
          }
        })().catch((error) => {
          if (error instanceof NativeProcessCleanupFailure) throw error;
          return unavailable(request.policy, "CapabilityProbeFailed", null);
        });
        void operation.then(
          (outcome) => resume(Effect.succeed(outcome)),
          (error) => resume(Effect.die(error)),
        );
        // Effect aborts the signal before this finalizer. Interruption waits
        // for both the supervised service and its broker; an unconfirmed
        // cleanup is a defect, never an ordinary no-effect Unavailable result.
        return Effect.promise(async () => {
          await operation;
        });
      }),
  };
  return service;
};
