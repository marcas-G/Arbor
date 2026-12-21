import { DatabaseSync } from "node:sqlite";
import {
  AuthorityResolverPort,
  CommandGateway,
  decodeExternalCommand,
  semanticRequestFingerprint,
} from "@arbor/application";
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
} from "@arbor/domain";
import {
  ActionApprovalStore,
  ControlApprovalStore,
  DomainEventJournal,
  TransactionPort,
  WorkspacePermissionStore,
} from "@arbor/ports";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  type Schema42TestDatabase,
} from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/index.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";

const projectId = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000801");
const workspaceId = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000802",
);
const sessionId = parse(SessionId)("ses_01960000-0000-7000-8000-000000000803");
const workId = parse(WorkId)("wrk_01960000-0000-7000-8000-000000000805");
const executionId = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000804",
);
const humanPrincipal = parse(Principal)("user:local");
const humanActor = parse(Actor)("user:local");
const agentPrincipal = parse(Principal)("workspace-agent:root");
const NOW = "2026-12-20T12:00:00.000Z";
const EXPIRES = "2099-12-20T12:05:00.000Z";
const REMEMBER_UNTIL = "2099-12-20T20:00:00.000Z";

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;
let dbFixture: Schema42TestDatabase;

const seedProjectWorkspaceAndActiveExecution = (databaseFilename: string) => {
  const db = new DatabaseSync(databaseFilename);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN");
    db.prepare(
      `INSERT INTO projects (
         project_id, name, root_workspace_id, project_policy,
         project_policy_revision, default_configuration, environment_ref,
         lifecycle, revision, created_at, updated_at
       ) VALUES (?, ?, ?, '{}', 0, '{}', 'env:local', 'Open', 0, ?, ?)`,
    ).run(projectId, "ResolveApproval E2E", workspaceId, NOW, NOW);

    db.prepare(
      `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
       VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
    ).run(sessionId, workspaceId, NOW);

    db.prepare(
      `INSERT INTO workspaces (
         workspace_id, project_id, parent_workspace_id, name,
         responsibility_definition, responsibility_revision,
         resource_boundary, resource_boundary_revision,
         agent_binding, primary_session_id, current_work_id,
         workspace_policy, workspace_policy_revision, revision, lifecycle,
         created_at, updated_at
       ) VALUES (?, ?, NULL, 'Root', '{}', 0, '{"basisResponsibilityRevision":0,"addresses":[]}', 0,
                 ?, ?, NULL, '{}', 0, 0, 'Active', ?, ?)`,
    ).run(
      workspaceId,
      projectId,
      JSON.stringify({
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId,
      }),
      sessionId,
      NOW,
      NOW,
    );

    db.prepare(
      `INSERT INTO works (
         work_id, project_id, workspace_id, objective, why,
         constraints, completion_expectation, verification_mission,
         provenance, revision, lifecycle, created_at, updated_at
       ) VALUES (?, ?, ?, 'obj', 'why', '[]', 'done',
                 '{"goal":"g","criteria":[],"riskRequirements":[]}',
                 '{"predecessorWorkId":null,"reason":"root"}', 0, 'Open', ?, ?)`,
    ).run(workId, projectId, workspaceId, NOW, NOW);

    db.prepare(
      `INSERT INTO executions (
         execution_id, project_id, binding_kind, workspace_id, session_id,
         episode_kind, episode_ref, episode_revision, parent_execution_id,
         mission, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at
       ) VALUES (?, ?, 'workspace', ?, ?, 'WorkEpisode', ?, 0, NULL, NULL, ?, NULL, NULL, NULL, NULL)`,
    ).run(executionId, projectId, workspaceId, sessionId, workId, NOW);

    // Seed a proven Pending Executable (Command) approval + its matching inbox entry
    db.prepare(
      `INSERT INTO action_approvals (
         approval_id, route_kind, approval_kind, project_id, workspace_id, execution_id,
         subject_ref, stable_action_id, action_version, side_effect_semantics,
         action_digest, arguments_json, target_ref, target_resource_space_ids_json,
         control_basis_digest, state, revision, requested_at, expires_at,
         binding_proven, logical_step_no, repair_attempt, action_index,
         logical_action_id, call_ref, tool_invocation_id
       ) VALUES (
         'eap_e2e_1', 'Executable', 'Command', ?, ?, ?,
         ?, 'shell', '3', 'Reconcilable',
         'act_e2e_1', ?, '["filesystem"]', '["filesystem"]',
         'ctl_e2e_1', 'Pending', 0, ?, ?,
         1, 1, 0, 0, 'lac_e2e_1', 'call_e2e_1', 'tin_01960000-0000-7000-8000-000000000810'
       )`,
    ).run(
      projectId,
      workspaceId,
      executionId,
      String(humanActor),
      JSON.stringify({
        command: "pnpm test packages/domain",
        cwd: { mount: "workspace", path: "." },
      }),
      NOW,
      EXPIRES,
    );

    db.prepare(
      `INSERT INTO inbox_entries (
         workspace_id, entry_key, kind, summary, correlation_id, admitted_at, consumed_at, revision, updated_at
       ) VALUES (?, 'eap:eap_e2e_1:0', 'Governance', '{"kind":"ExecutableApproval"}', 'lac_e2e_1', ?, NULL, 1, ?)`,
    ).run(workspaceId, NOW, NOW);

    db.exec("COMMIT");
  } finally {
    db.close();
  }
};

describe("ResolveApproval end-to-end production composition", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory();
    dbFixture = factory.create();
    seedProjectWorkspaceAndActiveExecution(dbFixture.databaseFilename);
  }, 120_000);

  afterAll(() => {
    dbFixture?.cleanup();
    factory?.cleanup();
  });

  it("resolves Domain, Executable (Command), and Control (Scope) approvals through production loader, AuthorityResolver, and CommandGateway while denying non-humans", async () => {
    const governance = {
      authenticatedHumans: [humanPrincipal],
      directParentOf: [],
    };
    const appLayer = buildSingleWorkspaceLayer({
      databaseFile: dbFixture.databaseFilename,
      governance,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const actionApprovals = yield* ActionApprovalStore;
            const controlApprovals = yield* ControlApprovalStore;
            const perms = yield* WorkspacePermissionStore;
            const journal = yield* DomainEventJournal;
            const resolver = yield* AuthorityResolverPort;
            const gateway = yield* CommandGateway;
            const loadInputs =
              yield* makeFallibleRepositoryInputsLoader(governance);

            const dispatchResolve = (
              commandId: string,
              actor: Principal,
              payload: {
                readonly approvalId: string;
                readonly expectedRevision: number;
                readonly decision:
                  | "ApproveOnce"
                  | "ApproveAndRemember"
                  | "RejectWithFeedback";
                readonly reason: string | null;
                readonly rememberPatternMode?: "Exact" | "Prefix";
                readonly rememberExpiresAt?: string | null;
              },
            ) =>
              Effect.gen(function* () {
                const decoded = decodeExternalCommand({
                  commandType: "ResolveApproval",
                  commandId,
                  projectId,
                  actor: String(actor),
                  issuedAt: NOW,
                  payload,
                });
                expect(decoded.ok).toBe(true);
                if (!decoded.ok) throw new Error("decode failed");
                const inputs = yield* loadInputs(decoded.value);
                const fp = semanticRequestFingerprint({
                  commandType: decoded.value.commandType,
                  projectId,
                  actor: String(actor),
                  schemaVersion: "1",
                  payload: decoded.value.payload,
                });
                const authority = yield* resolver.resolve({
                  principal: actor,
                  submissionContext: { _tag: "External", principal: actor },
                  envelope: {
                    commandType: decoded.value.commandType,
                    commandId: parse(CommandId)(commandId),
                    projectId,
                    actor: parse(Actor)(String(actor)),
                    issuedAt: NOW,
                    payload: decoded.value.payload,
                  },
                  semanticRequestFingerprint: fp,
                  canonicalFacts: inputs.canonicalFacts,
                  grants: inputs.grants,
                  governance: inputs.governance,
                  policy: inputs.policy,
                });
                return yield* gateway.execute(
                  {
                    commandType: "ResolveApproval",
                    commandId: parse(CommandId)(commandId),
                    projectId,
                    actor: parse(Actor)(String(actor)),
                    issuedAt: NOW,
                    payload: decoded.value.payload,
                  },
                  { _tag: "External", principal: actor },
                  authority,
                );
              });

            // Seed Domain (null executionId) + Control (Scope) Pending approvals via production stores
            yield* tx.transact(
              Effect.gen(function* () {
                yield* actionApprovals.putPendingDomain({
                  approvalId: "dap_e2e_1",
                  projectId,
                  workspaceId,
                  executionId: null,
                  targetDomain: "registry.npmjs.org",
                  argumentsJson: JSON.stringify({
                    domain: "registry.npmjs.org",
                  }),
                  requestedAt: NOW,
                  expiresAt: EXPIRES,
                });
                yield* controlApprovals.putPending({
                  approvalId: "cap_e2e_scope",
                  projectId,
                  workspaceId,
                  executionId,
                  stableActionId: "core.control.review-delivery",
                  actionDigest: "act_scope_1",
                  argumentsJson: JSON.stringify({ paths: ["outside.ts"] }),
                  targetRef: workspaceId,
                  controlBasisDigest: "ctl_scope_1",
                  state: "Pending",
                  revision: 0,
                  requestedAt: NOW,
                  expiresAt: EXPIRES,
                  decidedAt: null,
                  decidedBy: null,
                  decisionReason: null,
                  consumedAt: null,
                });
              }),
            );

            // 1. Non-human principal is denied by AuthorityResolverPort
            const agentAttempt = yield* Effect.match(
              dispatchResolve(
                "cmd_01960000-0000-7000-8000-000000000820",
                agentPrincipal,
                {
                  approvalId: "dap_e2e_1",
                  expectedRevision: 0,
                  decision: "ApproveOnce",
                  reason: null,
                },
              ),
              {
                onFailure: (err) => ({ ok: false as const, err }),
                onSuccess: (val) => ({ ok: true as const, val }),
              },
            );
            expect(agentAttempt.ok).toBe(false);

            // 2. Domain approval resolved with ApproveAndRemember + timed expiresAt
            const domReceipt = yield* dispatchResolve(
              "cmd_01960000-0000-7000-8000-000000000821",
              humanPrincipal,
              {
                approvalId: "dap_e2e_1",
                expectedRevision: 0,
                decision: "ApproveAndRemember",
                reason: null,
                rememberExpiresAt: REMEMBER_UNTIL,
              },
            );
            expect(domReceipt.resolution).toEqual({
              _tag: "Committed",
              result: {
                approvalId: "dap_e2e_1",
                approvalKind: "Domain",
                executionId: null,
                state: "Approved",
                revision: 1,
              },
            });

            // 3. Executable (Command) approval resolved with ApproveAndRemember + Prefix
            const cmdReceipt = yield* dispatchResolve(
              "cmd_01960000-0000-7000-8000-000000000822",
              humanPrincipal,
              {
                approvalId: "eap_e2e_1",
                expectedRevision: 0,
                decision: "ApproveAndRemember",
                reason: null,
                rememberPatternMode: "Prefix",
              },
            );
            expect(cmdReceipt.resolution).toEqual({
              _tag: "Committed",
              result: {
                approvalId: "eap_e2e_1",
                approvalKind: "Command",
                executionId,
                state: "Approved",
                revision: 1,
              },
            });

            // 4. Scope approval rejects ApproveAndRemember, then succeeds with ApproveOnce
            const scopeDeny = yield* dispatchResolve(
              "cmd_01960000-0000-7000-8000-000000000823",
              humanPrincipal,
              {
                approvalId: "cap_e2e_scope",
                expectedRevision: 0,
                decision: "ApproveAndRemember",
                reason: null,
              },
            );
            expect(scopeDeny.resolution._tag).toBe("TerminalRejected");

            const scopeOk = yield* dispatchResolve(
              "cmd_01960000-0000-7000-8000-000000000824",
              humanPrincipal,
              {
                approvalId: "cap_e2e_scope",
                expectedRevision: 0,
                decision: "ApproveOnce",
                reason: null,
              },
            );
            expect(scopeOk.resolution).toEqual({
              _tag: "Committed",
              result: {
                approvalId: "cap_e2e_scope",
                approvalKind: "Scope",
                executionId,
                state: "Approved",
                revision: 1,
              },
            });

            // Verify persisted rules and emitted events
            yield* tx.transact(
              Effect.gen(function* () {
                const rules = yield* perms.listRules(workspaceId, {
                  asOf: NOW,
                });
                expect(
                  rules.map((r) => ({
                    ruleKind: r.ruleKind,
                    matchMode: r.matchMode,
                    targetPattern: r.targetPattern,
                    expiresAt: r.expiresAt,
                  })),
                ).toEqual([
                  {
                    ruleKind: "Domain",
                    matchMode: "Exact",
                    targetPattern: "registry.npmjs.org",
                    expiresAt: REMEMBER_UNTIL,
                  },
                  {
                    ruleKind: "Command",
                    matchMode: "Prefix",
                    targetPattern: "pnpm test *",
                    expiresAt: null,
                  },
                ]);

                const events = yield* journal.readAfter(projectId, 0, 100);
                const types = events.map((e) => e.eventType);
                expect(
                  types.filter((t) => t === "ApprovalResolved"),
                ).toHaveLength(3);
                expect(types).toContain("ExecutableApprovalResolved");
                expect(types).toContain("ControlApprovalResolved");
                expect(
                  types.filter((t) => t === "WorkspacePermissionRuleRecorded"),
                ).toHaveLength(2);
              }),
            );
          }),
          appLayer,
        ),
      ),
    );
  }, 60_000);
});
