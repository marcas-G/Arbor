import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  runMigrations,
  splitStatements,
  V8_MIGRATIONS,
  V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,
} from "../../../adapters/persistence-sqlite/src/index.js";
import type {
  ExecutionSettlement,
  ProjectId,
  WorkId,
  WorkspaceId,
} from "../../../packages/domain/dist/index.js";
import { TransactionPort } from "../../../packages/ports/src/index.js";
import type { TransactionScope } from "../../../packages/ports/src/session.js";
import { ensureLegacyProjectResourceSourceFixture } from "../legacy-project-resource-source.js";
import { p10Project } from "./app.js";

// --- canonical-row seeding (SQL) ---

const RESPONSIBILITY = JSON.stringify({
  purpose: "p10",
  ownedResponsibilities: [],
  obligations: [],
  includes: [],
  excludes: [],
  interfaces: [],
});
const BOUNDARY = JSON.stringify({
  basisResponsibilityRevision: 0,
  addresses: [],
});
const MISSION = JSON.stringify({
  goal: "g",
  criteria: [
    {
      criterionId: "fixture-support-criterion",
      requirement: "fixture criterion passes",
      required: true,
    },
  ],
  riskRequirements: [],
});

export interface WorkspaceSeed {
  readonly workspaceId: WorkspaceId;
  readonly parentWorkspaceId: WorkspaceId | null;
  readonly name: string;
  readonly lifecycle?: "Active" | "Retired";
}

export const insertProjectRootRow = (
  rootWorkspaceId: WorkspaceId,
  projectId: ProjectId,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      [
        projectId,
        "p10",
        rootWorkspaceId,
        "{}",
        0,
        "{}",
        "local",
        "Open",
        0,
        "t0",
        "t0",
      ],
    );
    yield* ensureLegacyProjectResourceSourceFixture();
  });

export const insertSessionRow = (
  sessionId: string,
  workspaceId: WorkspaceId | null,
  executionId: string | null,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,?,?,?)",
      [
        sessionId,
        workspaceId !== null ? "WorkspacePrimary" : "ExecutionScoped",
        workspaceId,
        executionId,
        0,
        "t0",
      ],
    );
  });

export const insertWorkspaceRow = (
  seed: WorkspaceSeed,
  projectId: ProjectId,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        seed.workspaceId,
        projectId,
        seed.parentWorkspaceId,
        seed.name,
        RESPONSIBILITY,
        0,
        BOUNDARY,
        0,
        JSON.stringify({
          _tag: "ResponsibilityBound",
          workspaceId: seed.workspaceId,
        }),
        `ses:${seed.workspaceId}`,
        null,
        "{}",
        0,
        0,
        seed.lifecycle ?? "Active",
        "t0",
        "t0",
      ],
    );
    yield* insertSessionRow(`ses:${seed.workspaceId}`, seed.workspaceId, null);
  });

export interface WorkSeed {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly objective: string;
  readonly lifecycle?: "Open" | "Completed" | "Cancelled";
  readonly revision?: number;
}

export const insertWorkRow = (
  seed: WorkSeed,
  projectId: ProjectId,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        seed.workId,
        projectId,
        seed.workspaceId,
        seed.objective,
        "p10",
        "[]",
        "green",
        MISSION,
        JSON.stringify({ predecessorWorkId: null, reason: "seed" }),
        seed.lifecycle ?? "Open",
        seed.revision ?? 0,
        "t0",
        "t0",
      ],
    );
  });

export const setCurrentWork = (
  workspaceId: WorkspaceId,
  workId: WorkId,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "UPDATE workspaces SET current_work_id = ? WHERE workspace_id = ?",
      [workId, workspaceId],
    );
  });

export interface ExecutionSeed {
  readonly executionId: string;
  readonly workspaceId: WorkspaceId;
  readonly focusWorkId?: WorkId | null;
  readonly settlement?: ExecutionSettlement | null;
  readonly settledAt?: string | null;
}

export const insertExecutionRow = (
  seed: ExecutionSeed,
  projectId: ProjectId,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* insertSessionRow(
      `ses:exec:${seed.executionId}`,
      null,
      seed.executionId,
    );
    yield* sql.unsafe(
      "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, focus_kind, focus_work_id, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?, 'workspace', ?, ?, ?, null, null, ?, 't0', null, ?, ?, ?)",
      [
        seed.executionId,
        projectId,
        seed.workspaceId,
        seed.focusWorkId === null || seed.focusWorkId === undefined
          ? "coordination"
          : "work",
        seed.focusWorkId ?? null,
        `ses:exec:${seed.executionId}`,
        seed.settlement?._tag ?? null,
        seed.settlement === null || seed.settlement === undefined
          ? null
          : JSON.stringify(seed.settlement),
        seed.settledAt ?? null,
      ],
    );
    if (seed.focusWorkId !== null && seed.focusWorkId !== undefined) {
      const workRows = yield* sql.unsafe<{ readonly revision: number }>(
        "SELECT revision FROM works WHERE work_id = ? AND project_id = ? AND workspace_id = ?",
        [seed.focusWorkId, projectId, seed.workspaceId],
      );
      const revision = workRows[0]?.revision;
      if (revision !== undefined) {
        yield* sql.unsafe(
          `INSERT INTO agent_execution_state (
             execution_id, focus_json, episode_json, wake_reason,
             current_mode, active_skill_refs_json, turn_no,
             recent_directive_refs_json, recent_action_fingerprints_json,
             updated_at
           ) VALUES (?, ?, ?, 'Seed', NULL, '[]', 0, '[]', '[]', 't0')`,
          [
            seed.executionId,
            JSON.stringify({ _tag: "Work", workId: seed.focusWorkId }),
            JSON.stringify({
              _tag: "WorkEpisode",
              workId: seed.focusWorkId,
              targetWorkRevision: Number(revision),
            }),
          ],
        );
      }
    }
  });

export const insertEventRow = (input: {
  readonly eventId: string;
  readonly projectId: ProjectId;
  readonly eventType: string;
  readonly aggregateRef?: string;
  readonly payload: unknown;
  readonly occurredAt: string;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ last_sequence: number }>(
      "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES (?, 1) ON CONFLICT(project_id) DO UPDATE SET last_sequence = last_sequence + 1 RETURNING last_sequence",
      [input.projectId],
    );
    const sequence = Number(rows[0]?.last_sequence ?? 1);
    yield* sql.unsafe(
      "INSERT INTO domain_events (event_id, project_id, sequence, event_type, event_version, occurred_at, aggregate_ref, actor, caused_by_command_id, caused_by_event_id, correlation_ref, payload_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        input.eventId,
        input.projectId,
        sequence,
        input.eventType,
        1,
        input.occurredAt,
        input.aggregateRef ?? input.eventType,
        "user:gov",
        null,
        null,
        null,
        JSON.stringify(input.payload),
      ],
    );
  });

export const insertVerificationRow = (input: {
  readonly verificationId: string;
  readonly workId: WorkId;
  readonly targetWorkRevision: number;
  readonly ownerWorkspaceId: WorkspaceId;
  readonly executionIds: ReadonlyArray<string>;
  readonly state?: "Open" | "Concluded";
  readonly verdict?: "Pass" | "Fail" | "Unknown";
  readonly conclusionReason?: "Orphaned" | null;
  readonly summaryRef?: string | null;
  readonly snapshotStatus?:
    | "Pending"
    | "Available"
    | "NotApplicableOrphaned"
    | "UnavailableLegacy";
  readonly criteriaResults?: ReadonlyArray<{
    readonly criterionId: string;
    readonly requirement: string;
    readonly required: boolean;
    readonly verdict: "Pass" | "Fail" | "Unknown";
    readonly evidenceRefs: ReadonlyArray<string>;
  }> | null;
  readonly criteria?: ReadonlyArray<{
    readonly criterionId: string;
    readonly requirement: string;
    readonly required: boolean;
  }>;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const mission = JSON.parse(MISSION) as {
      goal: string;
      criteria: unknown[];
      riskRequirements: string[];
    };
    const state = input.state ?? "Open";
    const snapshotStatus =
      input.snapshotStatus ??
      (state === "Open" ? "Pending" : "UnavailableLegacy");
    const summaryRef =
      input.summaryRef ??
      (snapshotStatus === "Available" ||
      snapshotStatus === "NotApplicableOrphaned"
        ? "sha256:fixture-support-summary"
        : null);
    yield* sql.unsafe(
      "INSERT INTO verifications (verification_id, project_id, work_id, target_work_revision, owner_workspace_id, mission_snapshot, target_deliverables, target_artifact_versions, target_environment_revision, environment_snapshot_ref, verification_execution_ids, state, verdict, conclusion_reason, summary_ref, criteria_results, snapshot_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        input.verificationId,
        p10Project,
        input.workId,
        input.targetWorkRevision,
        input.ownerWorkspaceId,
        JSON.stringify({
          ...mission,
          criteria: input.criteria ?? mission.criteria,
        }),
        "[]",
        "[]",
        null,
        null,
        JSON.stringify(input.executionIds),
        state,
        input.verdict ?? null,
        input.conclusionReason ?? null,
        summaryRef,
        input.criteriaResults === undefined || input.criteriaResults === null
          ? null
          : JSON.stringify(input.criteriaResults),
        snapshotStatus,
        "t0",
        "t0",
      ],
    );
  });

export const insertDependencyRow = (input: {
  readonly dependencyId: string;
  readonly consumerWorkId: WorkId;
  readonly producerWorkspaceId: WorkspaceId;
  readonly state?: "Unsatisfied" | "Satisfied" | "Withdrawn" | "Unfulfillable";
  readonly revision?: number;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO dependencies (dependency_id, project_id, consumer_work_id, producer_binding, expected_deliverable, revision, state, satisfied_by_deliverable_id, satisfied_at_dependency_revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      [
        input.dependencyId,
        p10Project,
        input.consumerWorkId,
        JSON.stringify({
          _tag: "WorkspaceBound",
          workspaceId: input.producerWorkspaceId,
        }),
        JSON.stringify({ kind: "report", requiredArtifactRoles: ["summary"] }),
        input.revision ?? 0,
        input.state ?? "Unsatisfied",
        null,
        null,
        "t0",
        "t0",
      ],
    );
  });

export const insertWaitRow = (
  workId: WorkId,
  conditions: ReadonlyArray<unknown>,
): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO work_waits (work_id, wait_mode, conditions_json, registered_at, updated_at) VALUES (?,?,?,?,?)",
      [workId, "Any", JSON.stringify(conditions), "t0", "t0"],
    );
  });

export const insertSessionEntryRow = (input: {
  readonly sessionId: string;
  readonly entryKind:
    | "Input"
    | "ModelOutput"
    | "Observation"
    | "CheckpointReference"
    | "ContextUpdate";
  readonly payload: unknown;
  readonly createdAt: string;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO session_entries (session_id, sequence, entry_kind, payload_json, created_at) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, ?)",
      [
        input.sessionId,
        input.sessionId,
        input.entryKind,
        JSON.stringify(input.payload),
        input.createdAt,
      ],
    );
  });

export const insertProviderTurnRow = (input: {
  readonly providerTurnId: string;
  readonly executionId: string;
  readonly sessionId: string;
  readonly usage: unknown;
  readonly settledAt: string | null;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO provider_turns (provider_turn_id, execution_id, session_id, context_epoch, model_ref, output_contract_ref, manifest_id, started_at, settled_at, finish_reason, usage_json, created_at) VALUES (?,?,?,0,'m','c',?,?,?,?,?,?)",
      [
        input.providerTurnId,
        input.executionId,
        input.sessionId,
        `man:${input.providerTurnId}`,
        input.settledAt ?? "t0",
        input.settledAt,
        input.settledAt === null ? null : "Stop",
        input.settledAt === null ? null : JSON.stringify(input.usage),
        input.settledAt ?? "t0",
      ],
    );
  });

export const insertMessageRow = (input: {
  readonly messageId: string;
  readonly senderWorkspaceId: WorkspaceId;
  readonly recipientWorkspaceId: WorkspaceId;
  readonly kind: string;
  readonly bodyRef: string;
  readonly correlationId?: string | null;
  readonly sentAt: string;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO messages (message_id, sender_workspace_id, recipient_workspace_id, kind, body_ref, correlation_id, causation_id, sent_at) VALUES (?,?,?,?,?,?,NULL,?)",
      [
        input.messageId,
        input.senderWorkspaceId,
        input.recipientWorkspaceId,
        input.kind,
        input.bodyRef,
        input.correlationId ?? null,
        input.sentAt,
      ],
    );
  });

export const insertInboxRow = (input: {
  readonly workspaceId: WorkspaceId;
  readonly entryKey: string;
  readonly kind: string;
  readonly summary: string;
  readonly correlationId?: string | null;
  readonly admittedAt: string;
  readonly consumedAt?: string | null;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO inbox_entries (workspace_id, entry_key, kind, summary, correlation_id, admitted_at, consumed_at) VALUES (?,?,?,?,?,?,?)",
      [
        input.workspaceId,
        input.entryKey,
        input.kind,
        input.summary,
        input.correlationId ?? null,
        input.admittedAt,
        input.consumedAt ?? null,
      ],
    );
  });

export const insertEvidenceRow = (input: {
  readonly evidenceId: string;
  readonly verificationId: string;
  readonly criterionId: string;
  readonly kind: string;
  readonly recordedByExecutionId: string;
  readonly recordedAt: string;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO verification_evidence (evidence_id, verification_id, criterion_id, kind, artifact_ref, observed_environment_revision, recorded_by_execution_id, recorded_at) VALUES (?,?,?,?,NULL,NULL,?,?)",
      [
        input.evidenceId,
        input.verificationId,
        input.criterionId,
        input.kind,
        input.recordedByExecutionId,
        input.recordedAt,
      ],
    );
  });

export const insertAcceptanceRow = (input: {
  readonly acceptanceId: string;
  readonly workId: WorkId;
  readonly targetWorkRevision: number;
  readonly verificationId: string;
  readonly actor: string;
  readonly acceptedAt: string;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO work_acceptances (acceptance_id, project_id, work_id, target_work_revision, verification_id, actor, accepted_at) VALUES (?,?,?,?,?,?,?)",
      [
        input.acceptanceId,
        p10Project,
        input.workId,
        input.targetWorkRevision,
        input.verificationId,
        input.actor,
        input.acceptedAt,
      ],
    );
  });

export const insertProposalRow = (input: {
  readonly proposalId: string;
  readonly parentWorkspaceId: WorkspaceId;
  readonly revision?: number;
}): Effect.Effect<void, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO formation_proposals (proposal_id, parent_workspace_id, proposal_json, revision, state, created_at, updated_at) VALUES (?,?,?,?, 'Pending', 't0', 't0')",
      [input.proposalId, input.parentWorkspaceId, "{}", input.revision ?? 1],
    );
  });

/** Migrations first. */
export const migrate = Effect.gen(function* () {
  yield* runMigrations(V8_MIGRATIONS);
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "ALTER TABLE verifications ADD COLUMN summary_ref TEXT",
      );
      for (const statement of splitStatements(
        V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION.sql,
      )) {
        yield* sql.unsafe(statement);
      }
    }),
  );
  const columns = yield* sql.unsafe<{ readonly name: string }>(
    "PRAGMA table_info(agent_execution_state)",
  );
  if (!columns.some((column) => column.name === "episode_json")) {
    yield* sql.unsafe(
      "ALTER TABLE agent_execution_state ADD COLUMN episode_json TEXT",
    );
  }
});

/** Deferred FKs (projects→workspaces, workspaces→works/sessions) require a
 * transaction around seeding. */
export const seedCanonical = <A>(
  program: Effect.Effect<A, unknown, SqlClient | TransactionScope>,
): Effect.Effect<A, unknown, SqlClient | TransactionPort> =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    return yield* tx.transact(program);
  });

/** Canonical-state digest for the zero-mutation snapshot assertions: every
 * table, every row, deterministic order. */
export const snapshotDatabase = (): Effect.Effect<string, unknown, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const tables = yield* sql.unsafe<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const parts: Array<string> = [];
    for (const table of tables) {
      const rows = yield* sql.unsafe<Record<string, unknown>>(
        `SELECT * FROM "${table.name}" ORDER BY rowid`,
      );
      parts.push(`${table.name}:${JSON.stringify(rows)}`);
    }
    return parts.join(";");
  });
