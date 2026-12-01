import {
  CommandGateway,
  semanticRequestFingerprint,
  type VerifiedRuntimeCommandAuthority,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type CommandSubmissionContext,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type AdmitExecutionPayload,
  runExecution,
} from "@arbor/execution-runtime";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

export const ids = {
  project: "prj_018f2b3c-4d5e-7abc-8def-0123456789b2",
  workspace: "ws_018f2b3c-4d5e-7abc-8def-0123456789b2",
  session: "ses_018f2b3c-4d5e-7abc-8def-0123456789b2",
  execution: "exe_018f2b3c-4d5e-7abc-8def-0123456789b2",
  work: "wrk_018f2b3c-4d5e-7abc-8def-0123456789b2",
  command: "cmd_018f2b3c-4d5e-7abc-8def-0123456789b2",
} as const;

export const projectId = parse(ProjectId)(ids.project);
export const workspaceId = parse(WorkspaceId)(ids.workspace);
export const sessionId = parse(SessionId)(ids.session);
export const executionId = parse(ExecutionId)(ids.execution);
export const workId = parse(WorkId)(ids.work);
export const producerEvidenceWorkId = parse(WorkId)(
  "wrk_018f2b3c-4d5e-7abc-8def-0123456789b3",
);
export const dependencyId = "dep_018f2b3c-4d5e-7abc-8def-0123456789b2";
export const principal = parse(Principal)("worker:a");
export const actor = parse(Actor)("user:test");
export const context: CommandSubmissionContext = {
  _tag: "System",
  principal,
  causationRef: "c",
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
          "o",
          "w",
          "[]",
          "done",
          "{}",
          "{}",
          "Open",
          0,
          "t",
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO permission_grants (permission_grant_id, project_id, scope, issuer, lifetime, state, subject_kind, subject_ref, capability, target, valid_from, expires_at, revision) VALUES ('pgr_spawn_test',?,?,?,'PT24H','Active','WorkspaceAgent',?,'core.control.spawn-specialist',?,'2026-10-03T00:00:00.000Z','2026-10-04T00:00:00.000Z',0)",
        [
          projectId,
          `core.control.spawn-specialist@${workspaceId}`,
          "user:test",
          workspaceId,
          workspaceId,
        ],
      );
    }),
  );
  yield* ensureLegacyProjectResourceSourceFixture();
});

export const admitWorkExecution = Effect.gen(function* () {
  const gateway = yield* CommandGateway;
  const payload: AdmitExecutionPayload = {
    _tag: "WorkspaceMain",
    executionId,
    workspaceId,
    episode: {
      _tag: "WorkEpisode",
      workId,
      targetWorkRevision: 0 as never,
    },
  };
  const commandId = parse(CommandId)(ids.command);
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
      payload,
    }),
    projectId,
    commandKind: "AdmitExecution",
    workspaceId,
    bindingKind: "WorkspaceMain",
  };
  const receipt = yield* gateway.execute(
    {
      commandType: "AdmitExecution",
      commandId,
      projectId,
      actor,
      issuedAt: "t",
      payload,
    },
    context,
    authority,
  );
  expect(
    receipt.resolution._tag === "Committed" ||
      (receipt.resolution._tag === "TerminalRejected" &&
        receipt.resolution.error._tag === "ActiveExecutionConflict"),
  ).toBe(true);
});

export const runTurns = (
  _turns: ReadonlyArray<ReadonlyArray<unknown>>,
  options: {
    readonly withDependency?: boolean;
    readonly withAnyProducerEvidence?: boolean;
    readonly advanceWorkRevisionAfterAdmission?: boolean;
    readonly verificationStates?: ReadonlyArray<"Open" | "Concluded">;
  } = {},
) =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient;
    if (options.withDependency === true) {
      yield* sql.unsafe(
        "INSERT INTO dependencies (dependency_id, project_id, consumer_work_id, producer_binding, expected_deliverable, revision, state, satisfied_by_deliverable_id, satisfied_at_dependency_revision, created_at, updated_at) VALUES (?,?,?,?,?,0,'Unsatisfied',NULL,NULL,'t','t')",
        [
          dependencyId,
          projectId,
          workId,
          JSON.stringify({ _tag: "WorkspaceBound", workspaceId }),
          JSON.stringify({ kind: "report", requiredArtifactRoles: [] }),
        ],
      );
    }
    if (options.withAnyProducerEvidence === true) {
      yield* sql.unsafe(
        "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'Open',0,'t','t')",
        [
          producerEvidenceWorkId,
          projectId,
          workspaceId,
          "eligible AnyProducer source",
          "qualify the APW-1 positive path",
          "[]",
          "produce a matching deliverable",
          "{}",
          "{}",
        ],
      );
    }
    for (const [index, verificationState] of (
      options.verificationStates ?? []
    ).entries()) {
      yield* sql.unsafe(
        "INSERT INTO verifications (verification_id, project_id, work_id, target_work_revision, owner_workspace_id, mission_snapshot, target_deliverables, target_artifact_versions, target_environment_revision, environment_snapshot_ref, verification_execution_ids, state, verdict, conclusion_reason, created_at, updated_at, summary_ref, criteria_results, snapshot_status) VALUES (?,?,?,?,?,?,'[]','[]',NULL,NULL,'[]',?, ?,NULL,'t','t',?,NULL,?)",
        [
          `ver_018f2b3c-4d5e-7abc-8def-0123456789b${(index + 2).toString(16)}`,
          projectId,
          workId,
          0,
          workspaceId,
          JSON.stringify({
            goal: "wait source fixture",
            criteria: [
              {
                criterionId: "c1",
                requirement: "the source is exact-bound",
                required: true,
              },
            ],
            riskRequirements: [],
          }),
          verificationState,
          verificationState === "Concluded" ? "Fail" : null,
          verificationState === "Concluded" ? "blob:test-summary" : null,
          verificationState === "Open" ? "Pending" : "UnavailableLegacy",
        ],
      );
    }
    yield* admitWorkExecution;
    if (options.advanceWorkRevisionAfterAdmission === true) {
      yield* sql.unsafe("UPDATE works SET revision = 1 WHERE work_id = ?", [
        workId,
      ]);
    }
    const settlement = yield* runExecution(
      executionId,
      {
        _tag: "WorkSelected",
      },
      principal,
    );
    const work = yield* sql.unsafe<{ lifecycle: string; revision: number }>(
      "SELECT lifecycle, revision FROM works WHERE work_id = ?",
      [workId],
    );
    const assignedWorks = yield* sql.unsafe<{
      work_id: string;
      workspace_id: string;
      objective: string;
      provenance: string;
      verification_mission: string;
    }>(
      "SELECT work_id, workspace_id, objective, provenance, verification_mission FROM works WHERE work_id <> ? ORDER BY work_id",
      [workId],
    );
    const proposals = yield* sql.unsafe<{
      proposal_id: string;
      state: string;
      proposal_json: string;
    }>("SELECT proposal_id, state, proposal_json FROM formation_proposals");
    const dependencies = yield* sql.unsafe<{
      dependency_id: string;
      consumer_work_id: string;
      state: string;
    }>("SELECT dependency_id, consumer_work_id, state FROM dependencies");
    const specialists = yield* sql.unsafe<{
      execution_id: string;
      binding_kind: string;
      parent_execution_id: string | null;
      mission: string | null;
    }>(
      "SELECT execution_id, binding_kind, parent_execution_id, mission FROM executions WHERE execution_id <> ?",
      [executionId],
    );
    const workspaces = yield* sql.unsafe<{ workspace_id: string }>(
      "SELECT workspace_id FROM workspaces",
    );
    const inbox = yield* sql.unsafe<{
      entry_key: string;
      kind: string;
      consumed_at: string | null;
    }>(
      "SELECT entry_key, kind, consumed_at FROM inbox_entries ORDER BY entry_key",
    );
    const waits = yield* sql.unsafe<{
      work_id: string;
      conditions_json: string;
    }>("SELECT work_id, conditions_json FROM work_waits ORDER BY work_id");
    const loopActions = yield* sql.unsafe<{
      action_kind: string;
      logical_step_no: number;
      repair_attempt: number;
      action_index: number;
      state: string;
      disposition_json: string | null;
    }>(
      "SELECT action_kind, logical_step_no, repair_attempt, action_index, state, disposition_json FROM agent_loop_step_actions WHERE execution_id = ? ORDER BY logical_step_no, repair_attempt, action_index",
      [executionId],
    );
    return {
      settlement,
      work,
      assignedWorks,
      proposals,
      specialists,
      dependencies,
      workspaces,
      inbox,
      waits,
      loopActions,
    };
  });

export const claimCompletionTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c1",
    toolName: "claim_completion",
    argumentsJson: JSON.stringify({
      claim: "all acceptance criteria delivered and locally verified",
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

export const selfVerificationWaitTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "self-wait",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "wait for the current Work to be verified",
      waitSpec: {
        mode: "Any",
        conditions: [
          {
            _tag: "VerificationChanged",
            workId,
            targetWorkRevision: 0,
          },
        ],
      },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

export const oldRevisionSelfVerificationWaitTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "old-self-wait",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "wait for the same Work's older verification revision",
      waitSpec: {
        mode: "Any",
        conditions: [
          {
            _tag: "VerificationChanged",
            workId,
            targetWorkRevision: 1,
          },
        ],
      },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

export const manualWaitTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "manual-wait",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "wait for a human input",
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

export const mixedSelfVerificationAndDependencyWaitTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "mixed-self-wait",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "wait for either current verification or the existing dependency",
      waitSpec: {
        mode: "Any",
        conditions: [
          {
            _tag: "VerificationChanged",
            workId,
            targetWorkRevision: 0,
          },
          {
            _tag: "DependencyChanged",
            dependencyId,
            observedRevision: 0,
          },
          {
            _tag: "InboxAdvanced",
            workspaceId,
            observedSequence: 0,
          },
        ],
      },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

export const proposeChildTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c1",
    toolName: "propose_workspace",
    argumentsJson: JSON.stringify({
      name: "data-pipeline",
      rationale: "independent long-lived responsibility",
      responsibilityDraft: {
        purpose: "own the nightly pipeline",
        ownedResponsibilities: ["pipeline"],
      },
      resourceBoundaryDraft: {
        addresses: [{ _tag: "FileTree", path: "services/pipeline" }],
      },
    }),
  },
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c2",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "await human decision",
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "Stop" as const },
];

export const spawnSpecialistTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c1",
    toolName: "spawn_specialist",
    argumentsJson: JSON.stringify({
      mission: "profile the failing query",
      constraints: ["read-only"],
    }),
  },
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c2",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "await specialist result",
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "Stop" as const },
];

export const setupDatabaseApp = (
  databaseFile: string | undefined,
  turns: ReadonlyArray<ReadonlyArray<unknown>>,
) => {
  if (databaseFile === undefined)
    throw new Error("Schema 42 fixture is missing");
  return {
    app: buildTestSingleWorkspaceLayer({
      databaseFile,
      providerTurns: turns as never,
    }),
  };
};

export const declareDependencyTurn = [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c1",
    toolName: "declare_dependency",
    argumentsJson: JSON.stringify({
      producerBinding: { _tag: "AnyProducer" },
      expectedDeliverable: {
        kind: "build-report",
        requiredArtifactRoles: ["report"],
      },
    }),
  },
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c2",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason: "await deliverable",
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "Stop" as const },
];
