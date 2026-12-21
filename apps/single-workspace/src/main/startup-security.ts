import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isLoopbackListenerHost } from "../transport/v1-transport-common.js";

export type ControlPlaneStartupSecurityDecision =
  | {
      readonly ok: true;
      readonly allowUnauthenticatedLoopback: boolean;
      readonly isProductionBundle: boolean;
    }
  | {
      readonly ok: false;
      readonly exitCode: number;
      readonly code:
        | "NON_LOOPBACK_HOST_FORBIDDEN"
        | "UNAUTHENTICATED_LOOPBACK_FORBIDDEN_IN_PRODUCTION"
        | "UNAUTHENTICATED_LOOPBACK_REQUIRES_TEST_BUILD";
      readonly message: string;
    };

const isTruthyEnvFlag = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
};

/**
 * Detect whether the daemon entrypoint is running out of a packaged production
 * release bundle (`<installRoot>/RELEASE_MANIFEST.json`). Because this checks
 * the install tree on disk relative to the executing script, ambient env vars
 * cannot spoof a production bundle into test mode.
 */
export const detectProductionBundleRoot = (
  entryFilePath: string | undefined,
): string | undefined => {
  if (entryFilePath === undefined || entryFilePath.length === 0) {
    return undefined;
  }
  const installRoot = resolve(dirname(resolve(entryFilePath)), "../../..");
  return existsSync(join(installRoot, "RELEASE_MANIFEST.json"))
    ? installRoot
    : undefined;
};

export const evaluateControlPlaneStartupSecurity = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly entryFilePath?: string | undefined;
  readonly isProductionBundleOverride?: boolean | undefined;
}): ControlPlaneStartupSecurityDecision => {
  const rawHost = input.env.ARBOR_HTTP_HOST;
  if (
    rawHost !== undefined &&
    rawHost.trim().length > 0 &&
    !isLoopbackListenerHost(rawHost)
  ) {
    return {
      ok: false,
      exitCode: 2,
      code: "NON_LOOPBACK_HOST_FORBIDDEN",
      message: `arbor daemon blocked: ARBOR_HTTP_HOST="${rawHost.trim()}" is not a loopback address. Control plane listening is strictly restricted to loopback (127.0.0.1 / ::1 / localhost).`,
    };
  }

  const isProductionBundle =
    input.isProductionBundleOverride ??
    (isTruthyEnvFlag(input.env.ARBOR_PRODUCTION_BUNDLE) ||
      detectProductionBundleRoot(input.entryFilePath) !== undefined);

  const requestedUnauthenticatedLoopback = isTruthyEnvFlag(
    input.env.ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK,
  );
  if (!requestedUnauthenticatedLoopback) {
    return {
      ok: true,
      allowUnauthenticatedLoopback: false,
      isProductionBundle,
    };
  }

  if (
    isProductionBundle ||
    input.env.NODE_ENV?.trim().toLowerCase() === "production"
  ) {
    return {
      ok: false,
      exitCode: 2,
      code: "UNAUTHENTICATED_LOOPBACK_FORBIDDEN_IN_PRODUCTION",
      message:
        "arbor daemon blocked: ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is forbidden in production builds and release bundles. Unset ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK to start with the required daemon.token or explicit authentication.",
    };
  }

  const isExplicitTestBuild =
    isTruthyEnvFlag(input.env.ARBOR_TEST_HARNESS) ||
    input.env.NODE_ENV?.trim().toLowerCase() === "test" ||
    input.env.VITEST === "true";
  if (!isExplicitTestBuild) {
    return {
      ok: false,
      exitCode: 2,
      code: "UNAUTHENTICATED_LOOPBACK_REQUIRES_TEST_BUILD",
      message:
        "arbor daemon blocked: ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is allowed only in explicit test builds (ARBOR_TEST_HARNESS=1 / NODE_ENV=test / VITEST=true outside a production bundle).",
    };
  }

  return {
    ok: true,
    allowUnauthenticatedLoopback: true,
    isProductionBundle: false,
  };
};
