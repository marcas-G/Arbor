import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import {
  compareUtf8BytesV1,
  decodeCanonicalVerificationSandboxBindingV1,
  encodeNetworkPolicyV1,
  encodeSandboxEnforcementRuleSetV2,
  encodeVerificationSandboxBindingV1,
  networkBrokerControlsV2ForMode,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import {
  type BlobStorePortService,
  type SandboxReadOnlyDependencyOverlay,
  sha256Hex,
} from "@arbor/ports";
import { Effect } from "effect";
import { discoverReadOnlyDependencyOverlays } from "../dependency-overlays.js";
import type { PreparedVerificationCommandEnvironment } from "../verification-command-environment.js";
import type { MaterializedSandboxProcessPolicy } from "./provider-qualification.js";

const contained = (root: string, candidate: string): boolean => {
  const part = relative(root, candidate);
  return (
    part === "" ||
    (!part.startsWith(`..${sep}`) && part !== ".." && !part.includes("\0"))
  );
};

const blobRefDigest = (ref: string): string | undefined =>
  /^blob:sha256:[0-9a-f]{64}$/u.test(ref)
    ? ref.slice("blob:sha256:".length)
    : undefined;

const resolveVerificationAdmittedMounts = (
  prepared: PreparedVerificationCommandEnvironment,
):
  | ReadonlyArray<{
      readonly ref: string;
      readonly rootPath: string;
      readonly access: "ReadWrite";
    }>
  | undefined => {
  if (
    prepared.mounts.length === 0 ||
    prepared.mounts.length !== prepared.sources.length ||
    prepared.mounts.some((mount) => mount.access !== "ReadWrite") ||
    new Set(prepared.mounts.map((mount) => mount.ref)).size !==
      prepared.mounts.length
  )
    return undefined;
  let runtimeRoot: string;
  try {
    runtimeRoot = realpathSync.native(prepared.runtimeDirectory);
  } catch {
    return undefined;
  }
  const admittedMounts: Array<{
    readonly ref: string;
    readonly rootPath: string;
    readonly access: "ReadWrite";
  }> = [];
  const mountRoots = new Set<string>();
  for (const mount of prepared.mounts) {
    let rootPath: string;
    try {
      rootPath = realpathSync.native(mount.address.path);
    } catch {
      return undefined;
    }
    if (
      !contained(runtimeRoot, rootPath) ||
      rootPath === runtimeRoot ||
      mountRoots.has(rootPath)
    )
      return undefined;
    mountRoots.add(rootPath);
    admittedMounts.push({ ref: mount.ref, rootPath, access: "ReadWrite" });
  }
  return admittedMounts;
};

/**
 * Materialize the process-only policy for a Verifier's captured copy.
 *
 * This path is intentionally separate from the Workspace episode policy. It
 * validates the captured binding and BlobStore records, rechecks the source
 * authorization, and proves that every writable mount is an owned private
 * copy below the runtime directory. The ordinary Workspace policy materializer
 * must never be used as a fallback here.
 */
export const materializeIndependentVerificationProcessPolicy = (input: {
  readonly prepared: PreparedVerificationCommandEnvironment;
  readonly now: string;
  readonly blobs: BlobStorePortService;
}): Effect.Effect<MaterializedSandboxProcessPolicy | undefined> =>
  Effect.gen(function* () {
    const prepared = input.prepared;
    const binding = prepared.verificationBinding;
    const inputManifestRef = prepared.inputManifestRef;
    const qualificationRef = prepared.verificationMountQualificationEvidenceRef;
    const limits = prepared.limits;
    const environmentAllowlist = prepared.environmentAllowlist;
    const providerQualificationRef =
      prepared.providerCandidate.qualificationEvidenceRef;
    if (
      binding === undefined ||
      inputManifestRef === undefined ||
      qualificationRef === undefined ||
      limits === undefined ||
      environmentAllowlist === undefined ||
      providerQualificationRef === null ||
      prepared.providerCandidate.providerId !== "linux-bwrap" ||
      prepared.providerCandidate.osFamily !== "Linux" ||
      Date.parse(binding.expiresAt) <= Date.parse(input.now) ||
      binding.inputDigest !== prepared.inputDigest ||
      binding.sourceBasisDigest !== prepared.basisDigest ||
      binding.authorizationRevision !== prepared.authorizationRevision ||
      binding.projectId !== prepared.binding.projectId ||
      binding.workspaceId !== prepared.binding.workspaceId ||
      binding.executionId !== prepared.binding.executionId ||
      binding.verificationId !== prepared.binding.verificationId ||
      binding.workId !== prepared.binding.workId ||
      blobRefDigest(inputManifestRef) === undefined ||
      blobRefDigest(qualificationRef) === undefined
    )
      return undefined;
    if (
      decodeCanonicalVerificationSandboxBindingV1(
        encodeVerificationSandboxBindingV1(binding),
      ) === undefined
    )
      return undefined;
    if (!(yield* prepared.revalidate())) return undefined;

    const blobMatches = (ref: `blob:sha256:${string}`) => {
      const digest = blobRefDigest(ref);
      if (digest === undefined) return Effect.succeed(false);
      return input.blobs.get(digest).pipe(
        Effect.match({
          onFailure: () => false,
          onSuccess: (bytes) =>
            sha256Hex(new TextDecoder().decode(bytes)) === digest,
        }),
      );
    };
    if (
      !(yield* blobMatches(inputManifestRef)) ||
      !(yield* blobMatches(qualificationRef))
    )
      return undefined;

    const admittedMounts = resolveVerificationAdmittedMounts(prepared);
    if (admittedMounts === undefined) return undefined;
    const readOnlyDependencyOverlays: ReadonlyArray<SandboxReadOnlyDependencyOverlay> =
      admittedMounts.flatMap((mount) => {
        const sourcePath = prepared.sources.find(
          (source) => source.ref === mount.ref,
        )?.address.path;
        const sourceRoots = [
          ...(sourcePath !== undefined ? [sourcePath] : []),
          ...(prepared.ancestorSourceRoots ?? []),
        ];
        return discoverReadOnlyDependencyOverlays({
          mountRef: mount.ref,
          targetMountRoot: mount.rootPath,
          sourceRoots,
        });
      });

    const rule = sandboxEnforcementRuleSetV2ForProvider(
      prepared.providerCandidate.providerId,
    );
    if (rule === undefined) return undefined;
    const enforcementRuleSetDigest = sha256Hex(
      encodeSandboxEnforcementRuleSetV2(rule),
    );
    if (
      prepared.providerCandidate.tuple.enforcementRuleSetDigest !==
        enforcementRuleSetDigest ||
      prepared.providerCandidate.tuple.profile !== "WorkspaceWrite" ||
      prepared.providerCandidate.tuple.networkMode !==
        prepared.networkPolicy.mode ||
      prepared.providerCandidate.tuple.networkPolicyCodecVersion !== 1 ||
      !environmentAllowlist.every((name) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name),
      ) ||
      new Set(environmentAllowlist).size !== environmentAllowlist.length ||
      !Object.values(limits).every(
        (value) => Number.isSafeInteger(value) && value > 0,
      )
    )
      return undefined;
    const networkBrokerControls = networkBrokerControlsV2ForMode(
      prepared.networkPolicy.mode,
    );
    const policyDigest = sha256Hex(
      JSON.stringify({
        version: 1,
        kind: "IndependentVerificationProcessPolicyV1",
        binding,
        admittedMounts,
        ...(readOnlyDependencyOverlays.length > 0
          ? { readOnlyDependencyOverlays }
          : {}),
        environmentAllowlist,
        limits,
        provider: {
          providerId: prepared.providerCandidate.providerId,
          providerVersion: prepared.providerCandidate.providerVersion,
          capabilityRevision: String(
            prepared.providerCandidate.capabilityRevision,
          ),
          enforcementRuleSetDigest,
          qualificationEvidenceRef: providerQualificationRef,
        },
        networkPolicy: encodeNetworkPolicyV1(prepared.networkPolicy),
        networkBrokerControls,
        verificationMountQualificationEvidenceRef: qualificationRef,
      }),
    );
    return {
      policy: {
        kind: "IndependentVerificationProcessPolicyV1" as const,
        executionId: binding.executionId,
        sandboxHandleId: `sbx_${binding.executionId}`,
        policyRevision: binding.policyRevision,
        expiresAt: binding.expiresAt,
        policyDigest,
        workspaceAuthorizationRevision: binding.authorizationRevision,
        admittedMounts,
        ...(readOnlyDependencyOverlays.length > 0
          ? { readOnlyDependencyOverlays }
          : {}),
        environmentAllowlist,
        limits,
        auditRefs: [
          inputManifestRef,
          qualificationRef,
          providerQualificationRef,
        ].sort(compareUtf8BytesV1),
        profile: "WorkspaceWrite" as const,
        providerId: "linux-bwrap" as const,
        providerVersion: prepared.providerCandidate.providerVersion,
        capabilityRevision: String(
          prepared.providerCandidate.capabilityRevision,
        ),
        enforcementRuleSetDigest,
        qualificationEvidenceRef: providerQualificationRef,
        boundary: "OsEnforced" as const,
        networkPolicy: prepared.networkPolicy,
        networkBrokerControls,
        verificationBinding: binding,
        verificationMountQualificationEvidenceRef: qualificationRef,
      },
      mounts: prepared.mounts,
    };
  });
