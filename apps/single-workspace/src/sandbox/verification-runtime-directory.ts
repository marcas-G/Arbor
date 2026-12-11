import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  BlobStorePortService,
  CanonicalToolObservation,
  ToolRuntimeError,
} from "@arbor/ports";
import { Cause, Effect, Exit, Result } from "effect";
import { VerificationCommandEnvironmentError } from "./verification-command-environment.js";

/** Maximum number of automatic startup retries for an orphaned verification
 * before escalating to human Attention (Domain 02 §4.4 / BE-P1-06). */
export const MAX_ORPHAN_VERIFICATION_RETRIES = 2;

export const shouldAutoRetryOrphanedVerification = (
  priorOrphanRetryCount: number,
): boolean => priorOrphanRetryCount < MAX_ORPHAN_VERIFICATION_RETRIES;

/** Grace window preventing orphan sweeps from deleting a newly created
 * temporary verification copy before it finishes scanning or registers. */
export const ORPHAN_VERIFICATION_GRACE_WINDOW_MS = 60_000;

const activeInFlightVerificationIds = new Set<string>();

export const registerActiveVerificationRun = (verificationId: string): void => {
  if (verificationId.length > 0) {
    activeInFlightVerificationIds.add(verificationId);
  }
};

export const unregisterActiveVerificationRun = (
  verificationId: string,
): void => {
  activeInFlightVerificationIds.delete(verificationId);
};

export const isActiveInFlightVerificationRun = (
  verificationId: string,
): boolean => activeInFlightVerificationIds.has(verificationId);

const isManagedVerificationRunDirName = (name: string): boolean =>
  name.startsWith("ver_") || name.startsWith("verification-");

/** Remove stale verification run directories under `runtimeDirectory` that do
 * not belong to any currently active verification, are not in-flight in this
 * process, and are older than the grace window. Never follows symlinks. */
export const cleanupOrphanVerificationDirectories = (
  runtimeDirectory: string,
  activeVerificationIds: ReadonlySet<string> = new Set(),
  options?: {
    readonly nowMs?: number;
    readonly graceWindowMs?: number;
  },
): ReadonlyArray<string> => {
  let entries: ReadonlyArray<import("node:fs").Dirent>;
  try {
    entries = readdirSync(runtimeDirectory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return [];
    throw error;
  }
  const nowMs = options?.nowMs ?? Date.now();
  const graceWindowMs =
    options?.graceWindowMs ?? ORPHAN_VERIFICATION_GRACE_WINDOW_MS;
  const removed: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!isManagedVerificationRunDirName(entry.name)) continue;
    if (activeVerificationIds.has(entry.name)) continue;
    if (activeInFlightVerificationIds.has(entry.name)) continue;
    const targetPath = join(runtimeDirectory, entry.name);
    if (graceWindowMs > 0) {
      try {
        const st = lstatSync(targetPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (nowMs - st.mtimeMs < graceWindowMs) continue;
      } catch {
        continue;
      }
    }
    rmSync(targetPath, {
      recursive: true,
      force: true,
    });
    removed.push(entry.name);
  }
  return removed;
};

export const resolveVerificationRuntimeDirectory = (
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const explicit = env.ARBOR_VERIFICATION_RUNTIME_DIR?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return resolve(explicit);
  }
  const dataDir = env.ARBOR_DATA_DIR?.trim();
  if (dataDir !== undefined && dataDir.length > 0) {
    return resolve(dataDir, "verification-runs");
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome !== undefined && xdgDataHome.length > 0) {
    return resolve(xdgDataHome, "Arbor", "verification-runs");
  }
  return resolve(homedir(), ".local", "share", "Arbor", "verification-runs");
};

export const ensureVerificationRuntimeParentDirectory = (
  runtimeDirectory: string,
): void => {
  mkdirSync(dirname(runtimeDirectory), { recursive: true, mode: 0o700 });
};

export const persistIndependentVerificationPreparationFailure = (
  blobs: BlobStorePortService,
  input: {
    readonly executionId: string;
    readonly failureCode: string;
    readonly recordedAt: string;
  },
): Effect.Effect<void> =>
  blobs
    .put(
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          kind: "IndependentVerificationPreparationFailure",
          executionId: input.executionId,
          failureCode: input.failureCode,
          recordedAt: input.recordedAt,
        }),
      ),
    )
    .pipe(Effect.asVoid, Effect.ignore);

export type ToolInvokeOutcome =
  | { readonly ok: true; readonly value: CanonicalToolObservation }
  | {
      readonly ok: false;
      readonly cause: ToolRuntimeError;
    }
  | {
      readonly ok: "PreparationDefect";
      readonly defect: VerificationCommandEnvironmentError;
    };

export const executeToolRuntimeWithPreparationGuard = (
  invokeEffect: Effect.Effect<CanonicalToolObservation, ToolRuntimeError>,
): Effect.Effect<ToolInvokeOutcome> =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(invokeEffect);
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
    const typed = Cause.findError(exit.cause);
    if (Result.isSuccess(typed)) {
      if (
        (typed.success as unknown) instanceof
        VerificationCommandEnvironmentError
      ) {
        return {
          ok: "PreparationDefect",
          defect:
            typed.success as unknown as VerificationCommandEnvironmentError,
        };
      }
      return { ok: false, cause: typed.success };
    }
    const defect = Cause.findDefect(exit.cause);
    if (
      Result.isSuccess(defect) &&
      defect.success instanceof VerificationCommandEnvironmentError
    ) {
      return {
        ok: "PreparationDefect",
        defect: defect.success,
      };
    }
    return yield* Effect.failCause(exit.cause as Cause.Cause<never>);
  });

export const formatToolRuntimeOutcomeForProbe = <
  TIdentity extends Readonly<Record<string, unknown>>,
>(
  identity: TIdentity,
  invoked: ToolInvokeOutcome,
) => {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;
  if (invoked.ok === true) {
    return { ...identity, outcomeTag: invoked.value._tag };
  }
  if (invoked.ok === "PreparationDefect") {
    return {
      ...identity,
      errorTag: invoked.defect.name,
      stage: "SandboxPreparation",
      operation: "ToolRuntime.SandboxPreparation",
    };
  }
  const emptyRecord: Record<string, unknown> = {};
  const cause: Record<string, unknown> = isRecord(invoked.cause)
    ? invoked.cause
    : emptyRecord;
  const nestedCause = isRecord(cause.cause) ? cause.cause : undefined;
  const safeDetails = isRecord(cause.safeDetails)
    ? cause.safeDetails
    : undefined;
  const safeSourceTag = [
    safeDetails?.sourceTag,
    cause.sourceTag,
    nestedCause?.sourceTag,
  ].find(
    (value): value is string =>
      typeof value === "string" && /^[A-Za-z0-9_.:-]{1,96}$/u.test(value),
  );
  const nestedStage =
    typeof nestedCause?.stage === "string" ? nestedCause.stage : undefined;
  return {
    ...identity,
    ...(typeof cause._tag === "string" ? { errorTag: cause._tag } : {}),
    ...(typeof nestedCause?._tag === "string"
      ? { causeTag: nestedCause._tag }
      : {}),
    ...(typeof cause.stage === "string" ? { stage: cause.stage } : {}),
    ...(typeof cause.operation === "string"
      ? { operation: cause.operation }
      : {}),
    ...(typeof nestedCause?.repository === "string"
      ? { causeRepository: nestedCause.repository }
      : {}),
    ...(typeof nestedCause?.operation === "string"
      ? { causeOperation: nestedCause.operation }
      : {}),
    ...(nestedStage === undefined ? {} : { nestedStage }),
    ...(safeSourceTag === undefined
      ? {}
      : { safeDetailsSourceTag: safeSourceTag }),
  };
};
