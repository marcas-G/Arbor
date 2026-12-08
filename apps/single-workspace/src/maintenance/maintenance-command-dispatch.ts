import {
  FINGERPRINT_ALGORITHM_VERSION,
  isHumanOriginatedPrincipal,
  newUuid7,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type Principal,
  type ProjectId,
  parse,
} from "@arbor/domain";
import {
  type Clock,
  CommandStore,
  type DomainEventJournal,
  IdGenerator,
  type ProjectRepository,
  TransactionPort,
  type TransactionPortService,
  TransactionScope,
  type WorkContractRevisionRepository,
  type WorkRepository,
  type WorkSealingStore,
  type WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export type Wave5CommandType =
  | "SealWorkReadOnly"
  | "CreateReplacementWork"
  | "RebindProjectDirectory";

export const normalizeWave5CommandId = (
  commandType: Wave5CommandType,
  rawCommandId: string | undefined,
  fallbackSeed: string,
): CommandId =>
  rawCommandId !== undefined && /^cmd_[A-Za-z0-9_-]+$/u.test(rawCommandId)
    ? parse(CommandId)(rawCommandId)
    : parse(CommandId)(
        `cmd_${newUuid7(
          `wave5:${commandType}`,
          rawCommandId !== undefined && rawCommandId.trim().length > 0
            ? rawCommandId.trim()
            : fallbackSeed,
        )}`,
      );

/** BE-P0-19: Routes Wave 5 mutations through durable CommandStore receipts,
 * semantic fingerprint idempotency checks, principal authorization, and
 * structured dispatch logging. */
export const dispatchWave5CommandWithReceipt = <
  TValue,
  TError extends { readonly _tag: string },
>(input: {
  readonly commandType: Wave5CommandType;
  readonly rawCommandId?: string;
  readonly principal?: Principal;
  readonly operatorPrincipal: Principal;
  readonly operatorActor: Actor;
  readonly payload: unknown;
  readonly resolveProjectId: Effect.Effect<
    Option.Option<ProjectId>,
    unknown,
    TransactionPort | WorkRepository | ProjectRepository
  >;
  readonly execute: (
    authorized: boolean,
    actor: Actor,
  ) => Effect.Effect<
    | { readonly ok: true; readonly value: TValue }
    | { readonly ok: false; readonly error: TError },
    unknown,
    | TransactionPort
    | ProjectRepository
    | WorkspaceRepository
    | WorkRepository
    | WorkSealingStore
    | WorkContractRevisionRepository
    | DomainEventJournal
    | Clock
    | IdGenerator
    | TransactionScope
  >;
}) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const commandStore = yield* CommandStore;
    const idGen = yield* IdGenerator;
    const effectivePrincipal = input.principal ?? input.operatorPrincipal;
    const actor =
      String(effectivePrincipal) === String(input.operatorPrincipal)
        ? input.operatorActor
        : parse(Actor)(String(effectivePrincipal));
    const authorized =
      String(effectivePrincipal) === String(input.operatorPrincipal) ||
      isHumanOriginatedPrincipal(effectivePrincipal);
    const commandId = normalizeWave5CommandId(
      input.commandType,
      input.rawCommandId,
      yield* idGen.generate<string>("CommandId"),
    );
    const ambientTx: TransactionPortService = {
      transact: (body) =>
        Effect.serviceOption(TransactionScope).pipe(
          Effect.flatMap((scopeOpt) =>
            Option.isSome(scopeOpt)
              ? Effect.provideService(body, TransactionScope, scopeOpt.value)
              : tx.transact(body),
          ),
        ),
    };
    return yield* tx.transact(
      Effect.provideService(
        Effect.gen(function* () {
          const projectIdOpt = yield* input.resolveProjectId;
          if (Option.isNone(projectIdOpt)) {
            return yield* input.execute(authorized, actor);
          }
          const projectId = projectIdOpt.value;
          const fingerprint = semanticRequestFingerprint({
            commandType: input.commandType,
            projectId,
            actor,
            schemaVersion: "1",
            payload: input.payload,
          });
          const existing = yield* commandStore.findResolution(commandId);
          if (Option.isSome(existing)) {
            const stored = existing.value;
            if (
              stored.semanticRequestFingerprint === fingerprint &&
              stored.projectId === projectId &&
              stored.schemaVersion === "1" &&
              stored.fingerprintAlgorithmVersion ===
                FINGERPRINT_ALGORITHM_VERSION
            ) {
              if (
                stored.resolution === "Committed" &&
                stored.resultJson !== null
              ) {
                return {
                  ok: true as const,
                  value: JSON.parse(stored.resultJson) as TValue,
                };
              }
              if (
                stored.resolution === "TerminalRejected" &&
                stored.terminalErrorJson !== null
              ) {
                return {
                  ok: false as const,
                  error: JSON.parse(stored.terminalErrorJson) as TError,
                };
              }
            }
            return {
              ok: false as const,
              error: { _tag: "IdempotencyConflict" as const, commandId },
            };
          }
          yield* Effect.logInfo("wave5.command.dispatch", {
            commandType: input.commandType,
            commandId,
            projectId,
            principal: effectivePrincipal,
          });
          const outcome = yield* input.execute(authorized, actor);
          yield* outcome.ok
            ? commandStore.insertCommitted(
                commandId,
                projectId,
                fingerprint,
                "1",
                FINGERPRINT_ALGORITHM_VERSION,
                JSON.stringify(outcome.value),
              )
            : commandStore.insertTerminalRejected(
                commandId,
                projectId,
                fingerprint,
                "1",
                FINGERPRINT_ALGORITHM_VERSION,
                JSON.stringify(outcome.error),
              );
          return outcome;
        }),
        TransactionPort,
        ambientTx,
      ),
    );
  });
