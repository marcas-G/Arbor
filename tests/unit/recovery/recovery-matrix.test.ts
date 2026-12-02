import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  AgentExecutionStateStoreLive,
  ClockLive,
  CommandStoreLive,
  DomainEventJournalLive,
  ExecutionRepositoryLive,
  IdGeneratorLive,
  LeaseServiceLive,
  layer,
  P12_MIGRATIONS,
  ProjectRepositoryLive,
  runMigrations,
  SessionRepositoryLive,
  TransactionPortLive,
  WorkspaceRepositoryLive,
  WorkWaitStoreLive,
} from "../../../adapters/persistence-sqlite/src/index.js";
import {
  CommandGateway,
  CommandGatewayLive,
  FenceStopCheck,
  semanticRequestFingerprint,
  type VerifiedRuntimeCommandAuthority,
} from "../../../packages/application/src/index.js";
import {
  Actor,
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "../../../packages/domain/dist/index.js";
import {
  type AdmitExecutionPayload,
  FenceStopCheckLive,
  runRecovery,
  type SettleExecutionPayload,
} from "../../../packages/execution-runtime/src/index.js";
import {
  ExecutionRepository,
  LeaseService,
  SessionRepository,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import {
  FenceStopCheckInertLive,
  NoHoldWorkReadmissionGateStoreLive,
  ReconciliationSourceStubLive,
} from "../../../packages/testkit/src/index.js";
import { ExecutionLifecycleCommandRegistryTestLayer } from "../../support/command-registry-test-layers.js";
import {
  seedCurrentOpenWork,
  workEpisode,
} from "../../support/execution-episode-fixtures.js";
import { makeP41OptionalTestServices } from "../../support/optional-test-services.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1");
const actor = parse(Actor)("user:test");
const principal = parse(Principal)("runtime:system");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
) as ExecutionId;
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1");

const makeApp = () => {
  const base = layer({ filename: ":memory:" });
  const infra = Layer.mergeAll(base, ClockLive, IdGeneratorLive);
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const repo = Layer.provide(ExecutionRepositoryLive, infra);
  const fence = Layer.provide(FenceStopCheckLive, Layer.merge(infra, repo));
  const repos = Layer.mergeAll(
    Layer.provide(TransactionPortLive, infra),
    NoHoldWorkReadmissionGateStoreLive,
    Layer.provide(CommandStoreLive, infra),
    journal,
    makeP41OptionalTestServices(Layer.merge(infra, journal)),
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(WorkWaitStoreLive, infra),
    Layer.provide(AgentExecutionStateStoreLive, infra),
    repo,
    Layer.provide(LeaseServiceLive, Layer.merge(infra, repo)),
  );
  const all = Layer.mergeAll(
    infra,
    repos,
    fence,
    ReconciliationSourceStubLive,
    Layer.provide(ExecutionLifecycleCommandRegistryTestLayer, repos),
  );
  return Layer.mergeAll(all, Layer.provide(CommandGatewayLive, all));
};

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [
          projectId,
          "p",
          workspaceId,
          "{}",
          0,
          "{}",
          "local",
          "Open",
          0,
          "t",
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
        [sessionId, "WorkspacePrimary", workspaceId, 0, "t"],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
        [
          workspaceId,
          projectId,
          "w",
          "{}",
          0,
          "{}",
          0,
          "{}",
          sessionId,
          "{}",
          0,
          0,
          "Active",
          "t",
          "t",
        ],
      );
      yield* seedCurrentOpenWork(projectId, workspaceId, workId);
    }),
  );
});

const admitPayload: AdmitExecutionPayload = {
  _tag: "WorkspaceMain",
  executionId,
  workspaceId,
  episode: workEpisode(workId),
};
const bootstrap = Effect.gen(function* () {
  const gateway = yield* CommandGateway;
  const tx = yield* TransactionPort;
  const _repo = yield* ExecutionRepository;
  const leases = yield* LeaseService;
  const commandId = parse(CommandId)(
    "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
  );
  const authority: VerifiedRuntimeCommandAuthority = {
    _tag: "AdmitExecutionAuthority",
    submissionOrigin: "System",
    principal,
    commandId,
    semanticRequestFingerprint: semanticRequestFingerprint({
      commandType: "AdmitExecution",
      projectId,
      actor,
      schemaVersion: "1",
      payload: admitPayload,
    }),
    projectId,
    commandKind: "AdmitExecution",
    workspaceId,
    bindingKind: "WorkspaceMain",
  };
  yield* gateway.execute(
    {
      commandType: "AdmitExecution",
      commandId,
      projectId,
      actor,
      issuedAt: "t",
      payload: admitPayload,
    },
    { _tag: "System", principal, causationRef: "c" },
    authority,
  );
  yield* tx.transact(leases.acquire(executionId, "worker:a", "inc-a"));
});

const run = <A>(
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
  program: Effect.Effect<A, any, any>,
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
  app: Layer.Layer<any, any, any>,
): Promise<A> =>
  Effect.runPromise(
    // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
    Effect.provide(program, app) as Effect.Effect<A, any, never>,
  );

describe("lease / stop / settle recovery matrix", () => {
  it("rejects a fenced Session append after the lease expires", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* runMigrations(P12_MIGRATIONS);
      yield* seed;
      yield* bootstrap;
      const tx = yield* TransactionPort;
      const repo = yield* ExecutionRepository;
      const sessions = yield* SessionRepository;
      // Expire the lease in place.
      yield* tx.transact(
        repo.releaseLease(executionId, "worker:a", "inc-a", 0 as never),
      );
      const lateWrite = yield* tx
        .transact(
          sessions.appendEntry(
            sessionId,
            { entryKind: "Input", payload: {} },
            { executionId, fencingGeneration: 0 as never },
          ),
        )
        .pipe(Effect.flip);
      return lateWrite;
    });
    const lateWrite = await run(program, app);
    expect((lateWrite as { _tag: string })._tag).toBe("LeaseFencingRejected");
  });

  it("settles a stopped execution (QuiescenceControl) and recovers the rest", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* runMigrations(P12_MIGRATIONS);
      yield* seed;
      yield* bootstrap;
      const tx = yield* TransactionPort;
      const repo = yield* ExecutionRepository;
      const fence = yield* FenceStopCheck;
      yield* tx.transact(repo.requestStop(executionId, "t1"));
      const admission = yield* tx.transact(
        fence.check(
          {
            _tag: "ExecutionOrigin",
            principal,
            executionId,
            fencingGeneration: 0 as never,
          },
          { _tag: "QuiescenceControlMutation" },
        ),
      );
      const normal = yield* tx.transact(
        fence.check(
          {
            _tag: "ExecutionOrigin",
            principal,
            executionId,
            fencingGeneration: 0 as never,
          },
          { _tag: "NormalExecutionMutation" },
        ),
      );
      const recovery = yield* runRecovery(principal);
      return { admission, normal, recovery };
    });
    const r = await run(program, app);
    expect((r as { admission: string }).admission).toBe("Pass");
    expect((r as { normal: string }).normal).toBe("ExecutionStopping");
    expect(
      (r as { recovery: { settled: ReadonlyArray<string> } }).recovery.settled,
    ).toEqual([executionId]);
    void FenceStopCheckInertLive;
    void ({} as SettleExecutionPayload);
  });
});
