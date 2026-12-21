import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { release } from "node:os";
import {
  decodeCanonicalSandboxLinuxQualificationManifestV2,
  encodeSandboxEnforcementRuleSetV1,
  encodeSandboxEnforcementRuleSetV2,
  encodeSandboxLinuxQualificationManifestV2,
  type SandboxLinuxQualificationArtifactHashV2,
  sandboxEnforcementRuleSetV1ForProvider,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import {
  evaluateLinuxAbstractUnixIsolation,
  LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
} from "./landlock-abstract-unix.js";
import {
  EXPERIMENTAL_VERSION,
  LINUX_BWRAP_PROVIDER_ID,
  type LinuxProbeInput,
  MACOS_SEATBELT_PROVIDER_ID,
  type NativePosixCapability,
  type NativePosixProbe,
  type PrerequisiteStatus,
  type SeatbeltProbe,
  type SeatbeltProbeInput,
} from "./types.js";

const prerequisiteDetectionRef = (prerequisites: unknown): string =>
  `sha256:${createHash("sha256").update(JSON.stringify(prerequisites)).digest("hex")}`;

const linuxRequiredPrerequisites = (probe: NativePosixProbe) => ({
  bwrapExecutable: probe.bwrapExecutable,
  userNamespaceProbe: probe.userNamespaceProbe,
  mountNamespaceProbe: probe.mountNamespaceProbe,
  pidNamespaceProbe: probe.pidNamespaceProbe,
  networkNamespaceProbe: probe.networkNamespaceProbe,
  cgroupV2Hierarchy: probe.cgroupV2Hierarchy,
  cgroupPidsController: probe.cgroupPidsController,
  cgroupMemoryController: probe.cgroupMemoryController,
  cgroupCpuController: probe.cgroupCpuController,
  processKillApi: probe.processKillApi,
});

const linuxPrerequisiteStatuses = (probe: NativePosixProbe) => ({
  ...linuxRequiredPrerequisites(probe),
  seccompInterface: probe.seccompInterface,
  networkBrokerChannel: probe.networkBrokerChannel,
});

const unavailableLinuxProbe = (platform: string): NativePosixProbe => ({
  platform,
  bwrapExecutable: "Unavailable",
  userNamespaceProbe: "Unavailable",
  mountNamespaceProbe: "Unavailable",
  pidNamespaceProbe: "Unavailable",
  networkNamespaceProbe: "Unavailable",
  cgroupV2Hierarchy: "Unavailable",
  cgroupPidsController: "Unavailable",
  cgroupMemoryController: "Unavailable",
  cgroupCpuController: "Unavailable",
  seccompInterface: "Unavailable",
  networkBrokerChannel: "Unavailable",
  processKillApi: "Unavailable",
});

const prerequisiteStatus = (available: boolean): PrerequisiteStatus =>
  available ? "PrerequisiteDetected" : "Unavailable";

const hostReadFile = async (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** Verifies complete file bytes without asserting any Supported capability.
 * The independent installer can exercise artifact drift before issuing a
 * manifest, without inventing an authority row or self-referential evidence. */
export const verifyLinuxQualificationArtifacts = async (
  artifacts: ReadonlyArray<SandboxLinuxQualificationArtifactHashV2>,
  readArtifact: NonNullable<LinuxProbeInput["readQualificationArtifact"]>,
): Promise<boolean> => {
  try {
    return (
      await Promise.all(
        artifacts.map(async (artifact) => {
          const bytes = await readArtifact(artifact.role);
          return (
            bytes !== undefined &&
            createHash("sha256").update(bytes).digest("hex") === artifact.sha256
          );
        }),
      )
    ).every(Boolean);
  } catch {
    return false;
  }
};

export interface LinuxProbeRuntimeDeps {
  readonly bwrapExecutable: string;
  readonly setprivExecutable: string;
  readonly hasCommandFilter: boolean;
}

const runLinuxPrerequisiteProbe = async (
  input: LinuxProbeInput,
  probeCommand: NonNullable<LinuxProbeInput["run"]>,
  deps: LinuxProbeRuntimeDeps,
): Promise<NativePosixProbe> => {
  const readFile = input.readFile ?? hostReadFile;
  const namespace = async (flags: ReadonlyArray<string>) =>
    (await probeCommand(deps.bwrapExecutable, [
      "--die-with-parent",
      ...flags,
      "--ro-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--",
      "/bin/true",
    ])) !== undefined;
  const [
    version,
    help,
    setprivHelp,
    controllers,
    seccomp,
    userNs,
    mountNs,
    pidNs,
    netNs,
  ] = await Promise.all([
    probeCommand(deps.bwrapExecutable, ["--version"]),
    probeCommand(deps.bwrapExecutable, ["--help"]),
    probeCommand(deps.setprivExecutable, ["--help"]),
    readFile("/sys/fs/cgroup/cgroup.controllers"),
    readFile("/proc/sys/kernel/seccomp/actions_avail"),
    namespace(["--unshare-user"]),
    namespace(["--unshare-user"]),
    namespace(["--unshare-user", "--unshare-pid"]),
    namespace(["--unshare-user", "--unshare-net"]),
  ]);
  return {
    platform: input.platform,
    bwrapExecutable: prerequisiteStatus(
      version !== undefined && help !== undefined,
    ),
    userNamespaceProbe: prerequisiteStatus(userNs),
    mountNamespaceProbe: prerequisiteStatus(mountNs),
    pidNamespaceProbe: prerequisiteStatus(pidNs),
    networkNamespaceProbe: prerequisiteStatus(netNs),
    cgroupV2Hierarchy: prerequisiteStatus(controllers !== undefined),
    cgroupPidsController: prerequisiteStatus(
      controllers?.split(/\s+/u).includes("pids") ?? false,
    ),
    cgroupMemoryController: prerequisiteStatus(
      controllers?.split(/\s+/u).includes("memory") ?? false,
    ),
    cgroupCpuController: prerequisiteStatus(
      controllers?.split(/\s+/u).includes("cpu") ?? false,
    ),
    seccompInterface: prerequisiteStatus(
      seccomp !== undefined &&
        help?.includes("--seccomp") === true &&
        help.includes("--disable-userns") &&
        help.includes("--assert-userns-disabled") &&
        setprivHelp?.includes("--seccomp-filter") === true &&
        deps.hasCommandFilter,
    ),
    networkBrokerChannel: input.networkBrokerChannel ?? "Unavailable",
    processKillApi: prerequisiteStatus(
      process.platform === "linux" && typeof process.kill === "function",
    ),
  };
};

const expectedEnforcementRuleSetDigest = (
  ruleSetVersion: 1 | 2,
): string | undefined => {
  const ruleSetBytes =
    ruleSetVersion === 2
      ? (() => {
          const ruleSet = sandboxEnforcementRuleSetV2ForProvider(
            LINUX_BWRAP_PROVIDER_ID,
          );
          return ruleSet === undefined
            ? undefined
            : encodeSandboxEnforcementRuleSetV2(ruleSet);
        })()
      : (() => {
          const ruleSet = sandboxEnforcementRuleSetV1ForProvider(
            LINUX_BWRAP_PROVIDER_ID,
          );
          return ruleSet === undefined
            ? undefined
            : encodeSandboxEnforcementRuleSetV1(ruleSet);
        })();
  return ruleSetBytes === undefined
    ? undefined
    : createHash("sha256").update(ruleSetBytes, "utf8").digest("hex");
};

type QualificationRow = NonNullable<
  LinuxProbeInput["qualificationRows"]
>[number];

type QualificationTupleProof = NonNullable<
  NativePosixCapability["qualificationTuples"]
>[number];

const verifyQualificationRowsV2 = async (
  rows: ReadonlyArray<QualificationRow>,
  readEvidence: NonNullable<LinuxProbeInput["readQualificationEvidence"]>,
  readArtifact: LinuxProbeInput["readQualificationArtifact"],
  tupleProofs: Map<string, QualificationTupleProof>,
): Promise<ReadonlyArray<QualificationRow>> =>
  (
    await Promise.all(
      rows.map(async (row) => {
        const json = await readEvidence(row.qualificationEvidenceRef);
        if (json === undefined) return undefined;
        const evidenceDigest = createHash("sha256")
          .update(json, "utf8")
          .digest("hex");
        const manifest =
          decodeCanonicalSandboxLinuxQualificationManifestV2(json);
        const artifactsMatch =
          manifest !== undefined &&
          readArtifact !== undefined &&
          (await verifyLinuxQualificationArtifacts(
            manifest.artifactHashes,
            readArtifact,
          ));
        const matches =
          manifest !== undefined &&
          artifactsMatch &&
          encodeSandboxLinuxQualificationManifestV2(manifest) === json &&
          `blob:sha256:${evidenceDigest}` === row.qualificationEvidenceRef &&
          manifest.providerVersion === row.providerVersion &&
          String(manifest.capabilityRevision) === row.capabilityRevision &&
          manifest.osBuild === row.osBuild &&
          manifest.profile === row.profile &&
          manifest.networkMode === row.networkMode &&
          manifest.enforcementRuleSetDigest === row.enforcementRuleSetDigest;
        if (!matches || manifest === undefined) return undefined;
        tupleProofs.set(row.qualificationEvidenceRef, {
          profile: row.profile,
          networkMode: row.networkMode,
          qualificationEvidenceRef: row.qualificationEvidenceRef,
          validatedLimits: manifest.validatedLimits,
        });
        return row;
      }),
    )
  ).filter((row): row is QualificationRow => row !== undefined);

const resolveLinuxProbeFailureCode = (input: {
  readonly platform: string;
  readonly allDetected: boolean;
  readonly qualifiedRowCount: number;
  readonly candidateRowCount: number;
  readonly expectedRuleSetDigest: string | undefined;
  readonly rowIdentityMatches: boolean;
}): string | null => {
  if (input.platform !== "linux") return "UnsupportedPlatform";
  if (!input.allDetected) return "RequiredPrerequisiteUnavailable";
  if (input.qualifiedRowCount === 0) {
    if (input.candidateRowCount === 0) {
      return "QualificationEvidenceUnavailable";
    }
    return input.expectedRuleSetDigest === undefined
      ? "ProviderRuleSetUnavailable"
      : "QualificationMaterialMismatch";
  }
  return input.rowIdentityMatches ? null : "QualificationMaterialMismatch";
};

/** Detect Linux prerequisites without creating cgroups or installing packages. */
export const probeLinuxBwrapWithDeps = async (
  input: LinuxProbeInput,
  deps: LinuxProbeRuntimeDeps,
): Promise<NativePosixCapability> => {
  let probe = input.probe;
  if (
    probe === undefined &&
    input.platform === "linux" &&
    input.run !== undefined
  ) {
    probe = await runLinuxPrerequisiteProbe(input, input.run, deps);
  }
  probe ??= unavailableLinuxProbe(input.platform);
  const allDetected = Object.values(linuxPrerequisiteStatuses(probe)).every(
    (status) => status === "PrerequisiteDetected",
  );
  const ruleSetVersion = input.enforcementRuleSetVersion ?? 1;
  const expectedRuleSetDigest =
    expectedEnforcementRuleSetDigest(ruleSetVersion);
  const candidateRows = input.qualificationRows ?? [];
  const rows = candidateRows.filter(
    (row) =>
      row.osBuild === (process.platform === "linux" ? release() : "") &&
      row.providerVersion.length > 0 &&
      row.capabilityRevision.length > 0 &&
      expectedRuleSetDigest !== undefined &&
      row.enforcementRuleSetDigest === expectedRuleSetDigest,
  );
  const tupleProofs = new Map<string, QualificationTupleProof>();
  const qualifiedRows =
    ruleSetVersion === 2 && input.readQualificationEvidence !== undefined
      ? await verifyQualificationRowsV2(
          rows,
          input.readQualificationEvidence,
          input.readQualificationArtifact,
          tupleProofs,
        )
      : ruleSetVersion === 2
        ? []
        : rows;
  const firstRow = qualifiedRows[0];
  const rowIdentityMatches =
    firstRow !== undefined &&
    qualifiedRows.every(
      (row) =>
        row.providerVersion === firstRow.providerVersion &&
        row.capabilityRevision === firstRow.capabilityRevision &&
        row.enforcementRuleSetDigest === firstRow.enforcementRuleSetDigest,
    );
  const qualified =
    allDetected && rowIdentityMatches && qualifiedRows.length > 0;
  const failureCode = resolveLinuxProbeFailureCode({
    platform: input.platform,
    allDetected,
    qualifiedRowCount: qualifiedRows.length,
    candidateRowCount: candidateRows.length,
    expectedRuleSetDigest,
    rowIdentityMatches,
  });
  const readFile = input.readFile ?? hostReadFile;
  const lsmList =
    input.platform === "linux"
      ? await readFile("/sys/kernel/security/lsm")
      : undefined;
  const resolvedOsRelease =
    input.osRelease ?? (input.platform === "linux" ? release() : undefined);
  const abstractUnixIsolation = evaluateLinuxAbstractUnixIsolation({
    platform: input.platform,
    ...(resolvedOsRelease === undefined
      ? {}
      : { osRelease: resolvedOsRelease }),
    ...(lsmList === undefined ? {} : { lsmList }),
    launcherAvailable:
      input.landlockLauncherAvailable ??
      (input.platform === "linux" &&
        existsSync(LINUX_LANDLOCK_LAUNCHER_EXECUTABLE)),
    ...(input.landlockAbiVersion === undefined
      ? {}
      : { probedLandlockAbiVersion: input.landlockAbiVersion }),
  });
  return {
    providerId: LINUX_BWRAP_PROVIDER_ID,
    providerVersion: firstRow?.providerVersion ?? EXPERIMENTAL_VERSION,
    capabilityRevision: firstRow?.capabilityRevision ?? "linux-bwrap-probe-v1",
    probeEvidenceRef: prerequisiteDetectionRef(probe),
    enforcementRuleSetDigest: firstRow?.enforcementRuleSetDigest ?? null,
    qualificationEvidenceRef: firstRow?.qualificationEvidenceRef ?? null,
    ...(qualifiedRows.length > 0
      ? {
          qualificationEvidenceRefs: qualifiedRows.map(
            (row) => row.qualificationEvidenceRef,
          ),
          ...(ruleSetVersion === 2
            ? {
                qualificationTuples: qualifiedRows.flatMap((row) => {
                  const proof = tupleProofs.get(row.qualificationEvidenceRef);
                  return proof === undefined ? [] : [proof];
                }),
              }
            : {}),
        }
      : {}),
    status: qualified ? "Supported" : "Experimental",
    boundary: "OsEnforced",
    profiles: [...new Set(qualifiedRows.map((row) => row.profile))],
    networkModes: [...new Set(qualifiedRows.map((row) => row.networkMode))],
    failureCode,
    prerequisites: linuxPrerequisiteStatuses(probe),
    abstractUnixIsolation,
  };
};

export const probeMacOSSeatbelt = async (
  input: SeatbeltProbeInput,
): Promise<NativePosixCapability> => {
  const exists = input.exists ?? existsSync;
  const probe: SeatbeltProbe = {
    platform: input.platform,
    sandboxExecFile: prerequisiteStatus(
      input.platform === "darwin" && exists("/usr/bin/sandbox-exec"),
    ),
    processKillApi: prerequisiteStatus(
      input.platform === "darwin" && typeof process.kill === "function",
    ),
    rlimitHelperFile: prerequisiteStatus(
      input.platform === "darwin" && exists("/usr/bin/prlimit"),
    ),
    networkBrokerChannel: "Unavailable",
  };
  const allDetected =
    input.platform === "darwin" &&
    probe.sandboxExecFile === "PrerequisiteDetected" &&
    probe.processKillApi === "PrerequisiteDetected" &&
    probe.rlimitHelperFile === "PrerequisiteDetected";
  const failureCode =
    input.platform !== "darwin"
      ? "UnsupportedPlatform"
      : allDetected
        ? null
        : "RequiredPrerequisiteUnavailable";
  return {
    providerId: MACOS_SEATBELT_PROVIDER_ID,
    providerVersion: EXPERIMENTAL_VERSION,
    capabilityRevision: "macos-seatbelt-probe-v1",
    probeEvidenceRef: prerequisiteDetectionRef(probe),
    enforcementRuleSetDigest: null,
    qualificationEvidenceRef: null,
    status: "Experimental",
    boundary: "OsEnforced",
    profiles: [],
    networkModes: [],
    failureCode,
    prerequisites: {
      sandboxExecFile: probe.sandboxExecFile,
      processKillApi: probe.processKillApi,
      rlimitHelperFile: probe.rlimitHelperFile,
      networkBrokerChannel: probe.networkBrokerChannel,
    },
  };
};
