import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { ProductionFixture } from "./production-fixture.js";
import {
  type createFunctionalProject,
  functionalId,
  type makePublicClient,
  submitHumanMessage,
  waitForApproval,
  waitForPublic,
} from "./public-client.js";

export interface Probe {
  readonly tag: "AH10_PROBE";
  readonly role: "old" | "new";
  readonly boundary: string;
  readonly executionId: string;
  readonly fencingGeneration?: number;
  readonly providerTurnId?: string;
  readonly logicalActionId?: string;
  readonly actionKind?: string;
  readonly actionIndex?: number;
  readonly failureCode?: string;
  readonly recoveryProbe?: boolean;
  readonly stopRequested?: boolean;
  readonly factPresent?: boolean;
  readonly acquired?: boolean;
  readonly errorTag?: string;
  readonly stage?: string;
  readonly outcome?: "pass" | "blocked";
  readonly reason?: string;
  readonly unresolvedP4Effects?: number;
  readonly resolution?: string;
}

export interface Rows {
  readonly leases: Array<{
    execution_id: string;
    generation: number;
    expires_at: string;
  }>;
  readonly commands: Array<{
    command_id: string;
    resolution: string;
    result_json: string | null;
    terminal_error_json: string | null;
  }>;
  readonly decisions: Array<{
    decision_id: string;
    workspace_id: string;
    candidate_work_ids_json: string;
    state: "Pending" | "Submitted";
    selected_work_id: string | null;
    revision: number;
  }>;
  readonly executions: Array<{
    execution_id: string;
    project_id: string;
    workspace_id: string;
    episode_kind: string | null;
    episode_ref: string | null;
    settled_at: string | null;
    settlement_kind: string | null;
  }>;
  readonly steps: Array<{
    execution_id: string;
    logical_step_no: number;
    repair_attempt: number;
    provider_turn_id: string;
    manifest_id: string | null;
    state: string;
    revision: number;
    next_action_index: number;
    settlement_json: string | null;
  }>;
  readonly actions: Array<{
    execution_id: string;
    provider_turn_id: string;
    logical_step_no: number;
    repair_attempt: number;
    logical_action_id: string;
    action_index: number;
    observation_source_ref: string | null;
    call_ref: string;
    action_kind: string;
    state: string;
  }>;
  readonly workspaces: Array<{
    workspace_id: string;
    current_work_id: string | null;
    revision: number;
  }>;
  readonly works: Array<{
    work_id: string;
    workspace_id: string;
    objective: string;
    lifecycle: string;
    revision: number;
  }>;
  readonly attempts: Array<{
    provider_turn_id: string;
    attempt_no: number;
    outcome: string;
    settled_at: string | null;
  }>;
  readonly observations: Array<{ source_ref: string; payload_json: string }>;
  readonly events: Array<{
    event_type: string;
    aggregate_ref: string;
    payload_json: string;
  }>;
}

export interface BindingFact {
  readonly attention_fact_id: string;
  readonly event_id: string;
  readonly project_id: string;
  readonly execution_id: string;
  readonly workspace_id: string;
  readonly logical_step_no: number;
  readonly repair_attempt: number;
  readonly provider_turn_id: string;
  readonly logical_action_id: string;
  readonly failure_code: string;
  readonly first_detected_at: string;
}

export const fixtures: ProductionFixture[] = [];
export const retainedFixtures = new WeakSet<ProductionFixture>();
export const ah10Child = resolve("tests/functional/support/process-child.mjs");

export const readProjectFailureSnapshot = (
  databaseFile: string,
  projectId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const snapshot = {
      projectId,
      executions: db
        .prepare(
          `SELECT execution_id, project_id, workspace_id, episode_kind,
                  episode_ref, settled_at, settlement_kind
             FROM executions WHERE project_id = ? ORDER BY admitted_at`,
        )
        .all(projectId),
      steps: db
        .prepare(
          `SELECT s.execution_id, s.logical_step_no, s.repair_attempt,
                  s.provider_turn_id, s.manifest_id, s.state, s.revision,
                  s.next_action_index, s.settlement_json
             FROM agent_loop_steps s
             JOIN executions e ON e.execution_id = s.execution_id
            WHERE e.project_id = ?
            ORDER BY s.execution_id, s.logical_step_no, s.repair_attempt`,
        )
        .all(projectId),
      actions: db
        .prepare(
          `SELECT a.execution_id, s.provider_turn_id, a.logical_step_no,
                  a.repair_attempt, a.logical_action_id, a.action_index,
                  a.observation_source_ref, a.call_ref, a.action_kind, a.state
             FROM agent_loop_step_actions a
             JOIN agent_loop_steps s
               ON s.execution_id = a.execution_id
              AND s.logical_step_no = a.logical_step_no
              AND s.repair_attempt = a.repair_attempt
             JOIN executions e ON e.execution_id = a.execution_id
            WHERE e.project_id = ?
            ORDER BY a.execution_id, a.logical_step_no, a.repair_attempt,
                     a.action_index`,
        )
        .all(projectId),
      decisions: db
        .prepare(
          `SELECT d.decision_id, d.workspace_id, d.candidate_work_ids_json,
                  d.state, d.selected_work_id, d.revision
             FROM work_selection_decision_requests d
             JOIN workspaces w ON w.workspace_id = d.workspace_id
            WHERE w.project_id = ? ORDER BY d.created_at`,
        )
        .all(projectId),
      events: db
        .prepare(
          `SELECT event_id, project_id, sequence, event_type, aggregate_ref,
                  payload_json, occurred_at
             FROM domain_events WHERE project_id = ? ORDER BY sequence`,
        )
        .all(projectId),
    };
    db.exec("COMMIT");
    return snapshot;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original snapshot failure.
    }
    throw error;
  } finally {
    db.close();
  }
};

export const pushProbe = (events: Probe[], line: string) => {
  try {
    const event = JSON.parse(line) as Probe;
    if (event.tag === "AH10_PROBE") events.push(event);
  } catch {
    // Daemon output is retained by the fixture for failure diagnostics.
  }
};

export const releaseGate = (
  fixture: ProductionFixture,
  role: "old" | "new",
  gate: string,
) =>
  writeFileSync(
    resolve(fixture.directory, "ah10-gates", `${role}-${gate}.release`),
    "release",
  );

export const readRows = (databaseFile: string): Rows => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      leases: db
        .prepare(
          "SELECT execution_id, generation, expires_at FROM execution_leases ORDER BY execution_id",
        )
        .all() as Rows["leases"],
      commands: db
        .prepare(
          "SELECT command_id, resolution, result_json, terminal_error_json FROM commands ORDER BY created_at, command_id",
        )
        .all() as Rows["commands"],
      decisions: db
        .prepare(
          `SELECT decision_id, workspace_id, candidate_work_ids_json, state,
                  selected_work_id, revision
             FROM work_selection_decision_requests ORDER BY created_at`,
        )
        .all() as Rows["decisions"],
      executions: db
        .prepare(
          `SELECT execution_id, project_id, workspace_id, episode_kind,
                  episode_ref, settled_at, settlement_kind
             FROM executions ORDER BY admitted_at`,
        )
        .all() as Rows["executions"],
      steps: db
        .prepare(
          `SELECT execution_id, logical_step_no, repair_attempt, provider_turn_id,
                  manifest_id, state, revision, next_action_index, settlement_json
             FROM agent_loop_steps ORDER BY execution_id, logical_step_no, repair_attempt`,
        )
        .all() as Rows["steps"],
      actions: db
        .prepare(
          `SELECT a.execution_id, s.provider_turn_id, a.logical_step_no,
                  a.repair_attempt, a.logical_action_id, a.action_index,
                  a.observation_source_ref, a.call_ref, a.action_kind, a.state
             FROM agent_loop_step_actions a
             JOIN agent_loop_steps s
               ON s.execution_id = a.execution_id
              AND s.logical_step_no = a.logical_step_no
              AND s.repair_attempt = a.repair_attempt
            ORDER BY a.execution_id, a.logical_step_no, a.repair_attempt, a.action_index`,
        )
        .all() as Rows["actions"],
      workspaces: db
        .prepare(
          "SELECT workspace_id, current_work_id, revision FROM workspaces ORDER BY workspace_id",
        )
        .all() as Rows["workspaces"],
      works: db
        .prepare(
          "SELECT work_id, workspace_id, objective, lifecycle, revision FROM works ORDER BY created_at, work_id",
        )
        .all() as Rows["works"],
      attempts: db
        .prepare(
          "SELECT provider_turn_id, attempt_no, outcome, settled_at FROM provider_attempts ORDER BY provider_turn_id, attempt_no",
        )
        .all() as Rows["attempts"],
      observations: db
        .prepare(
          `SELECT source_ref, payload_json FROM session_entries
            WHERE source_kind = 'AgentLoopAction' AND entry_kind = 'Observation'
            ORDER BY sequence`,
        )
        .all() as Rows["observations"],
      events: db
        .prepare(
          `SELECT event_type, aggregate_ref, payload_json
             FROM domain_events ORDER BY sequence`,
        )
        .all() as Rows["events"],
    };
  } finally {
    db.close();
  }
};

export const readBindingFacts = (
  databaseFile: string,
  executionId: string,
): BindingFact[] => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT attention_fact_id, event_id, project_id, execution_id,
                workspace_id, logical_step_no, repair_attempt, provider_turn_id,
                logical_action_id, failure_code, first_detected_at
           FROM submitted_decision_binding_attention_facts
          WHERE execution_id = ? ORDER BY attention_fact_id`,
      )
      .all(executionId) as unknown as BindingFact[];
  } finally {
    db.close();
  }
};

export const availableTools = (call: {
  readonly tools: ReadonlyArray<{ function?: { name?: string } }>;
}) =>
  new Set(
    call.tools
      .map((tool) => tool.function?.name)
      .filter((name): name is string => name !== undefined),
  );

export const extractCandidateWorkIds = (messages: ReadonlyArray<unknown>) => {
  const serialized = JSON.stringify(messages);
  const candidateList = /candidateWorkIds[^[]*\[([^\]]+)\]/u.exec(serialized);
  if (candidateList?.[1] === undefined) return [];
  return [...candidateList[1].matchAll(/wrk_[0-9a-f-]{36}/gu)].map(
    (match) => match[0] as string,
  );
};

export const workAssignment = (label: string, marker: string) => ({
  objective: `${label} candidate for ${marker}`,
  why: "create multiple runnable Works for Scheduler selection qualification",
  constraints: [],
  completionExpectation: `select this candidate for ${marker}`,
  verificationMission: {
    goal: `Verify selection candidate ${label} for ${marker}`,
    criteria: [
      {
        criterionId: `candidate-${label.toLowerCase()}`,
        requirement: `the Scheduler candidate ${label} can be selected`,
        required: true,
      },
    ],
    riskRequirements: [],
  },
  reason: "exercise exact DecisionEpisode selection across owner generations",
});

export const schedulerSelectionWork = (marker: string) => ({
  objective: `Stage Scheduler selection candidates for ${marker}.`,
  why: "create one waiting current Work and two runnable alternatives",
  constraints: [],
  completionExpectation:
    "Scheduler admits a DecisionEpisode for two runnable Works",
  verificationMission: {
    goal: `Verify Scheduler selection setup for ${marker}`,
    criteria: [
      {
        criterionId: "decision-episode-created",
        requirement:
          "two runnable alternatives produce a persisted selection decision",
        required: true,
      },
    ],
    riskRequirements: [],
  },
  reason: "AH10 process fixture",
});

export const selectReceipt = (
  rows: Rows,
  workspaceId: string,
  workId: string,
  revision: number,
) =>
  rows.commands.filter((command) => {
    if (command.resolution !== "Committed" || command.result_json === null) {
      return false;
    }
    try {
      const result = JSON.parse(command.result_json) as {
        workspaceId?: string;
        workId?: string;
        revision?: number;
      };
      return (
        result.workspaceId === workspaceId &&
        result.workId === workId &&
        result.revision === revision
      );
    } catch {
      return false;
    }
  });

export const submitSchedulerWork = async (
  client: ReturnType<typeof makePublicClient>,
  project: Awaited<ReturnType<typeof createFunctionalProject>>,
  marker: string,
) => {
  const objective = `Stage Scheduler selection candidates for ${marker}.`;
  await submitHumanMessage(
    client,
    project,
    `Please create the Scheduler selection Work ${marker}.`,
  );
  const approval = await waitForApproval(client, project, marker);
  await client.command(project.projectId, "GrantPermission", {
    permissionGrantId: functionalId("pgr"),
    issuer: "user:local",
    subject: { _tag: "WorkspaceAgent", workspaceId: project.rootWorkspaceId },
    capability: "core.control.assign-work",
    target: project.rootWorkspaceId,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  await client.command(project.projectId, "ResolveControlApproval", {
    approvalId: approval.approvalId,
    expectedRevision: approval.revision,
    decision: "Approve",
    reason: "P41 Scheduler Work seed approval",
  });
  const currentWork = await waitForPublic(
    () =>
      client.view<{
        workId?: string;
        objective?: string;
        revision: number;
        status: string;
      } | null>("current-work", {
        workspaceId: project.rootWorkspaceId,
      }),
    (work) => work?.workId !== undefined && work.objective === objective,
  );
  if (currentWork?.workId === undefined) {
    throw new Error("public Scheduler Work was not admitted");
  }
  expect(currentWork).toMatchObject({ objective, revision: 0, status: "Open" });
  return currentWork.workId;
};
