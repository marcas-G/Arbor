import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { SandboxAuthorityLoadErrorV1 } from "@arbor/domain";
import {
  moveP39ProtectedFileAtomically,
  validateProtectedDirectory,
  validateProtectedFile,
} from "@arbor/persistence-sqlite";
import {
  SandboxAuthorityProvisioningStore,
  type SandboxAuthorityProvisioningStoreService,
} from "@arbor/ports";
import { Effect } from "effect";

export interface SandboxAuthorityProvisioningFilePaths {
  readonly protectedRoot: string;
  readonly sourceFile: string;
  readonly highWaterFile: string;
  readonly forensicDirectory: string;
  readonly sourceIdentity: string;
}

export interface SandboxAuthorityProvisioningFileStoreError {
  readonly _tag: "SandboxAuthorityProvisioningFileStoreError";
  readonly code:
    | "ProtectedRootInvalid"
    | "SourcePathInvalid"
    | "HighWaterPathInvalid"
    | "PathOutsideProtectedRoot"
    | "SourceIdentityInvalid"
    | "ProtectedRootModeInvalid"
    | "ProtectedFileModeInvalid"
    | "ProtectedPathInvalid"
    | "CrossVolumePath"
    | "ForensicDirectoryInvalid"
    | "ForensicDirectoryModeInvalid"
    | "SourceUnreadable"
    | "HighWaterUnreadable"
    | "AtomicReplaceFailed"
    | "ForensicEvidenceConflict"
    | "ForensicEvidenceWriteFailed"
    | "AuditAppendFailed";
}

const result = <A>(effect: () => A, failure: SandboxAuthorityLoadErrorV1) =>
  Effect.try({ try: effect, catch: () => failure });

const normalizedPath = (path: string) =>
  process.platform === "win32"
    ? path.replaceAll("/", "\\").toLowerCase()
    : path;

const withinRoot = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (!isAbsolute(rel) && !rel.startsWith(`..${sep}`) && rel !== "..")
  );
};

const hasNoReparsePath = (
  path: string,
  kind: "directory" | "file",
): boolean => {
  try {
    if (!isAbsolute(path)) return false;
    const resolved = resolve(path);
    const canonical = realpathSync.native(resolved);
    if (normalizedPath(canonical) !== normalizedPath(resolved)) return false;
    const stat = lstatSync(resolved, { bigint: true });
    return (
      !stat.isSymbolicLink() &&
      (kind === "directory" ? stat.isDirectory() : stat.isFile())
    );
  } catch {
    return false;
  }
};

const flushDirectory = (directory: string) => {
  // Windows does not expose directory fsync through Node. Its atomic path uses
  // MoveFileEx(MOVEFILE_WRITE_THROUGH); POSIX requires a directory fsync.
  if (process.platform === "win32") return;
  const descriptor = openSync(directory, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
};

const isErrnoCode = (error: unknown, code: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as NodeJS.ErrnoException).code === code;

const exactPosixModeOfStat = (
  stat: BigIntStats,
  expectedMode: 0o600 | 0o700,
): boolean => {
  if (process.platform === "win32") return true;
  const currentUid = process.getuid?.();
  return (
    currentUid !== undefined &&
    stat.uid === BigInt(currentUid) &&
    (stat.mode & 0o777n) === BigInt(expectedMode)
  );
};

const exactPosixMode = (path: string, expectedMode: 0o600 | 0o700): boolean => {
  if (process.platform === "win32") return true;
  try {
    return exactPosixModeOfStat(statSync(path, { bigint: true }), expectedMode);
  } catch {
    return false;
  }
};

type VerifiedProtectedFileRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly content: string };

const readVerifiedProtectedFile = (
  filePath: string,
  expectedDevice: bigint,
): VerifiedProtectedFileRead => {
  let descriptor: number;
  try {
    descriptor = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    return isErrnoCode(error, "ENOENT")
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (
      !stat.isFile() ||
      stat.dev !== expectedDevice ||
      !exactPosixModeOfStat(stat, 0o600) ||
      !hasNoReparsePath(filePath, "file") ||
      !validateProtectedFile(filePath)
    ) {
      return { kind: "invalid" };
    }
    return { kind: "ok", content: readFileSync(descriptor, "utf8") };
  } catch {
    return { kind: "invalid" };
  } finally {
    closeSync(descriptor);
  }
};

const verifyExistingFileDevice = (
  filePath: string,
  expectedDevice: bigint,
): boolean => {
  let descriptor: number;
  try {
    descriptor = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    return stat.isFile() && stat.dev === expectedDevice;
  } catch {
    return false;
  } finally {
    closeSync(descriptor);
  }
};

/** Creates a file-backed provisioning port only after validating the explicit
 * protected root, active inputs and all same-volume/path constraints. The
 * caller must not construct this adapter from daemon configuration. */
export const makeSandboxAuthorityProvisioningFileStore = (
  paths: SandboxAuthorityProvisioningFilePaths,
): Effect.Effect<
  SandboxAuthorityProvisioningStoreService,
  SandboxAuthorityProvisioningFileStoreError
> =>
  Effect.try({
    try: () => {
      const root = resolve(paths.protectedRoot);
      const source = resolve(paths.sourceFile);
      const highWater = resolve(paths.highWaterFile);
      const forensic = resolve(paths.forensicDirectory);
      if (
        !hasNoReparsePath(root, "directory") ||
        !validateProtectedDirectory(root)
      )
        throw fileStoreError("ProtectedRootInvalid");
      if (
        !withinRoot(root, source) ||
        !withinRoot(root, highWater) ||
        !withinRoot(root, forensic)
      )
        throw fileStoreError("PathOutsideProtectedRoot");
      if (
        paths.sourceIdentity.trim() !== paths.sourceIdentity ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(paths.sourceIdentity)
      )
        throw fileStoreError("SourceIdentityInvalid");
      if (!hasNoReparsePath(source, "file") || !validateProtectedFile(source))
        throw fileStoreError("SourcePathInvalid");
      if (
        !hasNoReparsePath(highWater, "file") ||
        !validateProtectedFile(highWater)
      )
        throw fileStoreError("HighWaterPathInvalid");
      if (!exactPosixMode(root, 0o700))
        throw fileStoreError("ProtectedRootModeInvalid");
      if (!exactPosixMode(source, 0o600) || !exactPosixMode(highWater, 0o600))
        throw fileStoreError("ProtectedFileModeInvalid");
      const rootDevice = statSync(root, { bigint: true }).dev;
      const sourceStat = statSync(source, { bigint: true });
      const highWaterStat = statSync(highWater, { bigint: true });
      if (
        rootDevice === 0n ||
        sourceStat.dev !== rootDevice ||
        highWaterStat.dev !== rootDevice ||
        sourceStat.nlink !== 1n ||
        highWaterStat.nlink !== 1n
      )
        throw fileStoreError("CrossVolumePath");
      if (
        !hasNoReparsePath(forensic, "directory") ||
        statSync(forensic, { bigint: true }).dev !== rootDevice ||
        !validateProtectedDirectory(forensic) ||
        !exactPosixMode(forensic, 0o700)
      )
        throw fileStoreError("ForensicDirectoryInvalid");
      if (!exactPosixMode(forensic, 0o700))
        throw fileStoreError("ForensicDirectoryModeInvalid");
      const auditFile = join(forensic, "authority-audit.jsonl");
      const atomicCreateOnly = (
        target: string,
        exactBytes: string,
      ): boolean => {
        if (!hasNoReparsePath(dirname(target), "directory")) return false;
        const temporary = join(
          dirname(target),
          `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`,
        );
        const descriptor = openSync(temporary, "wx", 0o600);
        let tempValid = false;
        try {
          writeFileSync(descriptor, exactBytes, "utf8");
          fsyncSync(descriptor);
          const tempStat = fstatSync(descriptor, { bigint: true });
          tempValid =
            tempStat.isFile() &&
            tempStat.dev === rootDevice &&
            exactPosixModeOfStat(tempStat, 0o600);
        } finally {
          closeSync(descriptor);
        }
        if (
          !tempValid ||
          !hasNoReparsePath(temporary, "file") ||
          !validateProtectedFile(temporary)
        )
          return false;
        let moved = false;
        if (process.platform === "win32") {
          moved = moveP39ProtectedFileAtomically(temporary, target, false);
        } else {
          try {
            linkSync(temporary, target);
            unlinkSync(temporary);
            flushDirectory(dirname(target));
            moved = true;
          } catch {
            try {
              unlinkSync(temporary);
            } catch {
              // Best-effort cleanup of unlinked temporary file.
            }
            moved = false;
          }
        }
        if (!moved) return false;
        const verified = readVerifiedProtectedFile(target, rootDevice);
        return verified.kind === "ok" && verified.content === exactBytes;
      };
      return SandboxAuthorityProvisioningStore.of({
        readVerifiedSandboxAuthorityBundle: () =>
          result(() => {
            if (
              !hasNoReparsePath(root, "directory") ||
              !hasNoReparsePath(source, "file") ||
              !validateProtectedDirectory(root) ||
              !validateProtectedFile(source)
            )
              throw new Error("source protection changed");
            const canonicalJson = readFileSync(source, "utf8");
            const raw: unknown = JSON.parse(canonicalJson);
            if (
              typeof raw !== "object" ||
              raw === null ||
              !("sourceIdentity" in raw) ||
              raw.sourceIdentity !== paths.sourceIdentity
            )
              throw new Error("source identity mismatch");
            return { sourceIdentity: paths.sourceIdentity, canonicalJson };
          }, "SourceUnreadable"),
        readSandboxAuthorityHighWater: () =>
          result(() => {
            if (
              !hasNoReparsePath(root, "directory") ||
              !hasNoReparsePath(highWater, "file") ||
              !validateProtectedDirectory(root) ||
              !validateProtectedFile(highWater)
            )
              throw new Error("high-water protection changed");
            return readFileSync(highWater, "utf8");
          }, "HighWaterUnreadable"),
        commitSandboxAuthorityHighWater: (canonicalJson) =>
          result(
            () => atomicReplace(highWater, canonicalJson),
            "HighWaterCommitFailed",
          ),
        appendSandboxAuthorityAudit: (canonicalJson) =>
          result(() => {
            if (
              !hasNoReparsePath(forensic, "directory") ||
              !validateProtectedDirectory(forensic)
            )
              throw new Error("audit directory protection changed");
            const appendFlags =
              constants.O_WRONLY |
              constants.O_APPEND |
              (constants.O_NOFOLLOW ?? 0);
            let descriptor: number;
            try {
              descriptor = openSync(auditFile, appendFlags);
            } catch (error) {
              if (!isErrnoCode(error, "ENOENT")) throw error;
              if (!atomicCreateOnly(auditFile, ""))
                throw new Error("audit file create failed");
              descriptor = openSync(auditFile, appendFlags);
            }
            try {
              const stat = fstatSync(descriptor, { bigint: true });
              if (
                !stat.isFile() ||
                stat.dev !== rootDevice ||
                !exactPosixModeOfStat(stat, 0o600) ||
                !hasNoReparsePath(auditFile, "file") ||
                !validateProtectedFile(auditFile)
              )
                throw new Error("audit file protection changed");
              appendFileSync(descriptor, `${canonicalJson}\n`, "utf8");
              fsyncSync(descriptor);
            } finally {
              closeSync(descriptor);
            }
            flushDirectory(forensic);
            return true;
          }, "SourceUnreadable"),
        readSandboxAuthorityAuditForensic: () =>
          result(() => {
            if (
              !hasNoReparsePath(forensic, "directory") ||
              !validateProtectedDirectory(forensic)
            )
              throw new Error("audit protection changed");
            const verified = readVerifiedProtectedFile(auditFile, rootDevice);
            if (verified.kind !== "ok")
              throw new Error("audit protection changed");
            return verified.content;
          }, "SourceUnreadable"),
        writeSandboxAuthorityBundleAtomically: (canonicalJson) =>
          result(
            () => atomicReplace(source, canonicalJson),
            "SourceUnreadable",
          ),
        preserveForensicEvidence: ({ evidenceId, exactBytes }) =>
          result(() => {
            if (!/^[a-z0-9-]{1,96}$/u.test(evidenceId))
              throw new Error("evidence id malformed");
            const filename = join(forensic, `${evidenceId}.raw`);
            if (
              !hasNoReparsePath(forensic, "directory") ||
              !validateProtectedDirectory(forensic)
            )
              throw new Error("forensic directory protection changed");
            let verified = readVerifiedProtectedFile(filename, rootDevice);
            if (verified.kind === "missing") {
              atomicCreateOnly(filename, exactBytes);
              verified = readVerifiedProtectedFile(filename, rootDevice);
            }
            if (verified.kind !== "ok" || verified.content !== exactBytes)
              throw new Error("forensic evidence readback mismatch");
            return true;
          }, "SourceUnreadable"),
        readForensicEvidence: (evidenceId) =>
          result(() => {
            if (!/^[a-z0-9-]{1,96}$/u.test(evidenceId))
              throw new Error("evidence id malformed");
            const filename = join(forensic, `${evidenceId}.raw`);
            const verified = readVerifiedProtectedFile(filename, rootDevice);
            if (verified.kind === "missing") return undefined;
            if (verified.kind !== "ok")
              throw new Error("forensic evidence protection changed");
            return verified.content;
          }, "SourceUnreadable"),
        readLinuxSandboxQualificationEvidence: (ref) =>
          result(() => {
            const digest = /^blob:sha256:([0-9a-f]{64})$/u.exec(ref)?.[1];
            if (digest === undefined) throw new Error("evidence ref malformed");
            if (
              !hasNoReparsePath(forensic, "directory") ||
              !validateProtectedDirectory(forensic)
            )
              throw new Error("forensic directory protection changed");
            for (const name of readdirSync(forensic)) {
              if (
                !name.endsWith(".raw") ||
                !/^[a-z0-9-]{1,96}\.raw$/u.test(name)
              )
                continue;
              const filename = join(forensic, name);
              if (
                !hasNoReparsePath(filename, "file") ||
                !validateProtectedFile(filename) ||
                !exactPosixMode(filename, 0o600)
              )
                throw new Error("forensic evidence protection changed");
              const bytes = readFileSync(filename);
              if (createHash("sha256").update(bytes).digest("hex") === digest)
                return bytes.toString("utf8");
            }
            return undefined;
          }, "SourceUnreadable"),
      } satisfies SandboxAuthorityProvisioningStoreService);

      function atomicReplace(target: string, exactBytes: string): boolean {
        if (
          !hasNoReparsePath(root, "directory") ||
          !hasNoReparsePath(target, "file") ||
          !validateProtectedDirectory(root) ||
          !validateProtectedFile(target) ||
          !verifyExistingFileDevice(target, rootDevice)
        )
          return false;
        const temporary = join(
          dirname(target),
          `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`,
        );
        const descriptor = openSync(temporary, "wx", 0o600);
        let tempValid = false;
        try {
          writeFileSync(descriptor, exactBytes, "utf8");
          fsyncSync(descriptor);
          const tempStat = fstatSync(descriptor, { bigint: true });
          tempValid =
            tempStat.isFile() &&
            tempStat.dev === rootDevice &&
            exactPosixModeOfStat(tempStat, 0o600);
        } finally {
          closeSync(descriptor);
        }
        if (
          !tempValid ||
          !hasNoReparsePath(temporary, "file") ||
          !validateProtectedFile(temporary)
        ) {
          // The unique temporary has no authority and is deliberately left
          // untouched if its protection cannot be proven.
          return false;
        }
        let moved: boolean;
        if (process.platform === "win32") {
          moved = moveP39ProtectedFileAtomically(temporary, target, true);
        } else {
          renameSync(temporary, target);
          flushDirectory(dirname(target));
          moved = true;
        }
        if (!moved) return false;
        const verified = readVerifiedProtectedFile(target, rootDevice);
        return verified.kind === "ok" && verified.content === exactBytes;
      }
    },
    catch: (cause) =>
      isFileStoreError(cause) ? cause : fileStoreError("ProtectedPathInvalid"),
  });

const fileStoreError = (
  code: SandboxAuthorityProvisioningFileStoreError["code"],
): SandboxAuthorityProvisioningFileStoreError => ({
  _tag: "SandboxAuthorityProvisioningFileStoreError",
  code,
});

const isFileStoreError = (
  cause: unknown,
): cause is SandboxAuthorityProvisioningFileStoreError =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  cause._tag === "SandboxAuthorityProvisioningFileStoreError";
