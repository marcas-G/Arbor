import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findArborConfigFile } from "../../../../apps/single-workspace/src/settings/provider-config.js";
import type {
  ProductionFixture,
  ProductionFixtureSetupProbeEvent,
} from "../../../functional/support/production-fixture.js";
import type {
  CapturedProviderToolCall,
  ProviderResponseGateSelector,
} from "../provider-response-gate.mjs";
import { decodeProviderToolCalls } from "../provider-response-gate.mjs";

export {
  providerCaptureMatchesSelector,
  readProviderCaptures,
  waitForHeldProviderResponse,
} from "../provider-response-gate.js";
export type { CapturedProviderToolCall, ProviderResponseGateSelector };

export interface RealProviderConfig {
  readonly path: string;
  readonly deploymentId: string;
  readonly modelRef: string;
  readonly endpoint: string;
  readonly wireModelName: string;
  readonly secretKind: "env" | "file" | "inline";
}

export type RealProviderReadiness =
  | { readonly ready: true; readonly config: RealProviderConfig }
  | { readonly ready: false; readonly reason: string };

export interface ProviderCapture {
  readonly event:
    | "request-start"
    | "response-complete"
    | "response-held"
    | "response-released"
    | "response-capture-failed"
    | "request-failed";
  readonly requestId: string;
  readonly processId: number;
  readonly sequence: number;
  readonly method: string;
  readonly path: string;
  readonly request?: Record<string, unknown>;
  readonly status?: number;
  readonly responseBodyBase64?: string;
  readonly captureError?: string;
  readonly error?: string;
}

/** A response-gated upstream reply, joined by exact request identity with its
 * `response-complete` capture. The event remains `response-held`; the complete
 * response fields are copied only after the pair has been consistency-checked. */
export interface CorrelatedHeldProviderResponseCapture extends ProviderCapture {
  readonly event: "response-held";
  readonly status: number;
  readonly responseBodyBase64: string;
}

export interface StartedRealProviderFixture {
  readonly fixture: ProductionFixture;
  readonly captureFile: string;
  readonly evidenceDirectory: string;
  readonly privateRunDirectory: string;
  readonly archiveResultDirectory: string;
  readonly ownsArchiveResultDirectory: boolean;
  readonly responseGateDirectory?: string;
  fixtureArchiveDirectory?: string;
}

export interface WorkspaceFileSnapshot {
  readonly entries: Readonly<
    Record<
      string,
      {
        readonly kind: "file" | "directory";
        readonly size?: number;
        readonly sha256?: string;
        readonly bytesBase64?: string;
      }
    >
  >;
}

export const createRealProviderFixtureDaemonSetup = (input: {
  readonly baseDaemonEnvironment: Readonly<Record<string, string>>;
  /** Mutable by design: setupProbe may add fixture-private paths after clone,
   * and startProductionFixture reuses this object for every daemon restart. */
  readonly requiredDaemonEnvironment?: Record<string, string>;
  readonly setupProbe?: (
    event: ProductionFixtureSetupProbeEvent,
  ) => void | Promise<void>;
}) => {
  const requiredDaemonEnvironment = input.requiredDaemonEnvironment ?? {};
  const allowedKeys = new Set([
    "ARBOR_AUTH_TOKENS",
    "ARBOR_SANDBOX_AUTHORITY_SOURCE_FILE",
  ]);
  const assertRequiredEnvironmentSafe = (fixtureDirectory?: string) => {
    const unexpectedKey = Object.keys(requiredDaemonEnvironment).find(
      (key) => !allowedKeys.has(key),
    );
    if (unexpectedKey !== undefined) {
      throw new Error(
        `required test daemon environment is not allowlisted: ${unexpectedKey}`,
      );
    }
    const authTokens = requiredDaemonEnvironment.ARBOR_AUTH_TOKENS;
    if (
      authTokens !== undefined &&
      authTokens !== "local=user:local,operator=user:operator"
    ) {
      throw new Error(
        "P11 fixture auth tokens differ from the local test pair",
      );
    }
    const authoritySourceFile =
      requiredDaemonEnvironment.ARBOR_SANDBOX_AUTHORITY_SOURCE_FILE;
    if (authoritySourceFile !== undefined) {
      if (fixtureDirectory === undefined || !isAbsolute(authoritySourceFile)) {
        throw new Error(
          "P11 authority source must be an absolute path inside the private fixture",
        );
      }
      const authorityRelativePath = relative(
        resolve(fixtureDirectory),
        resolve(authoritySourceFile),
      );
      if (
        authorityRelativePath.length === 0 ||
        authorityRelativePath === ".." ||
        authorityRelativePath.startsWith(`..${sep}`) ||
        isAbsolute(authorityRelativePath)
      ) {
        throw new Error(
          "P11 authority source must be an absolute path inside the private fixture",
        );
      }
    }
  };
  assertRequiredEnvironmentSafe();
  const daemonEnvironment: Record<string, string> = {
    ...input.baseDaemonEnvironment,
    ...requiredDaemonEnvironment,
  };
  return {
    daemonEnvironment,
    setupProbe: async (event: ProductionFixtureSetupProbeEvent) => {
      await input.setupProbe?.(event);
      assertRequiredEnvironmentSafe(event.directory);
      Object.assign(daemonEnvironment, requiredDaemonEnvironment);
    },
  };
};

/** Uses the exact MJS decoder that the Provider fetch hook uses to select a
 * held response, so test assertions and production-hook decisions agree. */
export const decodeCapturedProviderToolCalls = decodeProviderToolCalls;

export const CONFIG_PATH_ENV = "ARBOR_PUBLIC_S1_CONFIG";
export const CAPTURE_FILE_ENV = "ARBOR_PUBLIC_S1_CAPTURE_FILE";
export const CAPTURE_ENDPOINT_ENV = "ARBOR_PUBLIC_S1_CAPTURE_ENDPOINT";
export const EVIDENCE_ROOT_ENV = "ARBOR_PUBLIC_REAL_EVIDENCE_ROOT";
export const repositoryRoot = resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);

const isWithinDirectory = (parent: string, candidate: string): boolean => {
  const rel = relative(parent, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
};

export type EvidenceRootReadiness =
  | { readonly ready: true; readonly path: string }
  | { readonly ready: false; readonly reason: string };

export const validateRealJourneyEvidenceRoot = (
  configuredPath = process.env[EVIDENCE_ROOT_ENV],
  worktreeRoot = repositoryRoot,
): EvidenceRootReadiness => {
  if (configuredPath === undefined || configuredPath.trim().length === 0) {
    return {
      ready: false,
      reason: `set ${EVIDENCE_ROOT_ENV} to this worktree's existing .test-results directory or a descendant; each journey creates a P39-private run directory`,
    };
  }
  try {
    const canonicalWorktree = resolve(worktreeRoot);
    const resultsRoot = resolve(canonicalWorktree, ".test-results");
    const requested = resolve(canonicalWorktree, configuredPath);
    if (
      (requested !== resultsRoot &&
        !isWithinDirectory(resultsRoot, requested)) ||
      !existsSync(requested)
    ) {
      return {
        ready: false,
        reason:
          "evidence root must be an existing descendant of this worktree's .test-results",
      };
    }
    if (!lstatSync(requested).isDirectory()) {
      return { ready: false, reason: "evidence root must be a directory" };
    }
    const relativeRoot = relative(canonicalWorktree, requested);
    let cursor = canonicalWorktree;
    for (const segment of relativeRoot.split(sep)) {
      cursor = join(cursor, segment);
      if (lstatSync(cursor).isSymbolicLink()) {
        return {
          ready: false,
          reason: "evidence root may not traverse a symlink or reparse point",
        };
      }
    }
    const canonicalResultsRoot = realpathSync(resultsRoot);
    const canonicalRequested = realpathSync(requested);
    if (
      canonicalRequested !== canonicalResultsRoot &&
      !isWithinDirectory(canonicalResultsRoot, canonicalRequested)
    ) {
      return {
        ready: false,
        reason: "evidence root resolves outside this worktree's .test-results",
      };
    }
    return { ready: true, path: requested };
  } catch {
    return {
      ready: false,
      reason: "evidence root is unavailable or cannot be safely canonicalized",
    };
  }
};

export const discoverProductionProviderConfig = (): RealProviderReadiness => {
  try {
    const configPath =
      process.env[CONFIG_PATH_ENV]?.trim() ||
      process.env.ARBOR_CONFIG?.trim() ||
      (existsSync("C:\\Arbor\\arbor.config.json")
        ? "C:\\Arbor\\arbor.config.json"
        : undefined);
    const previousConfigPath = process.env.ARBOR_CONFIG;
    let found: ReturnType<typeof findArborConfigFile>;
    try {
      if (configPath !== undefined)
        process.env.ARBOR_CONFIG = resolve(configPath);
      found = findArborConfigFile();
    } finally {
      if (configPath !== undefined) {
        if (previousConfigPath === undefined) delete process.env.ARBOR_CONFIG;
        else process.env.ARBOR_CONFIG = previousConfigPath;
      }
    }
    if (found === undefined) {
      return {
        ready: false,
        reason: "production arbor.config.json was not found",
      };
    }
    if (!found.ok) {
      return { ready: false, reason: "production provider config is invalid" };
    }
    const provider = found.config.provider;
    const secretKind = provider.secret?.kind;
    const missing: Array<string> = [];
    if (provider.deploymentId.trim().length === 0) missing.push("deploymentId");
    if (provider.modelRef.trim().length === 0) missing.push("modelRef");
    if (
      provider.endpoint?.trim().length === 0 ||
      provider.endpoint === undefined
    ) {
      missing.push("endpoint");
    }
    if (
      provider.wireModelName?.trim().length === 0 ||
      provider.wireModelName === undefined
    ) {
      missing.push("wireModelName");
    }
    if (
      secretKind !== "env" &&
      secretKind !== "file" &&
      secretKind !== "inline"
    ) {
      missing.push("SecretStore-backed provider.secret");
    }
    if (missing.length > 0) {
      return {
        ready: false,
        reason: `production config missing ${missing.join(", ")}`,
      };
    }
    const endpoint = provider.endpoint as string;
    const parsedEndpoint = new URL(endpoint);
    if (
      parsedEndpoint.protocol !== "https:" &&
      parsedEndpoint.protocol !== "http:"
    ) {
      return {
        ready: false,
        reason: "production provider endpoint must use HTTP(S)",
      };
    }
    return {
      ready: true,
      config: {
        path: resolve(found.path),
        deploymentId: provider.deploymentId,
        modelRef: provider.modelRef,
        endpoint,
        wireModelName: provider.wireModelName as string,
        secretKind: secretKind as RealProviderConfig["secretKind"],
      },
    };
  } catch {
    // Parser errors may include config values; keep readiness diagnostics value-free.
    return {
      ready: false,
      reason: "production provider config could not be resolved",
    };
  }
};
