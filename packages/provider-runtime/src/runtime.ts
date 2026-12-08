import {
  type CanonicalProviderEvent,
  type CanonicalUsage,
  Clock,
  computeRetryBackoffMs,
  ExecutionRepository,
  IdGenerator,
  type LeaseRecord,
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
  providerRetryCauseFromAttempt,
  RuntimeClock,
  SecretStorePort,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer, Option, Result } from "effect";
import {
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  decideProviderRetry,
  mergeAttemptObservation,
  noAttemptObservation,
  resolveProviderExecutionPolicy,
  unknownAttemptObservation,
} from "./policy.js";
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

export type { ProviderRuntimeConfig } from "./runtime/config.js";
export { decodeContinuationPrefix } from "./runtime/continuation-evidence.js";

export const ProviderRuntimeLive = (
  configInput: ProviderRuntimeConfig | (() => ProviderRuntimeConfig) = {},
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
      const notifyProgress = (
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

      const runTurn: ProviderRuntimeService["runTurn"] = (
        input: ProviderRunInput,
      ) =>
        Effect.gen(function* () {
          const config =
            typeof configInput === "function" ? configInput() : configInput;
          const callExecutionRepo =
            yield* Effect.serviceOption(ExecutionRepository);
          const executionRepoOption = Option.isSome(callExecutionRepo)
            ? callExecutionRepo
            : layerExecutionRepo;
          let policy = resolveProviderExecutionPolicy({
            systemDefault:
              config.systemDefault ?? DEFAULT_PROVIDER_EXECUTION_POLICY,
            ...(config.providerDefault === undefined
              ? {}
              : { providerDefault: config.providerDefault }),
            ...(input.executionPolicyOverrides === undefined
              ? {}
              : {
                  modelDeploymentOverride: input.executionPolicyOverrides,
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
          ) =>
            config.qualificationProbe === undefined
              ? Effect.void
              : Effect.promise(
                  () => config.qualificationProbe?.(event) ?? Promise.resolve(),
                );
          let activeAttemptNo: number | null = null;
          let activeObservation = unknownAttemptObservation();
          let activeEvents: ReadonlyArray<CanonicalProviderEvent> = [];
          let activeCheckpoint: ProviderContinuationCheckpoint | null = null;
          let activeUsage: CanonicalUsage | undefined;
          let accumulatedNonSuccessUsage: CanonicalUsage | undefined;
          const mergeCanonicalUsage = (
            left: CanonicalUsage | undefined,
            right: CanonicalUsage | undefined,
          ): CanonicalUsage | undefined => {
            if (left === undefined) return right;
            if (right === undefined) return left;
            const addOptional = (a: number | null, b: number | null) =>
              a === null && b === null ? null : (a ?? 0) + (b ?? 0);
            return {
              inputTokens: (left.inputTokens ?? 0) + (right.inputTokens ?? 0),
              outputTokens:
                (left.outputTokens ?? 0) + (right.outputTokens ?? 0),
              reasoningTokens: addOptional(
                left.reasoningTokens,
                right.reasoningTokens,
              ),
              cacheReadTokens: addOptional(
                left.cacheReadTokens,
                right.cacheReadTokens,
              ),
              cacheWriteTokens: addOptional(
                left.cacheWriteTokens,
                right.cacheWriteTokens,
              ),
            };
          };
          const settledTurnUsageJson = (
            extraUsage?: CanonicalUsage,
          ): string => {
            const total = mergeCanonicalUsage(
              accumulatedNonSuccessUsage,
              extraUsage ?? activeUsage,
            );
            return total === undefined ? "{}" : JSON.stringify(total);
          };
          let lastKnownFailure: ProviderFailure | null = null;
          let initialLease: Option.Option<LeaseRecord> = Option.none();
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
          const removeExternalAbort = () =>
            externalSignal?.removeEventListener("abort", relayAbort);

          const persistCancelled = () =>
            Effect.gen(function* () {
              controller.abort();
              const settledAt = yield* clock.now();
              const attemptToCancel = activeAttemptNo;
              const shouldCancelTurn = turnStarted && !turnSettled;
              if (attemptToCancel !== null || shouldCancelTurn) {
                yield* Effect.ignore(
                  tx.transact(
                    Effect.gen(function* () {
                      if (Option.isSome(executionRepoOption)) {
                        const exec = yield* executionRepoOption.value.findById(
                          input.executionId,
                        );
                        if (
                          Option.isSome(exec) &&
                          exec.value.state.status === "Settled"
                        )
                          return;
                        if (Option.isSome(initialLease)) {
                          const cur =
                            yield* executionRepoOption.value.currentLease(
                              input.executionId,
                            );
                          const init = initialLease.value;
                          if (
                            Option.isNone(cur) ||
                            cur.value.workerId !== init.workerId ||
                            cur.value.workerIncarnationId !==
                              init.workerIncarnationId ||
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
                          maxAttempts: policy.maxAttempts,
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
                            canonicalEventPrefixJson:
                              JSON.stringify(activeEvents),
                            deliveredPosition: 0,
                            retryDecision: decision,
                          },
                          settledAt,
                        );
                        activeAttemptNo = null;
                      }
                      if (shouldCancelTurn) {
                        yield* store.settleTurn(
                          input.providerTurnId,
                          "Cancelled",
                          settledTurnUsageJson(),
                          settledAt,
                        );
                        turnSettled = true;
                      }
                    }),
                  ),
                );
              }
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
            }
            let manifestId: string;
            if (recovery !== undefined) {
              const existing =
                recoveryTurn ??
                (yield* tx.transact(
                  store.findUnsettledByTurn(input.providerTurnId),
                ));
              if (
                existing === null ||
                existing.manifestJson !== input.manifestJson ||
                existing.portableRequestJson !==
                  JSON.stringify(input.request) ||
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
              const expectedNextAttempt =
                last === undefined ? 0 : last.attemptNo + 1;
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
              policy = existing.turn.executionPolicy;
              turnDeadlineAt = existing.turn.turnDeadlineAt;
              turnDeadlineAtMs = Date.parse(turnDeadlineAt);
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
                recheckedDecision.decision !==
                  recovery.retryDecision.decision ||
                recheckedDecision.safety !== recovery.retryDecision.safety ||
                recheckedDecision.strategy !==
                  recovery.retryDecision.strategy ||
                recheckedDecision.reason !== recovery.retryDecision.reason ||
                (recovery.retryDecision.strategy === "Resume" &&
                  JSON.stringify(last?.continuationCheckpoint) !==
                    JSON.stringify(recovery.continuationCheckpoint))
              ) {
                return yield* Effect.fail(
                  unknownFailure("provider-turn-recovery-decision-stale"),
                );
              }
              manifestId = existing.turn.manifestId;
              firstAttemptNo = recovery.nextAttemptNo;
              turnStarted = true;
            } else {
              manifestId = `mft_${yield* ids.generate<string>("provider-manifest")}`;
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
                    yield* emitProbe({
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
                return yield* Effect.fail(
                  unknownFailure("manifest-receipt-mismatch"),
                );
              }
              if (isSummaryCompaction) {
                yield* emitProbe({
                  boundary: "AH18AfterSummaryTurnCommit",
                  ...summaryProbeIdentity,
                });
              }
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

            const authResult = yield* Effect.timeoutOption(
              Effect.result(
                Effect.gen(function* () {
                  return input.secretRef === undefined
                    ? undefined
                    : yield* secretStore.resolve(input.secretRef);
                }),
              ),
              Math.max(1, turnDeadlineAtMs - runtimeClock.epochMillis()),
            );
            if (Option.isNone(authResult)) {
              return yield* settleTurnDeadline();
            }
            if (Result.isFailure(authResult.value)) {
              const secretError = authResult.value.failure;
              const settledAt = yield* clock.now();
              yield* Effect.ignore(
                tx.transact(store.failTurn(input.providerTurnId, settledAt)),
              );
              turnSettled = true;
              removeExternalAbort();
              return yield* Effect.fail<ProviderFailure>({
                _tag: "ProviderFailure",
                kind: "AuthenticationFailed",
                taxonomyVersion: "phase1-v2",
                safeDiagnostic: `secret-store-${secretError._tag}`,
              });
            }
            const secretMaterial = authResult.value.success;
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
              notifyProgress(input, {
                _tag: "AttemptStarted",
                providerTurnId: input.providerTurnId,
                attemptNo,
              });
              const context: ProviderExecutionContext = {
                providerTurnId: input.providerTurnId,
                attemptNo,
                ...(input.secretRef === undefined
                  ? {}
                  : { secretRef: input.secretRef }),
                ...(secretMaterial === undefined ? {} : { secretMaterial }),
                cancellationSignal: controller.signal,
                turnDeadlineAt,
                ...(resumeFrom === null
                  ? {}
                  : { continuationCheckpoint: resumeFrom }),
              };
              const consumed = yield* Effect.result(
                consumeAttempt(
                  provider,
                  input,
                  context,
                  externalSignal,
                  policy,
                  turnDeadlineAtMs,
                  config,
                  { store, tx, clock, runtimeClock },
                  () => controller.abort(),
                  (state) => {
                    activeObservation = state.observation;
                    activeEvents = state.events;
                    activeCheckpoint = state.checkpoint;
                    if (state.usage !== undefined) {
                      activeUsage = state.usage;
                    }
                  },
                ),
              );
              const settledAt = yield* clock.now();
              if (Result.isFailure(consumed)) {
                const failure = consumed.failure;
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
              const attempt = consumed.success;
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
                controller.abort();
                const decision = decideProviderRetry({
                  cause: { _tag: "Timeout", phase: attempt.phase },
                  observation: activeObservation,
                  continuationCheckpoint: activeCheckpoint,
                  attemptNo,
                  maxAttempts: policy.maxAttempts,
                  cancelled: false,
                  deadlineExpired: attempt.phase === "TurnDeadline",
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
                yield* tx.transact(
                  store.settleTurn(
                    input.providerTurnId,
                    attempt.phase,
                    settledTurnUsageJson(attempt.usage),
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
              notifyProgress(input, {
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
