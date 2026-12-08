import { CommandGateway, semanticRequestFingerprint } from "@arbor/application";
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
  canonicalWorkContractJson,
  InboxProjectionStore,
  sha256Hex,
  TransactionPort,
  VerificationRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { ProductionDaemonService } from "../src/index.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

let schemaFactory: CurrentSchemaTestDatabaseFactory | undefined;
let activeDatabase: CurrentSchemaTestDatabase | undefined;

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000001");
const rootWsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000001");
const childWsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000002");
const rootSesId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000001");
const childSesId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000002");
const verifierSesId = parse(SessionId)(
  "ses_01950000-0000-7000-8000-000000000003",
);
const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000001");
const verId = parse(VerificationId)("ver_01950000-0000-7000-8000-000000000001");
const failedVerifierExeId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000001",
);
const otherVerifierExeId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000002",
);
const nonRetryableVerId = parse(VerificationId)(
  "ver_01950000-0000-7000-8000-000000000002",
);
const agentActor = parse(Actor)("workspace-agent:root");
const agentPrincipal = parse(Principal)("workspace-agent:root");
const systemPrincipal = parse(Principal)("system:daemon");

const missionJson = JSON.stringify({
  goal: "Verify child module",
  criteria: [{ criterionId: "c1", requirement: "Tests pass", required: true }],
  riskRequirements: [],
});

const seedOrphanScenario = (options: {
  readonly verificationId: VerificationId;
  readonly executionId: ExecutionId;
  readonly settlementReason: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            projectId,
            "p",
            rootWsId,
            "{}",
            0,
            "{}",
            "local",
            "Open",
            0,
            "2026-12-04T00:00:00.000Z",
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO environment_revisions (project_id, revision, updated_at) VALUES (?,?,?)",
          [projectId, "1", "2026-12-04T00:00:00.000Z"],
        );
        yield* sql.unsafe(
          "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
          [
            rootSesId,
            "WorkspacePrimary",
            rootWsId,
            0,
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            rootWsId,
            projectId,
            "root",
            "{}",
            0,
            "{}",
            0,
            JSON.stringify({
              _tag: "ResponsibilityBoundAgentBinding",
              workspaceId: rootWsId,
            }),
            rootSesId,
            null,
            "{}",
            0,
            0,
            "Active",
            "2026-12-04T00:00:00.000Z",
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
          [
            childSesId,
            "WorkspacePrimary",
            childWsId,
            0,
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            childWsId,
            projectId,
            rootWsId,
            "child",
            "{}",
            0,
            "{}",
            0,
            JSON.stringify({
              _tag: "ResponsibilityBoundAgentBinding",
              workspaceId: childWsId,
            }),
            childSesId,
            workId,
            "{}",
            0,
            0,
            "Active",
            "2026-12-04T00:00:00.000Z",
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            workId,
            projectId,
            childWsId,
            "Fix module",
            "Need pass",
            "[]",
            "Tests pass",
            missionJson,
            JSON.stringify({ predecessorWorkId: null, reason: "test" }),
            "Open",
            1,
            "2026-12-04T00:00:00.000Z",
            "2026-12-04T00:00:00.000Z",
          ],
        );
        const contractJson = canonicalWorkContractJson({
          objective: "Fix module",
          why: "Need pass",
          constraints: [],
          completionExpectation: "Tests pass",
          verificationMission: JSON.parse(missionJson),
        });
        yield* sql.unsafe(
          "INSERT INTO work_contract_revisions (work_id, work_revision, contract_json, contract_sha256, record_kind, source_command_id, actor, provenance_json, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)",
          [
            workId,
            1,
            contractJson,
            sha256Hex(contractJson),
            "Initial",
            null,
            null,
            null,
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,NULL,?,?,?)",
          [
            verifierSesId,
            "ExecutionScoped",
            options.executionId,
            0,
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?,?,?,NULL,?,?,?,NULL,?,?,?)",
          [
            options.executionId,
            projectId,
            "execution_bound",
            childWsId,
            "verify",
            verifierSesId,
            "2026-12-04T00:00:00.000Z",
            "Failed",
            JSON.stringify({
              _tag: "Failed",
              failure: {
                _tag: "ExecutionFailure",
                reason: options.settlementReason,
              },
            }),
            "2026-12-04T00:00:01.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO verifications (verification_id, project_id, work_id, target_work_revision, owner_workspace_id, mission_snapshot, target_deliverables, target_artifact_versions, target_environment_revision, environment_snapshot_ref, verification_execution_ids, state, verdict, conclusion_reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)",
          [
            options.verificationId,
            projectId,
            workId,
            1,
            childWsId,
            missionJson,
            "[]",
            "{}",
            "1",
            null,
            JSON.stringify([options.executionId]),
            "Open",
            "2026-12-04T00:00:00.000Z",
            "2026-12-04T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO verification_executions (verification_id, execution_id, bound_at) VALUES (?,?,?)",
          [
            options.verificationId,
            options.executionId,
            "2026-12-04T00:00:00.000Z",
          ],
        );
      }),
    );
  });

describe("live daemon recovery.sweep orphan verifier self-healing", () => {
  beforeAll(async () => {
    schemaFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-orphan-sweep-",
    });
  }, 120_000);

  afterEach(() => {
    const current = activeDatabase;
    activeDatabase = undefined;
    current?.cleanup();
  });

  afterAll(() => {
    const current = schemaFactory;
    schemaFactory = undefined;
    current?.cleanup();
  }, 120_000);

  it.effect(
    "recovers transient Failed verifier in recovery.sweep, spawns successor execution, suppresses false Parent Alert, and preserves ExecutionOrigin denial",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          if (schemaFactory === undefined) {
            throw new Error("Current schema test database factory missing.");
          }
          const created = schemaFactory.create();
          activeDatabase = created;
          return created;
        }),
        (database) =>
          Effect.gen(function* () {
            const app = buildTestSingleWorkspaceLayer({
              databaseFile: database.databaseFilename,
              projectId,
              principalRef: String(systemPrincipal),
            });
            const outcome = yield* Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  const daemon = yield* ProductionDaemonService;
                  const gateway = yield* CommandGateway;
                  const verifications = yield* VerificationRepository;
                  const inbox = yield* InboxProjectionStore;
                  const tx = yield* TransactionPort;
                  const sql = yield* SqlClient;

                  // Start daemon BEFORE seeding the orphan so recovery.startup
                  // has already run and does NOT mask recovery.sweep behavior.
                  yield* daemon.daemon.start;
                  yield* seedOrphanScenario({
                    verificationId: verId,
                    executionId: failedVerifierExeId,
                    settlementReason: "ProviderFailure:StreamInterrupted",
                  });

                  // Security invariant: agent ExecutionOrigin must still be rejected
                  const agentCmdId = parse(CommandId)(
                    "cmd_01950000-0000-7000-8000-000000000091",
                  );
                  const agentPayload = {
                    workId,
                    verificationId: verId,
                    expectedWorkRevision: 1,
                    summaryContent: "agent spoof",
                    successorVerificationId: parse(VerificationId)(
                      "ver_01950000-0000-7000-8000-000000000091",
                    ),
                    verifierExecutionId: parse(ExecutionId)(
                      "exe_01950000-0000-7000-8000-000000000091",
                    ),
                  };
                  const agentAttempt = yield* gateway.execute(
                    {
                      commandType: "RetryVerification",
                      commandId: agentCmdId,
                      projectId,
                      actor: agentActor,
                      issuedAt: "2026-12-04T00:00:05.000Z" as never,
                      payload: agentPayload,
                    },
                    {
                      _tag: "ExecutionOrigin",
                      principal: agentPrincipal,
                      executionId: failedVerifierExeId,
                      fencingGeneration: 0,
                      workerId: "w",
                      workerIncarnationId: "wi",
                    } as never,
                    {
                      _tag: "RetryVerificationAuthority",
                      principal: agentPrincipal,
                      commandId: agentCmdId,
                      semanticRequestFingerprint: semanticRequestFingerprint({
                        commandType: "RetryVerification",
                        projectId,
                        actor: agentActor,
                        schemaVersion: "1",
                        payload: agentPayload,
                      }),
                      projectId,
                      targetWorkspaceId: childWsId,
                      currentOwnerId: childWsId,
                      workId,
                      expectedWorkRevision: 1,
                      verificationId: verId,
                      settledVerifierExecutionIds: [failedVerifierExeId],
                    },
                  );

                  // Live sweep + consumer poll without daemon restart
                  yield* daemon.daemon.recoveryTick;
                  yield* daemon.daemon.pollConsumers;

                  const commandRows = yield* sql.unsafe<{
                    command_id: string;
                    resolution: string;
                    result_json: string | null;
                    terminal_error_json: string | null;
                  }>(
                    "SELECT command_id, resolution, result_json, terminal_error_json FROM commands",
                  );
                  const oldVer = yield* tx.transact(
                    verifications.findById(verId),
                  );
                  const allVerifs = yield* tx.transact(
                    verifications.listByWork(workId),
                  );
                  const successor = allVerifs.find(
                    (candidate) => candidate.verificationId !== verId,
                  );
                  const activeExecRows = yield* sql.unsafe<{
                    execution_id: string;
                    binding_kind: string;
                  }>(
                    "SELECT execution_id, binding_kind FROM executions WHERE settled_at IS NULL",
                  );
                  const rootInbox = yield* tx.transact(
                    inbox.listUnconsumed(rootWsId),
                  );
                  return {
                    agentAttempt,
                    commandRows,
                    oldVer: Option.getOrNull(oldVer),
                    successor,
                    activeExecRows,
                    rootInbox,
                  };
                }),
                app,
              ),
            );

            expect(
              outcome.commandRows.some((row) => row.resolution === "Committed"),
            ).toBe(true);
            expect(outcome.agentAttempt.resolution._tag).toBe(
              "TerminalRejected",
            );
            expect(outcome.oldVer?.state).toMatchObject({
              status: "Concluded",
              verdict: "Unknown",
              conclusionReason: "Orphaned",
            });
            expect(outcome.successor?.state.status).toBe("Open");
            expect(outcome.activeExecRows).toEqual([
              {
                execution_id: outcome.successor?.verificationExecutionIds[0],
                binding_kind: "execution_bound",
              },
            ]);
            expect(
              outcome.rootInbox.filter((e) =>
                e.entryKey.startsWith("w2w-alert:ver-unknown:"),
              ),
            ).toEqual([]);
          }),
        () => Effect.void,
      ),
    120_000,
  );

  it.effect(
    "does NOT auto-retry ProviderFailure:ProviderUnavailable verifier settlements in recovery.sweep",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          if (schemaFactory === undefined) {
            throw new Error("Current schema test database factory missing.");
          }
          const created = schemaFactory.create();
          activeDatabase = created;
          return created;
        }),
        (database) =>
          Effect.gen(function* () {
            const app = buildTestSingleWorkspaceLayer({
              databaseFile: database.databaseFilename,
              projectId,
              principalRef: String(systemPrincipal),
            });
            const outcome = yield* Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  const daemon = yield* ProductionDaemonService;
                  const verifications = yield* VerificationRepository;
                  const tx = yield* TransactionPort;

                  yield* daemon.daemon.start;
                  yield* seedOrphanScenario({
                    verificationId: nonRetryableVerId,
                    executionId: otherVerifierExeId,
                    settlementReason: "ProviderFailure:ProviderUnavailable",
                  });

                  yield* daemon.daemon.recoveryTick;
                  yield* daemon.daemon.pollConsumers;

                  const allVerifs = yield* tx.transact(
                    verifications.listByWork(workId),
                  );
                  return { allVerifs };
                }),
                app,
              ),
            );

            expect(outcome.allVerifs).toHaveLength(1);
            expect(outcome.allVerifs[0]?.state.status).toBe("Open");
          }),
        () => Effect.void,
      ),
    120_000,
  );
});
