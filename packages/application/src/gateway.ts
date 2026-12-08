import type {
  CommandId,
  CommandReceipt,
  CommandSubmissionContext,
  ExecutionId,
  LeaseGeneration,
  ProjectId,
} from "@arbor/domain";
import type { StoredCommandResolution } from "@arbor/ports";
import {
  Clock,
  CommandStore,
  DomainEventJournal,
  IdGenerator,
  ProjectRepository,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import {
  type CommandAuthorityFact,
  validateCommandAuthority,
} from "./authority.js";
import { CommandHandlerRegistry } from "./command-handler-registry.js";
import { makeCommandReceipt } from "./command-receipt.js";
import { decodeRegisteredCommandReceipt } from "./command-result-codec.js";
import { CommandInputContractRegistry } from "./external-command-codec.js";
import { FenceStopCheck } from "./fence-stop.js";
import {
  FINGERPRINT_ALGORITHM_VERSION,
  semanticRequestFingerprint,
} from "./fingerprint.js";
import type {
  CommandGatewayError,
  CommandOutcome,
  GatewayEnvelope,
} from "./gateway-contracts.js";
import { CommandGateway } from "./gateway-contracts.js";
import { projectAdmissionOf } from "./project-admission.js";
import type { CommandRejection } from "./rejection.js";

export * from "./command-handler-registry.js";
export * from "./command-receipt.js";
export * from "./fence-stop.js";
export * from "./gateway-contracts.js";
export * from "./project-admission.js";

const postCommitEffects = new WeakMap<
  CommandOutcome<unknown>,
  Effect.Effect<void, never, never>
>();

export const withPostCommitEffect = <R>(
  outcome: CommandOutcome<R>,
  afterCommit: Effect.Effect<void, never, never>,
): CommandOutcome<R> => {
  postCommitEffects.set(outcome as CommandOutcome<unknown>, afterCommit);
  return outcome;
};

export const getPostCommitEffect = <R>(
  outcome: CommandOutcome<R>,
): Effect.Effect<void, never, never> | undefined =>
  postCommitEffects.get(outcome as CommandOutcome<unknown>);

export const runPostCommitEffect = <R>(
  outcome: CommandOutcome<R>,
): Effect.Effect<void, never, never> =>
  getPostCommitEffect(outcome) ?? Effect.void;

const preparedCompensators = new WeakMap<
  object,
  Effect.Effect<void, never, never>
>();

export const withPreparedCompensation = <T extends object>(
  prepared: T,
  compensate: Effect.Effect<void, never, never>,
): T => {
  preparedCompensators.set(prepared, compensate);
  return prepared;
};

export const getPreparedCompensation = (
  prepared: unknown,
): Effect.Effect<void, never, never> | undefined =>
  typeof prepared === "object" && prepared !== null
    ? preparedCompensators.get(prepared)
    : undefined;

/** Process-local crash qualification seam. Product composition leaves it
 * absent; only an explicitly injected test child can pause this transaction. */
export type CommandGatewayQualificationProbe = (
  event:
    | {
        readonly boundary:
          | "AH10BeforeFencedReceiptCommit"
          | "AH10BeforeAssignWorkBindingCommit"
          | "AH12BeforeSettleExecutionCommit";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly executionId: ExecutionId;
        readonly fencingGeneration: LeaseGeneration;
      }
    | {
        readonly boundary: "SandboxPolicyDecisionBeforeCommit";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly executionId: ExecutionId;
      }
    | {
        readonly boundary:
          | "P38StopExecutionBeforeTransaction"
          | "P38StopExecutionBeforeCommit";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly executionId: ExecutionId;
      },
) => Promise<void>;

export const makeCommandGatewayLive = (
  qualificationProbe?: CommandGatewayQualificationProbe,
): Layer.Layer<
  CommandGateway,
  never,
  | TransactionPort
  | CommandStore
  | DomainEventJournal
  | CommandHandlerRegistry
  | FenceStopCheck
  | Clock
  | IdGenerator
> =>
  Layer.effect(
    CommandGateway,
    Effect.gen(function* () {
      const tx = yield* TransactionPort;
      const store = yield* CommandStore;
      const journal = yield* DomainEventJournal;
      const registry = yield* CommandHandlerRegistry;
      const fence = yield* FenceStopCheck;
      const projects = yield* Effect.serviceOption(ProjectRepository);
      const clock = yield* Clock;
      const idGenerator = yield* IdGenerator;

      const execute = <C, R>(
        envelope: GatewayEnvelope<C>,
        context: CommandSubmissionContext,
        authority: CommandAuthorityFact,
      ): Effect.Effect<
        CommandReceipt<R, CommandRejection>,
        CommandGatewayError
      > =>
        Effect.gen(function* () {
          const stopExecutionId =
            envelope.commandType === "StopExecution" &&
            typeof envelope.payload === "object" &&
            envelope.payload !== null &&
            "executionId" in envelope.payload &&
            typeof envelope.payload.executionId === "string"
              ? (envelope.payload.executionId as ExecutionId)
              : undefined;
          if (
            qualificationProbe !== undefined &&
            stopExecutionId !== undefined
          ) {
            yield* Effect.promise(() =>
              qualificationProbe({
                boundary: "P38StopExecutionBeforeTransaction",
                commandId: envelope.commandId,
                projectId: envelope.projectId,
                executionId: stopExecutionId,
              }),
            );
          }
          const handlerOption = registry.lookup(envelope.commandType);
          if (Option.isNone(handlerOption)) {
            return yield* Effect.die(
              new Error(`no command handler for ${envelope.commandType}`),
            );
          }
          const handler = handlerOption.value;

          if (context._tag !== "External") {
            const inputContract = CommandInputContractRegistry.lookup(
              envelope.commandType,
            );
            if (inputContract !== undefined) {
              const validated = inputContract.decodeInternalPayload(
                envelope.payload,
              );
              if (!validated.ok) {
                return yield* Effect.fail({
                  _tag: "InternalCommandContractDefect" as const,
                  commandType: envelope.commandType,
                  issues: validated.issues,
                });
              }
            }
          }

          const schemaVersion = handler.schemaVersion;
          const fingerprint = semanticRequestFingerprint({
            commandType: envelope.commandType,
            projectId: envelope.projectId,
            actor: envelope.actor,
            schemaVersion,
            payload: envelope.payload,
          });
          const startedAt = yield* clock.now();

          const replayStored = (
            stored: StoredCommandResolution,
          ): Effect.Effect<
            CommandReceipt<R, CommandRejection>,
            CommandGatewayError,
            import("@arbor/ports").TransactionScope
          > => {
            const priorVersionAllowed =
              stored.schemaVersion !== schemaVersion &&
              (handler.priorReceiptSchemaVersions ?? []).includes(
                stored.schemaVersion,
              );
            const storedFingerprint = priorVersionAllowed
              ? semanticRequestFingerprint({
                  commandType: envelope.commandType,
                  projectId: envelope.projectId,
                  actor: envelope.actor,
                  schemaVersion: stored.schemaVersion,
                  payload: envelope.payload,
                })
              : fingerprint;
            if (
              stored.semanticRequestFingerprint === storedFingerprint &&
              (stored.schemaVersion === schemaVersion || priorVersionAllowed) &&
              stored.fingerprintAlgorithmVersion ===
                FINGERPRINT_ALGORITHM_VERSION
            ) {
              return decodeRegisteredCommandReceipt<R>(
                stored,
                envelope.commandType,
                stored.schemaVersion,
              ).pipe(
                Effect.tap((receipt) =>
                  handler.validateReceiptReplay === undefined
                    ? Effect.void
                    : handler.validateReceiptReplay(
                        receipt,
                        envelope.payload,
                        envelope,
                        context,
                      ),
                ),
              );
            }
            return Effect.succeed({
              commandId: stored.commandId,
              projectId: stored.projectId,
              semanticRequestFingerprint: fingerprint,
              schemaVersion: stored.schemaVersion,
              fingerprintAlgorithmVersion: stored.fingerprintAlgorithmVersion,
              resolution: {
                _tag: "TerminalRejected" as const,
                error: {
                  _tag: "IdempotencyConflict" as const,
                  commandId: envelope.commandId,
                } satisfies CommandRejection,
              },
              createdAt: stored.createdAt,
              settledAt: stored.settledAt,
            } satisfies CommandReceipt<R, CommandRejection>);
          };

          let prepared: unknown;
          if (handler.prepare !== undefined) {
            const advisory = yield* tx.transact(
              store.findResolution(envelope.commandId),
            );
            if (Option.isNone(advisory)) {
              const preparation = yield* Effect.match(
                handler
                  .prepare(envelope, context, authority)
                  .pipe(Effect.provideService(TransactionPort, tx)),
                {
                  onFailure: (error) => ({ _tag: "Failure" as const, error }),
                  onSuccess: (value) => ({ _tag: "Prepared" as const, value }),
                },
              );
              if (preparation._tag === "Failure") {
                const finalResolution = yield* tx.transact(
                  store.findResolution(envelope.commandId),
                );
                if (Option.isSome(finalResolution)) {
                  return yield* tx.transact(
                    replayStored(finalResolution.value),
                  );
                }
                const settledAt = yield* clock.now();
                yield* tx
                  .transact(
                    store.recordRetryableAttempt(
                      envelope.commandId,
                      "SandboxPolicyPreparationUnavailable",
                      startedAt,
                      settledAt,
                    ),
                  )
                  .pipe(Effect.ignore);
                return yield* Effect.fail(preparation.error);
              }
              prepared = preparation.value;
            }
          }

          const preparedCompensation = getPreparedCompensation(prepared);
          let postCommitEffect: Effect.Effect<void, never, never> | undefined;

          const body = Effect.gen(function* () {
            postCommitEffect = undefined;
            const existing = yield* store.findResolution(envelope.commandId);
            if (Option.isSome(existing)) {
              return yield* replayStored(existing.value);
            }

            if (authority._tag === "RetryVerificationReplayOnlyAuthority") {
              return yield* Effect.fail({
                _tag: "PersistenceCorruption" as const,
                repository: "CommandStore" as const,
                operation: "retry-verification-origin-without-receipt",
                reason:
                  "RetryVerification origin exists without its permanent Command receipt",
              });
            }

            if (context._tag === "ExecutionOrigin") {
              const outcome = yield* fence.check(
                context,
                handler.stopAdmission,
              );
              if (outcome !== "Pass") {
                const rejection: CommandRejection = { _tag: outcome };
                const settledAt = yield* clock.now();
                yield* store.insertTerminalRejected(
                  envelope.commandId,
                  envelope.projectId,
                  fingerprint,
                  schemaVersion,
                  FINGERPRINT_ALGORITHM_VERSION,
                  JSON.stringify(rejection),
                );
                yield* store.recordResolvingAttempt(
                  envelope.commandId,
                  "TerminalRejected",
                  startedAt,
                  settledAt,
                );
                if (
                  qualificationProbe !== undefined &&
                  outcome === "FencingRejected"
                ) {
                  yield* Effect.promise(() =>
                    qualificationProbe({
                      boundary: "AH10BeforeFencedReceiptCommit",
                      commandId: envelope.commandId,
                      projectId: envelope.projectId,
                      executionId: context.executionId,
                      fencingGeneration: context.fencingGeneration,
                    }),
                  );
                }
                return makeCommandReceipt<R>(
                  envelope.commandId,
                  envelope.projectId,
                  fingerprint,
                  schemaVersion,
                  { _tag: "TerminalRejected", error: rejection },
                  startedAt,
                  settledAt,
                );
              }
            }

            const authorityMismatch = validateCommandAuthority(
              authority,
              handler.authority,
              {
                principal: context.principal,
                commandId: envelope.commandId,
                projectId: envelope.projectId,
                semanticRequestFingerprint: fingerprint,
                submissionOrigin: context._tag,
                payload: envelope.payload,
              },
            );
            if (Option.isSome(authorityMismatch)) {
              const rejection: CommandRejection = {
                _tag: "AuthorityDenied",
                reason: authorityMismatch.value,
              };
              const settledAt = yield* clock.now();
              yield* store.insertTerminalRejected(
                envelope.commandId,
                envelope.projectId,
                fingerprint,
                schemaVersion,
                FINGERPRINT_ALGORITHM_VERSION,
                JSON.stringify(rejection),
              );
              yield* store.recordResolvingAttempt(
                envelope.commandId,
                "TerminalRejected",
                startedAt,
                settledAt,
              );
              return makeCommandReceipt<R>(
                envelope.commandId,
                envelope.projectId,
                fingerprint,
                schemaVersion,
                { _tag: "TerminalRejected", error: rejection },
                startedAt,
                settledAt,
              );
            }

            if (projectAdmissionOf(envelope.commandType) === "OpenRequired") {
              const project = Option.isSome(projects)
                ? yield* projects.value.findById(envelope.projectId)
                : Option.none();
              // The lifecycle gate owns the positive Closed fact. Entity
              // existence remains command-specific (and is backed by canonical
              // foreign keys); this also keeps isolated handler fixtures useful.
              if (
                Option.isSome(project) &&
                project.value.lifecycle !== "Open"
              ) {
                const rejection: CommandRejection = {
                  _tag: "TerminalLifecycleMutation",
                  entity: "Project",
                  lifecycle: project.value.lifecycle,
                };
                const settledAt = yield* clock.now();
                yield* store.insertTerminalRejected(
                  envelope.commandId,
                  envelope.projectId,
                  fingerprint,
                  schemaVersion,
                  FINGERPRINT_ALGORITHM_VERSION,
                  JSON.stringify(rejection),
                );
                yield* store.recordResolvingAttempt(
                  envelope.commandId,
                  "TerminalRejected",
                  startedAt,
                  settledAt,
                );
                return makeCommandReceipt<R>(
                  envelope.commandId,
                  envelope.projectId,
                  fingerprint,
                  schemaVersion,
                  { _tag: "TerminalRejected", error: rejection },
                  startedAt,
                  settledAt,
                );
              }
            }

            const outcome = yield* handler.execute(
              { ...envelope, resolvedAuthority: authority },
              context,
              prepared,
            );
            const settledAt = yield* clock.now();
            if (!outcome.ok) {
              const rejection: CommandRejection = outcome.error;
              yield* store.insertTerminalRejected(
                envelope.commandId,
                envelope.projectId,
                fingerprint,
                schemaVersion,
                FINGERPRINT_ALGORITHM_VERSION,
                JSON.stringify(rejection),
              );
              yield* store.recordResolvingAttempt(
                envelope.commandId,
                "TerminalRejected",
                startedAt,
                settledAt,
              );
              return makeCommandReceipt<R>(
                envelope.commandId,
                envelope.projectId,
                fingerprint,
                schemaVersion,
                { _tag: "TerminalRejected", error: rejection },
                startedAt,
                settledAt,
              );
            }
            const receiptFirstEvents =
              envelope.commandType === "GrantPermission" ||
              envelope.commandType === "DecideSandboxPolicy";
            if (outcome.value.events.length > 0 && !receiptFirstEvents) {
              yield* journal.append(outcome.value.events);
            }
            yield* store.insertCommitted(
              envelope.commandId,
              envelope.projectId,
              fingerprint,
              schemaVersion,
              FINGERPRINT_ALGORITHM_VERSION,
              JSON.stringify(outcome.value.result),
            );
            if (outcome.value.events.length > 0 && receiptFirstEvents) {
              yield* journal.append(outcome.value.events);
            }
            if (
              qualificationProbe !== undefined &&
              envelope.commandType === "DecideSandboxPolicy" &&
              typeof envelope.payload === "object" &&
              envelope.payload !== null &&
              "executionId" in envelope.payload &&
              typeof (envelope.payload as { readonly executionId?: unknown })
                .executionId === "string"
            ) {
              yield* Effect.promise(() =>
                qualificationProbe({
                  boundary: "SandboxPolicyDecisionBeforeCommit",
                  commandId: envelope.commandId,
                  projectId: envelope.projectId,
                  executionId: (
                    envelope.payload as { readonly executionId: ExecutionId }
                  ).executionId,
                }),
              );
            }
            if (outcome.value.afterReceipt !== undefined) {
              yield* outcome.value.afterReceipt;
            }
            postCommitEffect = getPostCommitEffect(outcome.value);
            if (
              qualificationProbe !== undefined &&
              envelope.commandType === "AssignWork" &&
              envelope.assignWorkEvidence !== undefined &&
              context._tag === "ExecutionOrigin"
            ) {
              yield* Effect.promise(() =>
                qualificationProbe({
                  boundary: "AH10BeforeAssignWorkBindingCommit",
                  commandId: envelope.commandId,
                  projectId: envelope.projectId,
                  executionId: context.executionId,
                  fencingGeneration: context.fencingGeneration,
                }),
              );
            }
            yield* store.recordResolvingAttempt(
              envelope.commandId,
              "Committed",
              startedAt,
              settledAt,
            );
            if (
              qualificationProbe !== undefined &&
              envelope.commandType === "SettleExecution" &&
              context._tag === "ExecutionOrigin"
            ) {
              yield* Effect.promise(() =>
                qualificationProbe({
                  boundary: "AH12BeforeSettleExecutionCommit",
                  commandId: envelope.commandId,
                  projectId: envelope.projectId,
                  executionId: context.executionId,
                  fencingGeneration: context.fencingGeneration,
                }),
              );
            }
            if (
              qualificationProbe !== undefined &&
              stopExecutionId !== undefined
            ) {
              yield* Effect.promise(() =>
                qualificationProbe({
                  boundary: "P38StopExecutionBeforeCommit",
                  commandId: envelope.commandId,
                  projectId: envelope.projectId,
                  executionId: stopExecutionId,
                }),
              );
            }
            return makeCommandReceipt<R>(
              envelope.commandId,
              envelope.projectId,
              fingerprint,
              schemaVersion,
              { _tag: "Committed", result: outcome.value.result as R },
              startedAt,
              settledAt,
            );
          });

          const runPreparedCompensation = preparedCompensation ?? Effect.void;

          const receipt = yield* tx.transact(body).pipe(
            Effect.onError(() => runPreparedCompensation),
            Effect.catchTag("TransactionOperationalFailure", (failure) =>
              Effect.gen(function* () {
                const settledAt = yield* clock.now();
                yield* tx
                  .transact(
                    store.recordRetryableAttempt(
                      envelope.commandId,
                      "TransactionOperationalFailure",
                      startedAt,
                      settledAt,
                    ),
                  )
                  .pipe(Effect.ignore);
                return yield* Effect.fail(failure);
              }),
            ),
            Effect.catchTag("PersistenceUnavailable", (failure) =>
              Effect.gen(function* () {
                if (failure.retryDisposition === "retryable") {
                  const settledAt = yield* clock.now();
                  yield* tx
                    .transact(
                      store.recordRetryableAttempt(
                        envelope.commandId,
                        `PersistenceUnavailable:${failure.repository}:${failure.sourceTag}`,
                        startedAt,
                        settledAt,
                      ),
                    )
                    .pipe(Effect.ignore);
                }
                return yield* Effect.fail(failure);
              }),
            ),
          );

          if (receipt.resolution._tag !== "Committed") {
            yield* runPreparedCompensation;
          } else if (postCommitEffect !== undefined) {
            yield* postCommitEffect;
          }

          return receipt;
        }).pipe(Effect.provideService(IdGenerator, idGenerator));

      return CommandGateway.of({ execute });
    }),
  );

export const CommandGatewayLive = makeCommandGatewayLive();
