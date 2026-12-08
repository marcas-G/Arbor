import {
  Actor,
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  CommandStore,
  type CommandStoreService,
  DomainEventJournal,
  type DomainEventJournalService,
  IdGenerator,
  type PendingDomainEvent,
  type StoredCommandResolution,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import {
  type CommandGateway,
  CommandGatewayLive,
  type CommandHandler,
  CommandHandlerRegistryLive,
  FenceStopCheck,
} from "../src/index.js";

export const projectId = parse(ProjectId)(
  "prj_01950000-0000-7000-8000-000000000101",
);
export const rootWsId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000102",
);
export const childWsId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000103",
);
export const grandchildWsId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000104",
);
export const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000105");
export const verificationId = parse(VerificationId)(
  "ver_01950000-0000-7000-8000-000000000106",
);
export const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000107",
);
export const sessionId = parse(SessionId)(
  "ses_01950000-0000-7000-8000-000000000108",
);
export const commandId = parse(CommandId)(
  "cmd_01950000-0000-7000-8000-000000000109",
);
export const humanPrincipal = parse(Principal)("user:alice");
export const humanActor = parse(Actor)("user:alice");
export const parentAgentPrincipal = parse(Principal)(`workspace:${rootWsId}`);
export const parentAgentActor = parse(Actor)(`workspace:${rootWsId}`);
export const messageId = "msg_01950000-0000-7000-8000-000000000110";

export const sqliteBusyError = <R extends string>(
  repository: R,
  operation = "op",
) =>
  ({
    _tag: "PersistenceUnavailable" as const,
    repository,
    operation,
    retryDisposition: "retryable" as const,
    sourceTag: "SQLITE_BUSY",
    cause: "database is locked",
  }) as const;

export const makeGatewayHarness = (
  handlers: ReadonlyArray<CommandHandler<unknown, unknown>>,
  options?: {
    readonly txFailOnWriteCall?: number;
  },
) => {
  const rows = new Map<string, StoredCommandResolution>();
  const appended: PendingDomainEvent[] = [];
  const attempts: Array<{
    readonly commandId: string;
    readonly outcome: string;
  }> = [];
  let inTx = false;
  let txCount = 0;

  const store: CommandStoreService = {
    findResolution: (id) =>
      Effect.sync(() => {
        const found = rows.get(id);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    insertCommitted: (id, prjId, fp, sv, fav, resultJson) =>
      Effect.sync(() => {
        rows.set(id, {
          commandId: id,
          projectId: prjId,
          semanticRequestFingerprint: fp,
          schemaVersion: sv,
          fingerprintAlgorithmVersion: fav,
          resolution: "Committed",
          resultJson,
          terminalErrorJson: null,
          createdAt: "2026-12-06T00:00:00.000Z",
          settledAt: "2026-12-06T00:00:00.000Z",
        });
      }),
    insertTerminalRejected: (id, prjId, fp, sv, fav, terminalErrorJson) =>
      Effect.sync(() => {
        rows.set(id, {
          commandId: id,
          projectId: prjId,
          semanticRequestFingerprint: fp,
          schemaVersion: sv,
          fingerprintAlgorithmVersion: fav,
          resolution: "TerminalRejected",
          resultJson: null,
          terminalErrorJson,
          createdAt: "2026-12-06T00:00:00.000Z",
          settledAt: "2026-12-06T00:00:00.000Z",
        });
      }),
    recordResolvingAttempt: (id, outcome) =>
      Effect.sync(() => {
        attempts.push({ commandId: id, outcome });
      }),
    recordRetryableAttempt: (id, failureKind) =>
      Effect.sync(() => {
        attempts.push({ commandId: id, outcome: `Retryable:${failureKind}` });
      }),
  };

  const journal: DomainEventJournalService = {
    append: (events) =>
      Effect.sync(() => {
        appended.push(...events);
      }),
    appendReturningIds: () => Effect.succeed([]),
    readAfter: () => Effect.succeed([]),
    readAfterRaw: () => Effect.succeed([]),
    decodeRaw: () =>
      Effect.succeed({ _tag: "Poison", reason: "MalformedEnvelope" }),
    lastSequence: () => Effect.succeed(0),
  };

  let idTick = 0;
  const txLayer = Layer.succeed(TransactionPort, {
    transact: (body) =>
      Effect.gen(function* () {
        txCount += 1;
        if (
          options?.txFailOnWriteCall !== undefined &&
          txCount === options.txFailOnWriteCall
        ) {
          return yield* Effect.fail({
            _tag: "TransactionOperationalFailure" as const,
            cause: "SQLITE_BUSY",
          });
        }
        inTx = true;
        try {
          return yield* Effect.provideService(body, TransactionScope, {
            session: { id: `tx-${txCount}` },
          });
        } finally {
          inTx = false;
        }
      }),
  });

  const deps = Layer.mergeAll(
    txLayer,
    Layer.succeed(CommandStore, store),
    Layer.succeed(DomainEventJournal, journal),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-06T00:00:00.000Z"),
    }),
    Layer.succeed(IdGenerator, {
      generate: <T>(_kind: string) => Effect.sync(() => `evt_${idTick++}` as T),
    }),
    CommandHandlerRegistryLive(handlers),
    Layer.succeed(FenceStopCheck, { check: () => Effect.succeed("Pass") }),
  );

  return {
    isInTransaction: () => inTx,
    appended,
    attempts,
    rows,
    app: Layer.mergeAll(
      deps,
      Layer.provide(CommandGatewayLive, deps),
    ) as Layer.Layer<CommandGateway>,
  };
};
