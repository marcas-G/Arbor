import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { BlobStorePortLive } from "../../../adapters/blob-local/src/index.js";
import {
  AcceptanceRepositoryLive,
  AgentExecutionStateStoreLive,
  ClockLive,
  CommandStoreLive,
  ConversationAttemptStoreLive,
  ConversationCheckpointStoreLive,
  ConversationResponseJobStoreLive,
  DecisionRequestStoreLive,
  DomainEventJournalLive,
  EnvironmentRevisionStoreLive,
  ExecutionRepositoryLive,
  FormationFulfillmentStoreLive,
  FormationProposalStoreLive,
  HumanMessageStoreLive,
  IdGeneratorLive,
  InboxProjectionStoreLive,
  LeaseServiceLive,
  LocalPlanStoreLive,
  layer,
  P26_MIGRATIONS,
  ProjectRepositoryLive,
  ProviderTurnStoreLive,
  RecoveryAttentionFactStoreLive,
  RecoveryEvidenceStoreLive,
  RuntimeClockLive,
  runMigrations,
  SessionRepositoryLive,
  ToolInvocationStoreLive,
  TransactionPortLive,
  VerificationRepositoryLive,
  WorkRepositoryLive,
  WorkspaceRepositoryLive,
  WorkWaitStoreLive,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { FakeProviderLive } from "../../../adapters/provider-fake/src/index.js";
import { WorkerDispatchPortLive } from "../../../adapters/worker-local/src/index.js";
import { WorkspaceKnowledgePortLive } from "../../../apps/single-workspace/src/runtime/workspace-knowledge.js";
import { WorkspacePlacementPortLive } from "../../../apps/single-workspace/src/runtime/workspace-placement.js";
import {
  AgentLoopDriverLive,
  ControlBasisResolverLive,
  ModelDecisionServiceLive,
  makeControlToolRegistry,
} from "../../../packages/agent-runtime/src/index.js";
import {
  CommandGateway,
  CommandGatewayLive,
  InputPromotionServiceLive,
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
  RuntimeSafetyGateLive,
  runExecution,
} from "../../../packages/execution-runtime/src/index.js";
import {
  ModelContextLive,
  TurnProfileResolverLive,
} from "../../../packages/model-context/src/index.js";
import {
  ControlToolCatalogPort,
  ModelCapabilityPort,
  SkillRegistry,
  ToolCatalogPort,
} from "../../../packages/ports/src/index.js";
import { ProviderRuntimeLive } from "../../../packages/provider-runtime/src/index.js";
import {
  FixedSecretStoreLive,
  NoHoldWorkReadmissionGateStoreLive,
  NoPendingControlApprovalStoreLive,
  NoPendingExecutableApprovalStoreLive,
} from "../../../packages/testkit/src/index.js";
import { ExecutionLifecycleCommandRegistryTestLayer } from "../../support/command-registry-test-layers.js";
import { ensureLegacyProjectResourceSourceFixture } from "../../support/legacy-project-resource-source.js";
import { makeP41OptionalTestServices } from "../../support/optional-test-services.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
) as ExecutionId;
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1");
const actor = parse(Actor)("user:test");
const principal = parse(Principal)("worker:a");

const waitTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c1",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "wait for a manual wake",
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

const capability = Layer.succeed(ModelCapabilityPort, {
  resolve: () =>
    Effect.succeed({
      modelRef: "model-a",
      family: "f",
      contextWindow: 8000,
      outputCeiling: 512,
      toolProtocol: "json",
    }),
});
const skills = Layer.succeed(SkillRegistry, {
  available: () => Effect.succeed([]),
  load: () => Effect.die("x"),
});
const tools = Layer.succeed(ToolCatalogPort, {
  visibleRefs: () => Effect.succeed([]),
  resolveForModel: () => Effect.die("no tools in test"),
});

const makeApp = () => {
  const base = layer({ filename: ":memory:" });
  const infra = Layer.mergeAll(
    base,
    ClockLive,
    RuntimeClockLive,
    IdGeneratorLive,
  );
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const repo = Layer.provide(ExecutionRepositoryLive, infra);
  const fence = Layer.provide(FenceStopCheckLive, Layer.merge(infra, repo));
  const provider = FakeProviderLive({ turns: [waitTurn] });
  const providerRuntime = Layer.provide(
    ProviderRuntimeLive(),
    Layer.mergeAll(
      provider,
      Layer.provide(ProviderTurnStoreLive, infra),
      Layer.provide(TransactionPortLive, infra),
      FixedSecretStoreLive(),
      infra,
    ),
  );
  const controlRegistry = makeControlToolRegistry();
  const controlToolCatalog = Layer.succeed(ControlToolCatalogPort, {
    visibleDefinitions: controlRegistry.visibleDefinitions,
  });
  const modelContext = Layer.provide(
    ModelContextLive,
    Layer.mergeAll(capability, skills, tools, controlToolCatalog),
  );
  const repos = Layer.mergeAll(
    Layer.provide(TransactionPortLive, infra),
    NoHoldWorkReadmissionGateStoreLive,
    Layer.provide(CommandStoreLive, infra),
    journal,
    makeP41OptionalTestServices(Layer.merge(infra, journal)),
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(HumanMessageStoreLive, infra),
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(WorkRepositoryLive, infra),
    Layer.provide(VerificationRepositoryLive, infra),
    Layer.provide(AcceptanceRepositoryLive, infra),
    Layer.provide(FormationProposalStoreLive, infra),
    Layer.provide(FormationFulfillmentStoreLive, infra),
    Layer.provide(WorkWaitStoreLive, infra),
    Layer.provide(AgentExecutionStateStoreLive, infra),
    Layer.provide(ProviderTurnStoreLive, infra),
    repo,
    Layer.provide(LeaseServiceLive, Layer.merge(infra, repo)),
  );
  const controlBasisResolver = Layer.provide(
    ControlBasisResolverLive,
    Layer.mergeAll(
      infra,
      Layer.provide(TransactionPortLive, infra),
      Layer.provide(ProjectRepositoryLive, infra),
      Layer.provide(WorkspaceRepositoryLive, infra),
      Layer.provide(WorkRepositoryLive, infra),
      Layer.provide(EnvironmentRevisionStoreLive, infra),
    ),
  );
  const turnProfiles = Layer.provide(
    TurnProfileResolverLive,
    Layer.mergeAll(tools, controlToolCatalog, repos, infra),
  );
  const modelDecision = Layer.provide(
    ModelDecisionServiceLive(),
    Layer.mergeAll(
      modelContext,
      providerRuntime,
      capability,
      controlBasisResolver,
      turnProfiles,
      repos,
      infra,
      Layer.provide(ConversationCheckpointStoreLive, infra),
      BlobStorePortLive,
      Layer.provide(ConversationResponseJobStoreLive, infra),
      Layer.provide(ConversationAttemptStoreLive, infra),
      Layer.provide(ExecutionRepositoryLive, infra),
      Layer.provide(
        RecoveryAttentionFactStoreLive,
        Layer.mergeAll(infra, journal),
      ),
      Layer.provide(LocalPlanStoreLive, infra),
      Layer.provide(DecisionRequestStoreLive, infra),
      Layer.provide(WorkspaceKnowledgePortLive, Layer.mergeAll(infra, repos)),
      Layer.provide(WorkspacePlacementPortLive, Layer.mergeAll(infra, repos)),
    ),
  );
  const driver = Layer.provide(
    AgentLoopDriverLive({ controlRegistry }),
    Layer.mergeAll(
      modelDecision,
      repos,
      infra,
      // E06: the driver Layer now requires these typed services.
      Layer.provide(InboxProjectionStoreLive, infra),
      Layer.provide(
        InputPromotionServiceLive,
        Layer.mergeAll(
          infra,
          Layer.provide(TransactionPortLive, infra),
          Layer.provide(SessionRepositoryLive, infra),
          Layer.provide(InboxProjectionStoreLive, infra),
          Layer.provide(ExecutionRepositoryLive, infra),
        ),
      ),
      Layer.provide(ConversationCheckpointStoreLive, infra),
      BlobStorePortLive,
      Layer.provide(ConversationResponseJobStoreLive, infra),
      Layer.provide(ConversationAttemptStoreLive, infra),
      Layer.provide(ExecutionRepositoryLive, infra),
      Layer.provide(ToolInvocationStoreLive, infra),
      Layer.provide(RecoveryEvidenceStoreLive, infra),
      Layer.provide(LocalPlanStoreLive, infra),
      Layer.provide(DecisionRequestStoreLive, infra),
      Layer.provide(
        WorkspaceKnowledgePortLive,
        Layer.mergeAll(
          infra,
          Layer.provide(TransactionPortLive, infra),
          Layer.provide(WorkRepositoryLive, infra),
          Layer.provide(VerificationRepositoryLive, infra),
          Layer.provide(AcceptanceRepositoryLive, infra),
          Layer.provide(FormationProposalStoreLive, infra),
          Layer.provide(FormationFulfillmentStoreLive, infra),
          Layer.provide(WorkspaceRepositoryLive, infra),
        ),
      ),
      Layer.provide(
        WorkspacePlacementPortLive,
        Layer.mergeAll(
          infra,
          Layer.provide(TransactionPortLive, infra),
          Layer.provide(WorkRepositoryLive, infra),
          Layer.provide(VerificationRepositoryLive, infra),
          Layer.provide(AcceptanceRepositoryLive, infra),
          Layer.provide(FormationProposalStoreLive, infra),
          Layer.provide(FormationFulfillmentStoreLive, infra),
          Layer.provide(WorkspaceRepositoryLive, infra),
        ),
      ),
    ),
  );
  const all = Layer.mergeAll(
    infra,
    repos,
    fence,
    NoPendingControlApprovalStoreLive,
    NoPendingExecutableApprovalStoreLive,
    provider,
    providerRuntime,
    modelContext,
    driver,
    WorkerDispatchPortLive,
    RuntimeSafetyGateLive(),
    capability,
    skills,
    tools,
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
      yield* ensureLegacyProjectResourceSourceFixture();
      yield* sql.unsafe(
        "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
        [sessionId, "WorkspacePrimary", workspaceId, 0, "t"],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
          workId,
          "{}",
          0,
          0,
          "Active",
          "t",
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
          workId,
          projectId,
          workspaceId,
          "I0 integration work",
          "exercise Wait route",
          "[]",
          "wait route settled",
          "{}",
          "{}",
          "Open",
          0,
          "t",
          "t",
        ],
      );
    }),
  );
});

const admitPayload: AdmitExecutionPayload = {
  _tag: "WorkspaceMain",
  executionId,
  workspaceId,
  episode: {
    _tag: "WorkEpisode",
    workId,
    targetWorkRevision: 0 as never,
  },
};

const run = <A>(
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
  program: Effect.Effect<A, any, any>,
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
  app: Layer.Layer<any, any, any>,
) =>
  Effect.runPromise(
    // biome-ignore lint/suspicious/noExplicitAny: test helper erases framework types
    Effect.provide(program, app) as Effect.Effect<A, any, never>,
  );

describe("I0 integration — Wait control route + P2 settle pipeline", () => {
  it("admits, leases, routes Wait, and durably registers WorkWait", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* runMigrations(P26_MIGRATIONS);
      yield* seed;
      const gateway = yield* CommandGateway;
      const admitId = parse(CommandId)(
        "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
      );
      const authority: VerifiedRuntimeCommandAuthority = {
        _tag: "AdmitExecutionAuthority",
        submissionOrigin: "System",
        principal,
        commandId: admitId,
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
          commandId: admitId,
          projectId,
          actor,
          issuedAt: "t",
          payload: admitPayload,
        },
        { _tag: "System", principal, causationRef: "c" },
        authority,
      );
      const settlement = yield* runExecution(
        executionId,
        { _tag: "WorkSelected" },
        principal,
      );
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{
        settlement_kind: string | null;
        settlement_json: string | null;
      }>(
        "SELECT settlement_kind, settlement_json FROM executions WHERE execution_id = ?",
        [executionId],
      );
      const providerTurns = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM provider_turns",
      );
      const events = yield* sql.unsafe<{ event_type: string }>(
        "SELECT event_type FROM domain_events WHERE event_type = 'ExecutionSettled'",
      );
      const waits = yield* sql.unsafe<{ conditions_json: string }>(
        "SELECT conditions_json FROM work_waits WHERE work_id = ?",
        [workId],
      );
      return {
        settlement,
        rows,
        waits,
        turns: Number(providerTurns[0]?.count ?? 0),
        settledEvents: events.length,
      };
    });
    const r = await run(program, app);
    expect((r as { settlement: { _tag: string } }).settlement._tag).toBe(
      "Completed",
    );
    const rows = (
      r as {
        rows: ReadonlyArray<{
          settlement_kind: string | null;
          settlement_json: string | null;
        }>;
      }
    ).rows;
    expect(rows[0]?.settlement_kind).toBe("Completed");
    expect(rows[0]?.settlement_json).toContain("Yielded");
    expect(
      (r as { waits: ReadonlyArray<{ conditions_json: string }> }).waits,
    ).toHaveLength(1);
    expect(
      (r as { waits: ReadonlyArray<{ conditions_json: string }> }).waits[0]
        ?.conditions_json,
    ).toContain("Manual");
    expect((r as { turns: number }).turns).toBeGreaterThanOrEqual(1);
    expect((r as { settledEvents: number }).settledEvents).toBe(1);
  });
});
