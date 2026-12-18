import {
  type CanonicalProviderEvent,
  type CanonicalUsage,
  Clock,
  computeRetryBackoffMs,
  ExecutionRepository,
  IdGenerator,
  type LeaseRecord,
  ProviderAdmission,
  type ProviderAdmissionError,
  type ProviderCancellationSignal,
  type ProviderContinuationCheckpoint,
  type ProviderExecutionContext,
  type ProviderFailure,
  ProviderPort,
  type ProviderRunInput,
  type ProviderRunResult,
  ProviderRuntime,
  type ProviderRuntimeService,
  ProviderTurnStore,
  RuntimeClock,
  SecretStorePort,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer, Option, Result } from "effect";
import {
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  decideProviderRetry,
  mergeAttemptObservation,
  resolveProviderExecutionPolicy,
  unknownAttemptObservation,
} from "./policy.js";
import {
  classifyAttemptAdmissionOutcome,
  estimateApproxInputTokens,
  withAdmissionPermitIfPresent,
} from "./runtime/admission-gate.js";
import {
  awaitAbort,
  consumeAttempt,
  initialAttemptObservation,
} from "./runtime/attempt-stream.js";
import type { ProviderRuntimeConfig } from "./runtime/config.js";
import {
  parseManifestIdentity,
  semanticOutputVisible,
} from "./runtime/continuation-evidence.js";
import {
  buildFailedAttemptSettlement,
  timeoutFailure,
  unknownFailure,
} from "./runtime/failures.js";
import { discoverProviderRecovery } from "./runtime/recovery.js";
import {
  emitRuntimeProbe,
  formatSettledTurnUsageJson,
  mergeCanonicalUsage,
  notifyProviderProgress,
  persistCancelledTurnState,
  prepareTurnFromRecovery,
  resolveTurnSecretMaterial,
  startNewTurnWithManifest,
} from "./runtime/turn-lifecycle.js";

export type { ProviderRuntimeConfig } from "./runtime/config.js";
export { decodeContinuationPrefix } from "./runtime/continuation-evidence.js";

export const ProviderRuntimeLive = (
  configInput:
    | ProviderRuntimeConfig
    | ((input: ProviderRunInput) => ProviderRuntimeConfig) = {},
): Layer.Layer<
  ProviderRuntime,
  never,
  | ProviderPort
  | ProviderTurnStore
  | TransactionPort
  | Clock
  | SecretStorePort
  | IdGenerator
  | RuntimeClock
> =>
  Layer.effect(
    ProviderRuntime,
    Effect.gen(function* () {
      const provider = yield* ProviderPort;
      const store = yield* ProviderTurnStore;
      const tx = yield* TransactionPort;
      const clock = yield* Clock;
      const ids = yield* IdGenerator;
      const runtimeClock = yield* RuntimeClock;
      const secretStore = yield* SecretStorePort;
      const layerExecutionRepo =
        yield* Effect.serviceOption(ExecutionRepository);
      const layerAdmission = yield* Effect.serviceOption(ProviderAdmission);

      const runTurn: ProviderRuntimeService["runTurn"] = (
        input: ProviderRunInput,
      ) =>
        Effect.gen(function* () {
          const config =
            typeof configInput === "function"
              ? configInput(input)
              : configInput;
          const activeProvider = config.providerPort ?? provider;
          const activeSecretStore = config.secretStore ?? secretStore;
          const effectiveSecretRef =
            config.overrideSecretRef === true
              ? config.secretRef
              : input.secretRef;
          const effectiveExecutionPolicyOverrides =
            config.overrideExecutionPolicyOverrides === true
              ? config.executionPolicyOverrides
              : (input.executionPolicyOverrides ??
                config.executionPolicyOverrides);
          const callExecutionRepo =
            yield* Effect.serviceOption(ExecutionRepository);
          const executionRepoOption = Option.isSome(callExecutionRepo)
            ? callExecutionRepo
            : layerExecutionRepo;
          const callAdmission = yield* Effect.serviceOption(ProviderAdmission);
          const admissionOption = Option.isSome(callAdmission)
            ? callAdmission
            : layerAdmission;
          const approxInputTokens = estimateApproxInputTokens(input);
          let policy = resolveProviderExecutionPolicy({
            systemDefault:
              config.systemDefault ?? DEFAULT_PROVIDER_EXECUTION_POLICY,
            ...(config.providerDefault === undefined
              ? {}
              : { providerDefault: config.providerDefault }),
            ...(effectiveExecutionPolicyOverrides === undefined
              ? {}
              : {
                  modelDeploymentOverride: effectiveExecutionPolicyOverrides,
                }),
          });
          let turnDeadlineAtMs =
            runtimeClock.epochMillis() + policy.turnTimeoutMs;
          let turnDeadlineAt = new Date(turnDeadlineAtMs).toISOString();
          let firstAttemptNo = 0;
          let resumeCheckpoint: ProviderContinuationCheckpoint | null =
            input.recovery?.continuationCheckpoint ?? null;
          const controller = new (
            globalThis as unknown as {
              readonly AbortController: new () => {
                readonly signal: ProviderCancellationSignal;
                abort(): void;
              };
            }
          ).AbortController();
          const externalSignal = input.cancellationSignal;
          const relayAbort = () => controller.abort();
          if (externalSignal?.aborted) controller.abort();
          else
            externalSignal?.addEventListener("abort", relayAbort, {
              once: true,
            });
          let turnStarted = false;
          let turnSettled = false;
          const isSummaryCompaction =
            input.request.requestVersion === 2 &&
            input.request.operationKind === "CompactionSummary";
          const summaryProbeIdentity = {
            providerTurnId: String(input.providerTurnId),
            executionId: String(input.executionId),
          };
          const emitProbe = (
            event: Parameters<
              NonNullable<ProviderRuntimeConfig["qualificationProbe"]>
            >[0],
          ) => emitRuntimeProbe(config, event);
          let activeAttemptNo: number | null = null;
          let activeObservation = unknownAttemptObservation();
          let activeEvents: ReadonlyArray<CanonicalProviderEvent> = [];
          let activeCheckpoint: ProviderContinuationCheckpoint | null = null;
          let activeUsage: CanonicalUsage | undefined;
          let accumulatedNonSuccessUsage: CanonicalUsage | undefined;
          const settledTurnUsageJson = (extraUsage?: CanonicalUsage): string =>
            formatSettledTurnUsageJson(
              accumulatedNonSuccessUsage,
              activeUsage,
              extraUsage,
            );
          let lastKnownFailure: ProviderFailure | null = null;
          let initialLease: Option.Option<LeaseRecord> = Option.none();
          const removeExternalAbort = () =>
            externalSignal?.removeEventListener("abort", relayAbort);
          const settleTurnDeadline = () =>
            Effect.gen(function* () {
              const settledAt = yield* clock.now();
              yield* tx.transact(
                store.settleTurn(
                  input.providerTurnId,
                  "TurnDeadline",
                  settledTurnUsageJson(),
                  settledAt,
                ),
              );
              turnSettled = true;
              removeExternalAbort();
              return yield* Effect.fail(timeoutFailure("TurnDeadline"));
            });

          const persistCancelled = () =>
            Effect.gen(function* () {
              controller.abort();
              yield* persistCancelledTurnState({
                input,
                executionRepoOption,
                initialLease,
                attemptToCancel: activeAttemptNo,
                shouldCancelTurn: turnStarted && !turnSettled,
                activeObservation,
                activeCheckpoint,
                activeEvents,
                maxAttempts: policy.maxAttempts,
                settledTurnUsageJson: settledTurnUsageJson(),
                clock,
                tx,
                store,
                onAttemptCancelled: () => {
                  activeAttemptNo = null;
                },
                onTurnCancelled: () => {
                  turnSettled = true;
                },
              });
              removeExternalAbort();
            });

          const operation = Effect.gen(function* () {
            const manifestIdentity = yield* parseManifestIdentity(input);
            const discovered = yield* discoverProviderRecovery(
              input,
              externalSignal,
              config,
              tx,
              store,
              clock,
              runtimeClock,
              (successEvidence) => {
                activeAttemptNo = successEvidence.attemptNo;
                activeObservation = successEvidence.observation;
                activeEvents = successEvidence.events;
                turnStarted = true;
              },
              () => {
                activeAttemptNo = null;
                turnSettled = true;
                removeExternalAbort();
              },
            );
            if (discovered._tag === "Recovered") return discovered.result;
            const { recovery, recoveryTurn } = discovered;
            if (recovery !== undefined) {
              resumeCheckpoint = recovery.continuationCheckpoint ?? null;
              const preparedRecovery = yield* prepareTurnFromRecovery({
                input,
                recovery,
                recoveryTurn,
                tx,
                store,
                runtimeClock,
              });
              policy = preparedRecovery.policy;
              turnDeadlineAt = preparedRecovery.turnDeadlineAt;
              turnDeadlineAtMs = preparedRecovery.turnDeadlineAtMs;
              firstAttemptNo = preparedRecovery.firstAttemptNo;
              turnStarted = true;
            } else {
              yield* startNewTurnWithManifest({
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
              });
              turnStarted = true;
            }
            if (Option.isSome(executionRepoOption)) {
              initialLease = yield* tx
                .transact(
                  executionRepoOption.value.currentLease(input.executionId),
                )
                .pipe(Effect.orElseSucceed(() => Option.none<LeaseRecord>()));
            }
            void manifestIdentity;

            const auth = yield* resolveTurnSecretMaterial({
              input,
              secretRefOverride: { secretRef: effectiveSecretRef },
              turnDeadlineAtMs,
              secretStore: activeSecretStore,
              clock,
              runtimeClock,
              tx,
              store,
            });
            if (auth._tag === "TurnDeadline") {
              return yield* settleTurnDeadline();
            }
            if (auth._tag === "AuthFailed") {
              turnSettled = true;
              removeExternalAbort();
              return yield* Effect.fail<ProviderFailure>(auth.failure);
            }
            const secretMaterial = auth.secretMaterial;
            const retryDecisions =
              recovery === undefined ? [] : [recovery.retryDecision];

            for (
              let attemptNo = firstAttemptNo;
              attemptNo < policy.maxAttempts;
              attemptNo += 1
            ) {
              if (controller.signal.aborted) return yield* Effect.interrupt;
              if (runtimeClock.epochMillis() >= turnDeadlineAtMs) {
                return yield* settleTurnDeadline();
              }
              const attemptExecution = yield* Effect.result(
                withAdmissionPermitIfPresent(
                  admissionOption,
                  config,
                  input,
                  controller.signal,
                  ({ permit, setOutcome }) =>
                    Effect.gen(function* () {
                      if (permit !== null && permit.waitedMs > 0) {
                        turnDeadlineAtMs += permit.waitedMs;
                        turnDeadlineAt = new Date(
                          turnDeadlineAtMs,
                        ).toISOString();
                      }
                      const attemptStartedAt = yield* clock.now();
                      const resumeFrom = resumeCheckpoint;
                      resumeCheckpoint = null;
                      activeAttemptNo = attemptNo;
                      activeObservation = initialAttemptObservation();
                      activeEvents = [];
                      activeCheckpoint = null;
                      activeUsage = undefined;
                      // Durable InProgress is committed before ProviderPort is invoked.
                      yield* tx.transact(
                        store.startAttempt(
                          input.providerTurnId,
                          attemptNo,
                          activeObservation,
                          attemptStartedAt,
                        ),
                      );
                      notifyProviderProgress(input, {
                        _tag: "AttemptStarted",
                        providerTurnId: input.providerTurnId,
                        attemptNo,
                      });
                      const attemptController = new (
                        globalThis as unknown as {
                          readonly AbortController: new () => {
                            readonly signal: ProviderCancellationSignal;
                            abort(): void;
                          };
                        }
                      ).AbortController();
                      const relayTurnAbort = () => attemptController.abort();
                      if (controller.signal.aborted) attemptController.abort();
                      else
                        controller.signal.addEventListener(
                          "abort",
                          relayTurnAbort,
                          {
                            once: true,
                          },
                        );
                      const context: ProviderExecutionContext = {
                        providerTurnId: input.providerTurnId,
                        attemptNo,
                        ...(effectiveSecretRef === undefined
                          ? {}
                          : { secretRef: effectiveSecretRef }),
                        ...(secretMaterial === undefined
                          ? {}
                          : { secretMaterial }),
                        cancellationSignal: attemptController.signal,
                        turnDeadlineAt,
                        ...(resumeFrom === null
                          ? {}
                          : { continuationCheckpoint: resumeFrom }),
                      };
                      const result = yield* Effect.result(
                        consumeAttempt(
                          activeProvider,
                          input,
                          context,
                          externalSignal,
                          policy,
                          turnDeadlineAtMs,
                          config,
                          { store, tx, clock, runtimeClock },
                          () => attemptController.abort(),
                          (state) => {
                            activeObservation = state.observation;
                            activeEvents = state.events;
                            activeCheckpoint = state.checkpoint;
                            if (state.usage !== undefined) {
                              activeUsage = state.usage;
                            }
                          },
                          () => permit?.noteHealthyActivity(),
                        ).pipe(
                          Effect.ensuring(
                            Effect.sync(() => {
                              controller.signal.removeEventListener(
                                "abort",
                                relayTurnAbort,
                              );
                            }),
                          ),
                        ),
                      );
                      setOutcome(
                        classifyAttemptAdmissionOutcome(
                          result,
                          approxInputTokens,
                        ),
                      );
                      return { result, attemptController };
                    }),
                ),
              );
              if (Result.isFailure(attemptExecution)) {
                const failure = attemptExecution.failure;
                const isAdmissionError = (
                  value: typeof failure,
                ): value is ProviderAdmissionError =>
                  value._tag === "ProviderAdmissionCancelled" ||
                  value._tag === "ProviderAdmissionQueueTimeout";
                if (isAdmissionError(failure)) {
                  if (failure._tag === "ProviderAdmissionCancelled") {
                    return yield* Effect.interrupt;
                  }
                  return yield* settleTurnDeadline();
                }
                return yield* Effect.fail(failure);
              }
              const { result: consumedResult, attemptController } =
                attemptExecution.success;
              const settledAt = yield* clock.now();
              if (Result.isFailure(consumedResult)) {
                const failure = consumedResult.failure;
                yield* Effect.ignore(
                  tx.transact(
                    Effect.gen(function* () {
                      yield* store.settleAttempt(
                        input.providerTurnId,
                        attemptNo,
                        buildFailedAttemptSettlement({
                          outcome: "TerminalFailure",
                          failure,
                          observation: activeObservation,
                          continuationCheckpoint: activeCheckpoint,
                          events: activeEvents,
                          retryDecision: {
                            safety: "UnsafeReplay",
                            decision: "Stop",
                            strategy: null,
                            reason:
                              "attempt persistence or stream processing failed; fail closed",
                          },
                        }),
                        settledAt,
                      );
                      yield* store.failTurn(input.providerTurnId, settledAt);
                    }),
                  ),
                );
                activeAttemptNo = null;
                turnSettled = true;
                removeExternalAbort();
                return yield* Effect.fail<ProviderFailure>(
                  failure._tag === "ProviderFailure"
                    ? failure
                    : unknownFailure("provider-attempt-settlement-failed"),
                );
              }
              const attempt = consumedResult.success;
              if (attempt._tag === "Success") {
                const visible = semanticOutputVisible(attempt.events);
                const finalObservation = mergeAttemptObservation(
                  activeObservation,
                  { consumerVisibleOutput: visible },
                );
                activeObservation = finalObservation;
                activeEvents = [...attempt.events];
                const finishedAt = yield* clock.now();
                yield* emitProbe({
                  boundary: "AH12BeforeSuccessCommit",
                  providerTurnId: input.providerTurnId,
                  attemptNo,
                });
                yield* tx.transact(
                  store.settleSuccessAtomically(
                    input.providerTurnId,
                    attemptNo,
                    {
                      outcome: "Success",
                      taxonomyVersion: "phase1-v2",
                      observation: finalObservation,
                      ...(activeCheckpoint === null
                        ? {}
                        : { continuationCheckpoint: activeCheckpoint }),
                      canonicalEventPrefixJson:
                        attempt.canonicalEventPrefixJson,
                      deliveredPosition: attempt.events.length,
                    },
                    attempt.finishReason,
                    attempt.usageJson,
                    finishedAt,
                    "provider-success-v1",
                  ),
                );
                yield* emitProbe({
                  boundary: "AH12AfterSuccessCommit",
                  providerTurnId: input.providerTurnId,
                  attemptNo,
                });
                activeAttemptNo = null;
                turnSettled = true;
                removeExternalAbort();
                return {
                  events: attempt.events,
                  attemptNo,
                  retryDecisions,
                } satisfies ProviderRunResult;
              }

              if (attempt._tag === "Timeout") {
                attemptController.abort();
                if (attempt.usage !== undefined) {
                  activeUsage = attempt.usage;
                }
                accumulatedNonSuccessUsage = mergeCanonicalUsage(
                  accumulatedNonSuccessUsage,
                  activeUsage,
                );
                activeUsage = undefined;
                const deadlineExpired =
                  attempt.phase === "TurnDeadline" ||
                  runtimeClock.epochMillis() >= turnDeadlineAtMs;
                const decision = decideProviderRetry({
                  cause: { _tag: "Timeout", phase: attempt.phase },
                  observation: activeObservation,
                  continuationCheckpoint: activeCheckpoint,
                  attemptNo,
                  maxAttempts: policy.maxAttempts,
                  cancelled: false,
                  deadlineExpired,
                });
                retryDecisions.push(decision);
                yield* tx.transact(
                  store.settleAttempt(
                    input.providerTurnId,
                    attemptNo,
                    {
                      outcome: "TimedOut",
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
                  ),
                );
                activeAttemptNo = null;
                const willRetryTimeout =
                  decision.decision === "Retry" &&
                  attemptNo + 1 < policy.maxAttempts;
                notifyProviderProgress(input, {
                  _tag: "AttemptFailed",
                  providerTurnId: input.providerTurnId,
                  attemptNo,
                  failureKind: "TransportFailed",
                  retrying: willRetryTimeout,
                });
                if (willRetryTimeout) {
                  resumeCheckpoint =
                    decision.strategy === "Resume" ? activeCheckpoint : null;
                  const retryDelayMs = computeRetryBackoffMs(policy, attemptNo);
                  const backoffMs = Math.min(
                    retryDelayMs,
                    Math.max(0, turnDeadlineAtMs - runtimeClock.epochMillis()),
                  );
                  if (backoffMs > 0) {
                    const waitResult = yield* Effect.timeoutOption(
                      Effect.sleep(backoffMs),
                      Math.max(
                        1,
                        turnDeadlineAtMs - runtimeClock.epochMillis(),
                      ),
                    );
                    if (Option.isNone(waitResult)) {
                      return yield* settleTurnDeadline();
                    }
                  }
                  continue;
                }
                controller.abort();
                yield* tx.transact(
                  store.settleTurn(
                    input.providerTurnId,
                    attempt.phase,
                    settledTurnUsageJson(),
                    settledAt,
                  ),
                );
                turnSettled = true;
                removeExternalAbort();
                return yield* Effect.fail(timeoutFailure(attempt.phase));
              }

              lastKnownFailure = attempt.failure;
              if (attempt.usage !== undefined) {
                activeUsage = attempt.usage;
              }
              accumulatedNonSuccessUsage = mergeCanonicalUsage(
                accumulatedNonSuccessUsage,
                activeUsage,
              );
              activeUsage = undefined;
              const cancelled = attempt.failure.kind === "Cancelled";
              const decision = decideProviderRetry({
                cause: {
                  _tag: "ProviderFailure",
                  kind: attempt.failure.kind,
                },
                observation: activeObservation,
                continuationCheckpoint: activeCheckpoint,
                attemptNo,
                maxAttempts: policy.maxAttempts,
                cancelled,
                deadlineExpired: runtimeClock.epochMillis() >= turnDeadlineAtMs,
              });
              retryDecisions.push(decision);
              const outcome = cancelled
                ? "Cancelled"
                : decision.decision === "Retry"
                  ? "RetryableFailure"
                  : "TerminalFailure";
              const terminalAttemptSettlement = buildFailedAttemptSettlement({
                outcome,
                failure: attempt.failure,
                observation: activeObservation,
                continuationCheckpoint: activeCheckpoint,
                events: activeEvents,
                retryDecision: decision,
              });
              if (outcome === "TerminalFailure") {
                yield* emitProbe({
                  boundary: "RAI-DG02BeforeFinalAttemptSettlementCommit",
                  providerTurnId: input.providerTurnId,
                  attemptNo,
                  failureKind: attempt.failure.kind,
                });
              }
              yield* tx.transact(
                store.settleAttempt(
                  input.providerTurnId,
                  attemptNo,
                  terminalAttemptSettlement,
                  settledAt,
                ),
              );
              if (outcome === "TerminalFailure") {
                yield* emitProbe({
                  boundary: "RAI-DG02AfterFinalAttemptSettlementCommit",
                  providerTurnId: input.providerTurnId,
                  attemptNo,
                  failureKind: attempt.failure.kind,
                });
              }
              if (outcome === "RetryableFailure" && isSummaryCompaction) {
                yield* emitProbe({
                  boundary: "AH18AfterSummaryRetryableFailureCommit",
                  ...summaryProbeIdentity,
                  attemptNo,
                  failureKind: attempt.failure.kind,
                });
              }
              activeAttemptNo = null;
              notifyProviderProgress(input, {
                _tag: "AttemptFailed",
                providerTurnId: input.providerTurnId,
                attemptNo,
                failureKind: attempt.failure.kind,
                retrying:
                  decision.decision === "Retry" &&
                  attemptNo + 1 < policy.maxAttempts,
              });
              if (cancelled) {
                yield* tx.transact(
                  store.settleTurn(
                    input.providerTurnId,
                    "Cancelled",
                    settledTurnUsageJson(),
                    settledAt,
                  ),
                );
                turnSettled = true;
                removeExternalAbort();
                return yield* Effect.interrupt;
              }
              if (decision.decision === "Stop") {
                // ProviderAttempt is terminal, but the Driver/recovery owner
                // still decides the ProviderTurn-level failure disposition.
                removeExternalAbort();
                return yield* Effect.fail(attempt.failure);
              }

              resumeCheckpoint =
                decision.strategy === "Resume" ? activeCheckpoint : null;

              if (attemptNo + 1 >= policy.maxAttempts) {
                return yield* Effect.fail(attempt.failure);
              }
              const retryDelayMs = computeRetryBackoffMs(
                policy,
                attemptNo,
                attempt.failure.retryAfterMs,
              );
              const backoffMs = Math.min(
                retryDelayMs,
                Math.max(0, turnDeadlineAtMs - runtimeClock.epochMillis()),
              );
              if (backoffMs > 0) {
                const waitResult = yield* Effect.timeoutOption(
                  Effect.sleep(backoffMs),
                  Math.max(1, turnDeadlineAtMs - runtimeClock.epochMillis()),
                );
                if (Option.isNone(waitResult)) {
                  return yield* settleTurnDeadline();
                }
              }
            }

            const failure =
              lastKnownFailure ??
              unknownFailure("provider-attempt-budget-exhausted");
            return yield* Effect.fail(failure);
          });

          const guarded = Effect.onInterrupt(
            Effect.raceFirst(
              operation,
              externalSignal === undefined
                ? Effect.never
                : awaitAbort(externalSignal).pipe(
                    Effect.flatMap(() => Effect.interrupt),
                  ),
            ),
            () => persistCancelled(),
          );
          return yield* guarded.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                controller.abort();
                removeExternalAbort();
              }),
            ),
          );
        });

      return ProviderRuntime.of({ runTurn });
    }),
  );
