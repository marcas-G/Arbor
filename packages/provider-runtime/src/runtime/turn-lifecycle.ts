import {
  type CanonicalProviderEvent,
  type CanonicalUsage,
  type ClockService,
  type ExecutionRepositoryService,
  type IdGeneratorService,
  type LeaseRecord,
  type ProviderAttemptObservation,
  type ProviderContinuationCheckpoint,
  type ProviderFailure,
  type ProviderRunInput,
  type ProviderRuntimeExecutionPolicy,
  type ProviderTurnStoreService,
  providerRetryCauseFromAttempt,
  type RuntimeClockService,
  type SecretStorePortService,
  type TransactionPortService,
  type UnsettledProviderTurn,
} from "@arbor/ports";
import { Effect, Option, Result } from "effect";
import {
  decideProviderRetry,
  noAttemptObservation,
  unknownAttemptObservation,
} from "../policy.js";
import type { ProviderRuntimeConfig } from "./config.js";
import { unknownFailure } from "./failures.js";

export const notifyProviderProgress = (
  input: ProviderRunInput,
  event: Parameters<NonNullable<ProviderRunInput["onProgress"]>>[0],
): void => {
  try {
    input.onProgress?.(event);
  } catch {
    // A transient UI observer must never change model or execution
    // semantics.
  }
};

export const mergeCanonicalUsage = (
  left: CanonicalUsage | undefined,
  right: CanonicalUsage | undefined,
): CanonicalUsage | undefined => {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const addOptional = (a: number | null, b: number | null) =>
    a === null && b === null ? null : (a ?? 0) + (b ?? 0);
  return {
    inputTokens: (left.inputTokens ?? 0) + (right.inputTokens ?? 0),
    outputTokens: (left.outputTokens ?? 0) + (right.outputTokens ?? 0),
    reasoningTokens: addOptional(left.reasoningTokens, right.reasoningTokens),
    cacheReadTokens: addOptional(left.cacheReadTokens, right.cacheReadTokens),
    cacheWriteTokens: addOptional(
      left.cacheWriteTokens,
      right.cacheWriteTokens,
    ),
  };
};

export const formatSettledTurnUsageJson = (
  accumulatedNonSuccessUsage: CanonicalUsage | undefined,
  activeUsage: CanonicalUsage | undefined,
  extraUsage?: CanonicalUsage,
): string => {
  const total = mergeCanonicalUsage(
    accumulatedNonSuccessUsage,
    extraUsage ?? activeUsage,
  );
  return total === undefined ? "{}" : JSON.stringify(total);
};

export const emitRuntimeProbe = (
  config: ProviderRuntimeConfig,
  event: Parameters<
    NonNullable<ProviderRuntimeConfig["qualificationProbe"]>
  >[0],
) =>
  config.qualificationProbe === undefined
    ? Effect.void
    : Effect.promise(
        () => config.qualificationProbe?.(event) ?? Promise.resolve(),
      );

export const prepareTurnFromRecovery = (params: {
  readonly input: ProviderRunInput;
  readonly recovery: NonNullable<ProviderRunInput["recovery"]>;
  readonly recoveryTurn: UnsettledProviderTurn | null;
  readonly tx: TransactionPortService;
  readonly store: ProviderTurnStoreService;
  readonly runtimeClock: RuntimeClockService;
}) =>
  Effect.gen(function* () {
    const { input, recovery, recoveryTurn, tx, store, runtimeClock } = params;
    const existing =
      recoveryTurn ??
      (yield* tx.transact(store.findUnsettledByTurn(input.providerTurnId)));
    if (
      existing === null ||
      existing.manifestJson !== input.manifestJson ||
      existing.portableRequestJson !== JSON.stringify(input.request) ||
      existing.turn.manifestId !== recovery.manifestId ||
      existing.turn.executionId !== input.executionId ||
      existing.turn.sessionId !== input.sessionId ||
      existing.turn.contextEpoch !== input.contextEpoch ||
      existing.turn.modelRef !== input.modelRef ||
      existing.turn.outputContractRef !== input.outputContractRef ||
      existing.turn.executionPolicy === undefined ||
      existing.turn.turnDeadlineAt === undefined
    ) {
      return yield* Effect.fail(
        unknownFailure("provider-turn-recovery-binding-invalid"),
      );
    }
    const last = existing.attempts.at(-1);
    const expectedNextAttempt = last === undefined ? 0 : last.attemptNo + 1;
    if (
      recovery.nextAttemptNo !== expectedNextAttempt ||
      (last !== undefined &&
        last.outcome !== "InProgress" &&
        last.outcome !== "RetryableFailure")
    ) {
      return yield* Effect.fail(
        unknownFailure("provider-turn-recovery-attempt-invalid"),
      );
    }
    const policy = existing.turn.executionPolicy;
    const turnDeadlineAt = existing.turn.turnDeadlineAt;
    const turnDeadlineAtMs = Date.parse(turnDeadlineAt);
    const recoveryObservation =
      last === undefined
        ? noAttemptObservation()
        : (last.observation ?? unknownAttemptObservation());
    const recoveryCause = providerRetryCauseFromAttempt(last);
    const recheckedDecision = decideProviderRetry({
      cause: recoveryCause,
      observation: recoveryObservation,
      continuationCheckpoint: last?.continuationCheckpoint ?? null,
      attemptNo: last?.attemptNo ?? -1,
      maxAttempts: policy.maxAttempts,
      cancelled: false,
      deadlineExpired: turnDeadlineAtMs <= runtimeClock.epochMillis(),
    });
    if (
      recheckedDecision.decision !== "Retry" ||
      recheckedDecision.decision !== recovery.retryDecision.decision ||
      recheckedDecision.safety !== recovery.retryDecision.safety ||
      recheckedDecision.strategy !== recovery.retryDecision.strategy ||
      recheckedDecision.reason !== recovery.retryDecision.reason ||
      (recovery.retryDecision.strategy === "Resume" &&
        JSON.stringify(last?.continuationCheckpoint) !==
          JSON.stringify(recovery.continuationCheckpoint))
    ) {
      return yield* Effect.fail(
        unknownFailure("provider-turn-recovery-decision-stale"),
      );
    }
    return {
      policy,
      turnDeadlineAt,
      turnDeadlineAtMs,
      manifestId: existing.turn.manifestId,
      firstAttemptNo: recovery.nextAttemptNo,
    };
  });

export const startNewTurnWithManifest = (params: {
  readonly input: ProviderRunInput;
  readonly policy: ProviderRuntimeExecutionPolicy;
  readonly turnDeadlineAt: string;
  readonly isSummaryCompaction: boolean;
  readonly summaryProbeIdentity: {
    readonly providerTurnId: string;
    readonly executionId: string;
  };
  readonly config: ProviderRuntimeConfig;
  readonly ids: IdGeneratorService;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly store: ProviderTurnStoreService;
}) =>
  Effect.gen(function* () {
    const {
      input,
      policy,
      turnDeadlineAt,
      isSummaryCompaction,
      summaryProbeIdentity,
      config,
      ids,
      clock,
      tx,
      store,
    } = params;
    const manifestId = `mft_${yield* ids.generate<string>("provider-manifest")}`;
    const startedAt = yield* clock.now();
    const turnRecord = {
      providerTurnId: input.providerTurnId,
      executionId: input.executionId,
      sessionId: input.sessionId,
      contextEpoch: input.contextEpoch,
      modelRef: input.modelRef,
      outputContractRef: input.outputContractRef,
      manifestId,
      executionPolicy: policy,
      turnDeadlineAt,
    };
    const receipt = yield* tx.transact(
      Effect.gen(function* () {
        const started = yield* store.startTurnWithManifest(
          turnRecord,
          input.manifestJson,
          JSON.stringify(input.request),
          startedAt,
        );
        if (isSummaryCompaction) {
          yield* emitRuntimeProbe(config, {
            boundary: "AH18BeforeSummaryTurnCommit",
            ...summaryProbeIdentity,
          });
        }
        return started;
      }),
    );
    if (
      receipt.providerTurnId !== input.providerTurnId ||
      receipt.manifestId !== manifestId
    ) {
      return yield* Effect.fail(unknownFailure("manifest-receipt-mismatch"));
    }
    if (isSummaryCompaction) {
      yield* emitRuntimeProbe(config, {
        boundary: "AH18AfterSummaryTurnCommit",
        ...summaryProbeIdentity,
      });
    }
    return manifestId;
  });

export const resolveTurnSecretMaterial = (params: {
  readonly input: ProviderRunInput;
  readonly secretRefOverride?: {
    readonly secretRef: import("@arbor/ports").SecretRef | undefined;
  };
  readonly turnDeadlineAtMs: number;
  readonly secretStore: SecretStorePortService;
  readonly clock: ClockService;
  readonly runtimeClock: RuntimeClockService;
  readonly tx: TransactionPortService;
  readonly store: ProviderTurnStoreService;
}) =>
  Effect.gen(function* () {
    const {
      input,
      secretRefOverride,
      turnDeadlineAtMs,
      secretStore,
      clock,
      runtimeClock,
      tx,
      store,
    } = params;
    const effectiveSecretRef =
      secretRefOverride !== undefined
        ? secretRefOverride.secretRef
        : input.secretRef;
    const authResult = yield* Effect.timeoutOption(
      Effect.result(
        Effect.gen(function* () {
          return effectiveSecretRef === undefined
            ? undefined
            : yield* secretStore.resolve(effectiveSecretRef);
        }),
      ),
      Math.max(1, turnDeadlineAtMs - runtimeClock.epochMillis()),
    );
    if (Option.isNone(authResult)) {
      return { _tag: "TurnDeadline" as const };
    }
    if (Result.isFailure(authResult.value)) {
      const secretError = authResult.value.failure;
      const settledAt = yield* clock.now();
      yield* Effect.ignore(
        tx.transact(store.failTurn(input.providerTurnId, settledAt)),
      );
      return {
        _tag: "AuthFailed" as const,
        failure: {
          _tag: "ProviderFailure",
          kind: "AuthenticationFailed",
          taxonomyVersion: "phase1-v2",
          safeDiagnostic: `secret-store-${secretError._tag}`,
        } satisfies ProviderFailure,
      };
    }
    return {
      _tag: "Ok" as const,
      secretMaterial: authResult.value.success,
    };
  });

export const persistCancelledTurnState = (params: {
  readonly input: ProviderRunInput;
  readonly executionRepoOption: Option.Option<ExecutionRepositoryService>;
  readonly initialLease: Option.Option<LeaseRecord>;
  readonly attemptToCancel: number | null;
  readonly shouldCancelTurn: boolean;
  readonly activeObservation: ProviderAttemptObservation;
  readonly activeCheckpoint: ProviderContinuationCheckpoint | null;
  readonly activeEvents: ReadonlyArray<CanonicalProviderEvent>;
  readonly maxAttempts: number;
  readonly settledTurnUsageJson: string;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly store: ProviderTurnStoreService;
  readonly onAttemptCancelled: () => void;
  readonly onTurnCancelled: () => void;
}) =>
  Effect.gen(function* () {
    const {
      input,
      executionRepoOption,
      initialLease,
      attemptToCancel,
      shouldCancelTurn,
      activeObservation,
      activeCheckpoint,
      activeEvents,
      maxAttempts,
      settledTurnUsageJson,
      clock,
      tx,
      store,
      onAttemptCancelled,
      onTurnCancelled,
    } = params;
    const settledAt = yield* clock.now();
    if (attemptToCancel !== null || shouldCancelTurn) {
      yield* Effect.ignore(
        tx.transact(
          Effect.gen(function* () {
            if (Option.isSome(executionRepoOption)) {
              const exec = yield* executionRepoOption.value.findById(
                input.executionId,
              );
              if (Option.isSome(exec) && exec.value.state.status === "Settled")
                return;
              if (Option.isSome(initialLease)) {
                const cur = yield* executionRepoOption.value.currentLease(
                  input.executionId,
                );
                const init = initialLease.value;
                if (
                  Option.isNone(cur) ||
                  cur.value.workerId !== init.workerId ||
                  cur.value.workerIncarnationId !== init.workerIncarnationId ||
                  cur.value.generation !== init.generation
                )
                  return;
              }
            }
            const existing = yield* store.findSettledResult(
              input.providerTurnId,
            );
            if (
              existing._tag === "SettledSuccess" ||
              existing._tag === "SettledFailure"
            )
              return;
            if (attemptToCancel !== null) {
              const decision = decideProviderRetry({
                cause: { _tag: "Cancelled" },
                observation: activeObservation,
                continuationCheckpoint: activeCheckpoint,
                attemptNo: attemptToCancel,
                maxAttempts,
                cancelled: true,
                deadlineExpired: false,
              });
              yield* store.settleAttempt(
                input.providerTurnId,
                attemptToCancel,
                {
                  outcome: "Cancelled",
                  providerErrorKind: "Cancelled",
                  taxonomyVersion: "phase1-v2",
                  observation: activeObservation,
                  ...(activeCheckpoint === null
                    ? {}
                    : { continuationCheckpoint: activeCheckpoint }),
                  canonicalEventPrefixJson: JSON.stringify(activeEvents),
                  deliveredPosition: 0,
                  retryDecision: decision,
                },
                settledAt,
              );
              onAttemptCancelled();
            }
            if (shouldCancelTurn) {
              yield* store.settleTurn(
                input.providerTurnId,
                "Cancelled",
                settledTurnUsageJson,
                settledAt,
              );
              onTurnCancelled();
            }
          }),
        ),
      );
    }
  });
