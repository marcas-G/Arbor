import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  AgentExecutionStateStoreLive,
  ClockLive,
  CommandStoreLive,
  DomainEventJournalLive,
  ExecutionRepositoryLive,
  IdGeneratorLive,
  LeaseServiceLive,
  layer,
  ProjectRepositoryLive,
  SessionRepositoryLive,
  TransactionPortLive,
  WorkspaceRepositoryLive,
  WorkWaitStoreLive,
} from "../../adapters/persistence-sqlite/src/index.js";
import {
  CommandGateway,
  CommandGatewayLive,
  type GatewayEnvelope,
  semanticRequestFingerprint,
  type VerifiedRuntimeCommandAuthority,
} from "../../packages/application/src/index.js";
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
} from "../../packages/domain/dist/index.js";
import {
  type AdmitExecutionPayload,
  FenceStopCheckLive,
  RuntimeSafetyGateLive,
} from "../../packages/execution-runtime/src/index.js";
import {
  type ControlApprovalRecord,
  ControlApprovalStore,
  type ExecutableApprovalRecord,
  ExecutableApprovalStore,
  type ExecutionDriveOutcome,
  ExecutionDriverPort,
  WorkerDispatchPort,
} from "../../packages/ports/dist/index.js";
import { NoHoldWorkReadmissionGateStoreLive } from "../../packages/testkit/src/index.js";
import { ExecutionLifecycleCommandRegistryTestLayer } from "./command-registry-test-layers.js";
import {
  seedCurrentOpenWork,
  workEpisode,
} from "./execution-episode-fixtures.js";
import { makeP41OptionalTestServices } from "./optional-test-services.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const sessionId = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const actor = parse(Actor)("user:test");
export const principal = parse(Principal)("worker:a");
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
) as ExecutionId;
export const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1");

export const makeApp = (
  settlement: ExecutionDriveOutcome,
  options: {
    readonly pendingApproval?: ExecutableApprovalRecord;
    readonly pendingControlApproval?: ControlApprovalRecord;
    readonly calls?: { dispatch: number; drive: number };
    readonly omitExecutableApprovalStore?: boolean;
    readonly omitControlApprovalStore?: boolean;
  } = {},
) => {
  const base = layer({ filename: ":memory:" });
  const infra = Layer.mergeAll(base, ClockLive, IdGeneratorLive);
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const p41OptionalServices = makeP41OptionalTestServices(
    Layer.merge(infra, journal),
  );
  const repo = Layer.provide(ExecutionRepositoryLive, infra);
  const fence = Layer.provide(FenceStopCheckLive, Layer.merge(infra, repo));
  const repos = Layer.mergeAll(
    Layer.provide(TransactionPortLive, infra),
    NoHoldWorkReadmissionGateStoreLive,
    Layer.provide(CommandStoreLive, infra),
    journal,
    p41OptionalServices,
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(WorkWaitStoreLive, infra),
    Layer.provide(AgentExecutionStateStoreLive, infra),
    repo,
    Layer.provide(LeaseServiceLive, Layer.merge(infra, repo)),
  );
  const calls = options.calls ?? { dispatch: 0, drive: 0 };
  const approvals = Layer.succeed(ExecutableApprovalStore, {
    findPendingForExecution: () =>
      Effect.succeed(
        options.pendingApproval === undefined
          ? Option.none()
          : Option.some(options.pendingApproval),
      ),
  } as never);
  const controlApprovals = Layer.succeed(ControlApprovalStore, {
    findPendingForExecution: () =>
      Effect.succeed(
        options.pendingControlApproval === undefined
          ? Option.none()
          : Option.some(options.pendingControlApproval),
      ),
  } as never);
  const core = Layer.mergeAll(
    infra,
    repos,
    fence,
    Layer.succeed(WorkerDispatchPort, {
      dispatch: () => {
        calls.dispatch += 1;
        return Effect.succeed({ dispatchId: "dispatch", acceptedAt: "t" });
      },
    }),
    Layer.succeed(ExecutionDriverPort, {
      drive: () => {
        calls.drive += 1;
        return Effect.succeed(settlement);
      },
    }),
    RuntimeSafetyGateLive(),
    Layer.provide(ExecutionLifecycleCommandRegistryTestLayer, repos),
  );
  const withControlApprovals = options.omitControlApprovalStore
    ? core
    : Layer.merge(core, controlApprovals);
  const all = options.omitExecutableApprovalStore
    ? withControlApprovals
    : Layer.merge(withControlApprovals, approvals);
  return {
    layer: Layer.mergeAll(all, Layer.provide(CommandGatewayLive, all)),
    calls,
  };
};

export const seed = Effect.gen(function* () {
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

export const admitPayload: AdmitExecutionPayload = {
  _tag: "WorkspaceMain",
  executionId,
  workspaceId,
  episode: workEpisode(workId),
};

export const admit = Effect.gen(function* () {
  const gateway = yield* CommandGateway;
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
  const envelope: GatewayEnvelope<AdmitExecutionPayload> = {
    commandType: "AdmitExecution",
    commandId,
    projectId,
    actor,
    issuedAt: "t",
    payload: admitPayload,
  };
  yield* gateway.execute(
    envelope,
    { _tag: "System", principal, causationRef: "c" },
    authority,
  );
});

export const run = <A>(
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
  program: Effect.Effect<A, any, any>,
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
  app: Layer.Layer<any, any, any>,
): Promise<A> =>
  Effect.runPromise(
    // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
    Effect.provide(program, app) as Effect.Effect<A, any, never>,
  );
