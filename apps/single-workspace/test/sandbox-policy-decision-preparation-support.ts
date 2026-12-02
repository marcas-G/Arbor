import { createHash, createPrivateKey, sign } from "node:crypto";
import { win32 } from "node:path";
import type { DecideSandboxPolicyPayload } from "@arbor/application";
import type {
  CanonicalResourceRegion,
  Execution,
  ResourceAddress,
  ResourceBoundary,
  SandboxAuthorityBundleSnapshotCurrent,
  Workspace,
} from "@arbor/domain";
import {
  CommandId,
  decodeCanonicalWindowsNativeOperatorTrustSetV1,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV1,
  encodeWindowsNativeManifestSignatureV1,
  Principal,
  ProjectId,
  parse,
  sandboxEnforcementRuleSetV1ForProvider,
  WorkspaceId,
} from "@arbor/domain";
import type {
  EnvironmentResolverService,
  ResourceOwnershipClaimRecord,
  TransactionOperationalFailure,
  TransactionPortService,
  WorktreeRecord,
} from "@arbor/ports";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  encodeWindowsNativeArtifactManifestV1,
  fixedWindowsNativeProductionArtifactPaths,
  WINDOWS_NATIVE_PROCESS_HOST_COMPILER_ARGUMENTS_V1,
  type WindowsNativeArtifactManifestV1,
  type WindowsNativeQualificationIo,
} from "../../../adapters/sandbox-windows/src/index.js";
import { sandboxPolicyCurrentHostV1 } from "../src/current-sandbox-authority-snapshot-port.js";
import type { SandboxPolicyDecisionPreparationDependencies } from "../src/sandbox-policy-decision-preparation.js";
import { makeSandboxPolicyDecisionPreparation } from "../src/sandbox-policy-decision-preparation.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const commandId = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const episodeBinding = {
  _tag: "InboxEpisode" as const,
  entryKey: "inbox:policy",
  inputKind: "HumanMessage" as const,
};
export const primaryAddress: ResourceAddress = {
  _tag: "GitWorktree",
  path: "/repo/workspace",
};
export const boundary = {
  basisResponsibilityRevision: 0 as never,
  addresses: [primaryAddress],
} as ResourceBoundary;
export const workspace = {
  workspaceId,
  projectId,
  lifecycle: "Active",
  revision: 8,
  responsibilityRevision: 0,
  resourceBoundaryRevision: 4,
  resourceBoundary: boundary,
} as Workspace;
export const execution = {
  executionId,
  projectId,
  workspaceId,
  binding: { _tag: "WorkspaceExecution", workspaceId, episode: episodeBinding },
  sessionId: "ses_policy" as never,
  admittedAt: "2026-10-19T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
} as Execution;
export const primaryWorktree: WorktreeRecord = {
  worktreeId: "wt_primary",
  projectId,
  workspaceId,
  address: primaryAddress as Extract<ResourceAddress, { _tag: "GitWorktree" }>,
  state: "Active",
  createdAt: "2026-10-18T00:00:00.000Z",
};

export const limits = {
  wallTimeMs: 60_000,
  stdoutBytes: 8192,
  stderrBytes: 8192,
  processCount: 4,
  memoryBytes: 128 * 1024 * 1024,
  cpuTimeMs: 30_000,
};
export const operatorConfig = {
  version: 1 as const,
  revision: 2,
  environmentAllowlist: ["PATH"],
  limitsByProfile: [
    { profile: "ReadOnly" as const, limits },
    { profile: "WorkspaceWrite" as const, limits },
    { profile: "FullAccess" as const, limits },
  ],
  trustedLocalRuntimeVersion: "builtin-v1" as const,
};
export const authorityBundleSnapshot = {
  bundle: {
    version: 2 as const,
    sourceIdentity: "host:test",
    bundleRevision: 5,
    issuerConfigRevision: 1,
    issuerConfigDigest: "1".repeat(64),
    issuerConfig: {
      version: 1 as const,
      revision: 1,
      issuers: [parse(Principal)("user:operator")],
    },
    operatorConfigRevision: operatorConfig.revision,
    operatorConfigDigest: "2".repeat(64),
    operatorConfig,
    providerRegistryRevision: 3,
    providerRegistryDigest: "3".repeat(64),
    providerRegistry: { version: 1 as const, revision: 3, entries: [] },
  },
  bundleDigest: "4".repeat(64),
  canonicalJson: "{}",
};

export type TrustedLocalDecisionPayload = Extract<
  DecideSandboxPolicyPayload,
  { readonly networkPolicy: { readonly kind: "TrustedLocalUnconfinedV1" } }
>;
export type OsEnforcedDecisionPayload = Extract<
  DecideSandboxPolicyPayload,
  { readonly networkPolicy: { readonly kind: "OsEnforced" } }
>;

export const payload = (
  overrides: Partial<TrustedLocalDecisionPayload> = {},
): TrustedLocalDecisionPayload => ({
  projectId,
  workspaceId,
  executionId,
  episodeBinding,
  expectedEpisodeRevision: 2,
  expectedPolicyRevision: 0,
  expectedWorkspaceRevision: 8,
  expectedResourceBoundaryRevision: 4,
  expectedSandboxHandleBindingDigest: "5".repeat(64),
  expectedAuthorityBundleRevision: 5,
  expectedAuthorityBundleDigest: "4".repeat(64),
  expectedOperatorConfigRevision: operatorConfig.revision,
  expectedOperatorConfigDigest: "2".repeat(64),
  providerId: "TrustedLocal",
  profile: "FullAccess",
  networkPolicy: { kind: "TrustedLocalUnconfinedV1", version: 1 },
  decisionExpiresAt: "2026-10-19T12:00:00.000Z",
  ...overrides,
});

export const osPayload = (
  overrides: Partial<OsEnforcedDecisionPayload> = {},
): OsEnforcedDecisionPayload => ({
  ...payload(),
  expectedProviderRegistryRevision: 3,
  expectedProviderRegistryDigest: "3".repeat(64),
  profile: "ReadOnly",
  providerId: "bwrap",
  providerVersion: "0.8.0",
  capabilityRevision: 1,
  networkPolicy: {
    kind: "OsEnforced",
    policy: { version: 1, mode: "Disabled", destinations: [] },
  },
  ...overrides,
});

export const authority = {
  _tag: "SandboxPolicyDecisionAuthority",
  principal: "user:subject",
  commandId,
  semanticRequestFingerprint: "a".repeat(64),
  projectId,
  workspaceId,
  executionId,
  episodeBinding,
  episodeRevision: 2,
  permissionGrant: {} as never,
  issuerProvenance: {} as never,
  authorityBundleRevision: 5,
  authorityBundleDigest: "4".repeat(64),
  providerRegistryRevision: 3,
  providerRegistryDigest: "3".repeat(64),
  operatorConfigRevision: operatorConfig.revision,
  operatorConfigDigest: "2".repeat(64),
} as never;

const resolvedRegion = (address: ResourceAddress): CanonicalResourceRegion => {
  if (address._tag === "GitWorktree")
    return {
      resourceSpaceId: "filesystem",
      normalizedRegion: { kind: "GitWorktree", path: address.path },
    };
  throw new Error("unexpected fixture address");
};

export const resolver: EnvironmentResolverService = {
  observe: (projectId, addresses) =>
    Effect.succeed({
      projectId,
      observedRevision: "0",
      fingerprint: "0".repeat(64) as never,
      snapshotBlobRef: "blob:test",
      changedRegions: addresses.map(resolvedRegion),
      entries: addresses.map((address) => ({
        address,
        resolved: resolvedRegion(address),
        probe: {} as never,
      })),
    }),
};

export const hash = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** Shared fail-closed oracle: run one preparation effect and report the
 * settled side, so every rejection test asserts the same shape. */
export const outcomeOf = <A>(
  effect: Effect.Effect<A, unknown>,
): Promise<
  | { readonly _tag: "Left"; readonly error: unknown }
  | { readonly _tag: "Right"; readonly value: A }
> =>
  Effect.runPromise(
    Effect.match(effect, {
      onFailure: (error) => ({ _tag: "Left" as const, error }),
      onSuccess: (value) => ({ _tag: "Right" as const, value }),
    }),
  );

export const makeSignedWindowsAuthority = () => {
  const host = sandboxPolicyCurrentHostV1();
  if (host === undefined || host.osFamily !== "Windows")
    throw new Error(
      "Windows host identity required by this qualification test",
    );
  const paths = fixedWindowsNativeProductionArtifactPaths();
  const providerId = "windows-restricted-appcontainer-job";
  const providerVersion = "t3d-v1";
  const capabilityRevision = 4;
  const ruleSet = sandboxEnforcementRuleSetV1ForProvider(providerId);
  if (ruleSet === undefined) throw new Error("provider ruleset missing");
  const ruleSetDigest = hash(encodeSandboxEnforcementRuleSetV1(ruleSet));
  const fileBytes = new Map<string, Buffer>([
    [paths.source, Buffer.from("fixed process host source")],
    [paths.compiler, Buffer.from("fixed framework compiler")],
    [paths.binary, Buffer.from("shipped PE bytes")],
    [
      win32.join(paths.testControlRoot, "control-token.artifact"),
      Buffer.from("control"),
    ],
  ]);
  const manifest: WindowsNativeArtifactManifestV1 = {
    version: 1,
    providerId,
    providerVersion,
    capabilityRevision,
    osFamily: "Windows",
    osBuild: host.osBuild,
    platformPrimitiveSetId:
      "windows-restricted-token-lowintegrity-appcontainer-job-namedpipe-v1",
    qualificationRows: [
      {
        profile: "ReadOnly",
        networkMode: "Disabled",
        networkPolicyCodecVersion: 1,
        enforcementRuleSetDigest: ruleSetDigest,
      },
    ],
    sourceSha256: hash(fileBytes.get(paths.source) ?? ""),
    compilerSha256: hash(fileBytes.get(paths.compiler) ?? ""),
    compilerVersion: "4.8.9037.0",
    compilerArgumentsSha256: hash(
      WINDOWS_NATIVE_PROCESS_HOST_COMPILER_ARGUMENTS_V1.join("\n"),
    ),
    binarySha256: hash(fileBytes.get(paths.binary) ?? ""),
    buildMethod: "fixed-framework64-csc",
    buildVersion: "1",
    testControlArtifactHashes: [
      { artifactId: "control-token", sha256: hash("control") },
    ],
    limits,
    operatorConfigRevision: operatorConfig.revision,
    operatorConfigDigest: "2".repeat(64),
    discoveryMethod: "fixed-windows-build-probe",
    discoveryVersion: "1",
    matrixResults: [{ matrixId: "disabled-readonly", result: "Pass" }],
    hostControls: [
      {
        controlId: "appcontainer-token",
        artifactId: "control-token",
        result: "Pass",
      },
    ],
  };
  const manifestBytes = Buffer.from(
    encodeWindowsNativeArtifactManifestV1(manifest),
  );
  fileBytes.set(paths.manifest, manifestBytes);
  const seed = Buffer.from(
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    "hex",
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]),
    format: "der",
    type: "pkcs8",
  });
  const signature = sign(
    null,
    Buffer.concat([
      Buffer.from("Arbor.WindowsNativeQualificationManifestV1\0", "ascii"),
      manifestBytes,
    ]),
    privateKey,
  );
  fileBytes.set(
    paths.signature,
    Buffer.from(
      encodeWindowsNativeManifestSignatureV1({
        version: 1,
        keyId: "operator-2026-a",
        signatureBase64: signature.toString("base64"),
      }),
    ),
  );
  const trust = decodeCanonicalWindowsNativeOperatorTrustSetV1(
    '{"version":1,"revision":1,"sourceIdentity":"host:test","providerId":"windows-restricted-appcontainer-job","keys":[{"keyId":"operator-2026-a","algorithm":"Ed25519","publicKeySpkiDerBase64":"MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=","publicKeySpkiSha256":"06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9","validFrom":"2026-10-20T00:00:00.000Z","validUntil":"2027-10-20T00:00:00.000Z","status":"Active"}],"revokedKeyIds":[]}',
    (bytes) => hash(Buffer.from(bytes)),
  );
  if (trust === undefined) throw new Error("test trust-set KAT rejected");
  const row = {
    providerId,
    providerVersion,
    capabilityRevision,
    osFamily: host.osFamily,
    osBuild: host.osBuild,
    tuple: {
      profile: "ReadOnly" as const,
      networkMode: "Disabled" as const,
      networkPolicyCodecVersion: 1 as const,
      enforcementRuleSetDigest: ruleSetDigest,
    },
    status: "Supported" as const,
    qualificationEvidenceRef: `blob:sha256:${hash(manifestBytes)}`,
  };
  const snapshot = {
    ...authorityBundleSnapshot,
    bundle: {
      ...authorityBundleSnapshot.bundle,
      version: 3 as const,
      providerRegistry: { version: 1 as const, revision: 3, entries: [row] },
      windowsOperatorTrustSetRevision: 1,
      windowsOperatorTrustSetDigest: "5".repeat(64),
      windowsOperatorTrustSet: trust,
    },
  } satisfies SandboxAuthorityBundleSnapshotCurrent;
  const io: WindowsNativeQualificationIo = {
    lstat: (path) => ({
      isFile: () => fileBytes.has(path),
      isDirectory: () => false,
      isSymbolicLink: () => false,
    }),
    realpath: (path) => path,
    read: (path) => {
      const bytes = fileBytes.get(path);
      if (bytes === undefined) throw new Error("test artifact missing");
      return bytes;
    },
  };
  return { host, row, snapshot, io };
};

export const fixture = (
  mutate?: (state: {
    workspace: Workspace;
    claims: ResourceOwnershipClaimRecord[];
    worktrees: WorktreeRecord[];
    latestPolicyRevision: number;
  }) => void,
  environmentResolver: EnvironmentResolverService = resolver,
  authoritySnapshotOverride: SandboxAuthorityBundleSnapshotCurrent | null = authorityBundleSnapshot,
  qualificationIo?: WindowsNativeQualificationIo,
) => {
  const state = {
    workspace,
    claims: [] as ResourceOwnershipClaimRecord[],
    worktrees: [primaryWorktree],
    latestPolicyRevision: 0,
  };
  let transactionActive = false;
  const transaction: TransactionPortService = {
    transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) => {
      const run = Effect.suspend(() => {
        if (transactionActive)
          return Effect.fail({
            _tag: "TransactionOperationalFailure",
            cause: "nested transaction rejected by test sentinel",
          } satisfies TransactionOperationalFailure) as Effect.Effect<
            A,
            E | TransactionOperationalFailure,
            Exclude<R, TransactionScope>
          >;
        transactionActive = true;
        return Effect.ensuring(
          Effect.provideService(body, TransactionScope, {
            session: { id: "preparation-test" },
          }),
          Effect.sync(() => {
            transactionActive = false;
          }),
        );
      });
      return run as Effect.Effect<
        A,
        E | TransactionOperationalFailure,
        Exclude<R, TransactionScope>
      >;
    },
  };
  const dependencies: SandboxPolicyDecisionPreparationDependencies = {
    transaction,
    workspaces: {
      findById: () => Effect.succeed(Option.some(state.workspace)),
    } as never,
    executions: {
      findById: () => Effect.succeed(Option.some(execution)),
      findEpisodeRevision: () => Effect.succeed(Option.some(2)),
    } as never,
    decisions: {
      findCurrentForExecution: () =>
        Effect.succeed(
          state.latestPolicyRevision === 0
            ? Option.none()
            : Option.some({
                decision: { policyRevision: state.latestPolicyRevision },
                result: {} as never,
              }),
        ),
    } as never,
    requirements: {
      findPendingByExecution: () => Effect.succeed(Option.none()),
      comparePreIntentSource: () => Effect.succeed(undefined),
    } as never,
    ownership: {
      listActiveByWorkspace: () => Effect.succeed(state.claims),
    } as never,
    worktrees: {
      findByWorkspace: () => Effect.succeed(state.worktrees),
    } as never,
    environmentResolver,
    clock: { now: () => Effect.succeed("2026-10-20T00:00:00.000Z") },
    authoritySnapshot: authoritySnapshotOverride ?? undefined,
    ...(qualificationIo === undefined ? {} : { qualificationIo }),
  };
  mutate?.(state);
  return {
    preparation: makeSandboxPolicyDecisionPreparation(dependencies),
    transaction,
    state,
  };
};
