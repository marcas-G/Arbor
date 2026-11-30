import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type {
  BlobStorePortService,
  CanonicalToolObservation,
  ToolRuntimeError,
} from "@arbor/ports";
import { Cause, Effect, Exit, Result } from "effect";
import { VerificationCommandEnvironmentError } from "./verification-command-environment.js";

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
    if (Result.isSuccess(typed)) return { ok: false, cause: typed.success };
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
