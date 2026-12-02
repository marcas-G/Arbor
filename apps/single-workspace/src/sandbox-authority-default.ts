import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TrustedHostConfigurationSourceService } from "@arbor/ports";
import { Effect } from "effect";
import { makeSandboxAuthorityProvisioningFileStore } from "./sandbox-authority-provisioning-file-store.js";

export interface DefaultSandboxAuthorityPaths {
  readonly protectedRoot: string;
  readonly sourceFile: string;
  readonly highWaterFile: string;
  readonly forensicDirectory: string;
  readonly sourceIdentity: string;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value !== undefined && value.length > 0 ? value : undefined;

const pathExists = (targetPath: string): boolean => {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
};

const isFileDatabasePath = (value: string | undefined): value is string =>
  value !== undefined &&
  value.length > 0 &&
  value !== ":memory:" &&
  !value.startsWith("file::memory:");

/** The ordinary launcher uses a single coherent per-installation location.
 * Explicit context env vars (`ARBOR_SANDBOX_AUTHORITY_DIR`, `ARBOR_DATA_DIR`,
 * `ARBOR_DB`) take strict precedence and never fall back to host user defaults. */
export const defaultSandboxAuthorityPaths =
  (): DefaultSandboxAuthorityPaths => {
    const explicitAuthority = nonEmpty(process.env.ARBOR_SANDBOX_AUTHORITY_DIR);
    const explicitDataDir = nonEmpty(process.env.ARBOR_DATA_DIR);
    const explicitDb = process.env.ARBOR_DB;
    const xdgDataHome = nonEmpty(process.env.XDG_DATA_HOME);
    const baseDataHome = xdgDataHome ?? join(homedir(), ".local", "share");
    const primaryParent = resolve(baseDataHome, "arbor");
    const legacyParent = resolve(baseDataHome, "Arbor");
    const primaryDefaultRoot = resolve(primaryParent, "sandbox-authority");
    const legacyDefaultRoot = resolve(legacyParent, "sandbox-authority");
    const legacyInstallLock = resolve(
      legacyParent,
      ".sandbox-authority-install.lock",
    );
    const useLegacy =
      !pathExists(primaryDefaultRoot) &&
      !pathExists(primaryParent) &&
      (pathExists(legacyDefaultRoot) || pathExists(legacyInstallLock));
    const protectedRoot =
      explicitAuthority !== undefined
        ? resolve(explicitAuthority)
        : explicitDataDir !== undefined
          ? resolve(explicitDataDir, "sandbox-authority")
          : isFileDatabasePath(explicitDb)
            ? resolve(dirname(resolve(explicitDb)), "sandbox-authority")
            : useLegacy
              ? legacyDefaultRoot
              : primaryDefaultRoot;
    return {
      protectedRoot,
      sourceFile: join(protectedRoot, "authority-bundle.json"),
      highWaterFile: join(protectedRoot, "authority-high-water.json"),
      forensicDirectory: join(protectedRoot, "forensic"),
      sourceIdentity: "host:arbor-linux-user",
    };
  };

/**
 * Load the host-protected source when an operator has provisioned it. Missing
 * material is a normal first-install state and returns undefined, leaving all
 * native process execution fail-closed. Invalid material is also treated as
 * unavailable; the authoritative loader will report the typed reason once a
 * daemon is running.
 */
export const defaultSandboxAuthoritySource = ():
  | TrustedHostConfigurationSourceService
  | undefined => {
  const paths = defaultSandboxAuthorityPaths();
  if (
    !pathExists(paths.protectedRoot) ||
    !pathExists(paths.sourceFile) ||
    !pathExists(paths.highWaterFile) ||
    !pathExists(paths.forensicDirectory)
  )
    return undefined;
  try {
    return Effect.runSync(makeSandboxAuthorityProvisioningFileStore(paths));
  } catch {
    return undefined;
  }
};
