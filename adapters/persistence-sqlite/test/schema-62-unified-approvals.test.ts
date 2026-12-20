import { DatabaseSync } from "node:sqlite";
import {
  CommandId,
  ContextEpochNumber,
  ExecutionId,
  makeAuditProvenance,
  makeProjectPolicy,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  ActionApprovalStore,
  Clock,
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  createSchema42TestDatabase,
} from "../../../tests/support/schema44-database.js";
import {
  ActionApprovalStoreLive,
  CURRENT_SCHEMA_VERSION,
  ProjectRepositoryLive,
  runMigrations,
  SessionRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION,
  WorkspacePermissionStoreLive,
  WorkspaceRepositoryLive,
} from "../src/index.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000621");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000622",
);
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000000623");
const EXECUTION_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000624",
);
const HUMAN = parse(Principal)("user:v62-owner");
const NOW = "2026-12-20T12:00:00.000Z";

let factory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-schema-62-",
  });
}, 120_000);

afterAll(() => {
  factory?.cleanup();
  factory = undefined;
});

const makeStoresLayer = (filename: string, now = NOW) => {
  const base = Layer.merge(
    sqliteLayer({ filename }),
    Layer.succeed(Clock, { now: () => Effect.succeed(now) }),
  );
  return Layer.provideMerge(
    Layer.mergeAll(
      TransactionPortLive,
      ProjectRepositoryLive,
      WorkspaceRepositoryLive,
      SessionRepositoryLive,
      WorkspacePermissionStoreLive,
      ActionApprovalStoreLive,
    ),
    base,
  );
};

const seedProjectAndWorkspace = Effect.gen(function* () {
  const tx = yield* TransactionPort;
  const projects = yield* ProjectRepository;
  const workspaces = yield* WorkspaceRepository;
  const sessions = yield* SessionRepository;
  yield* tx.transact(
    Effect.gen(function* () {
      yield* projects.create({
        projectId: PROJECT_ID,
        name: "Schema 62 Project",
        rootWorkspaceId: WORKSPACE_ID,
        projectPolicy: makeProjectPolicy({}),
        projectPolicyRevision: parse(Revision)(0),
        defaultConfiguration: {},
        environmentRef: "env:test",
        resourceSource: { _tag: "LegacyUnknown" },
        lifecycle: "Open",
        revision: parse(Revision)(0),
      });
      yield* workspaces.create({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        parentWorkspaceId: null,
        name: "Root Workspace",
        responsibilityDefinition: {
          purpose: "Root",
          ownedResponsibilities: [],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: {
          basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
          addresses: [],
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(WORKSPACE_ID),
        primarySessionId: SESSION_ID,
        currentWorkId: null,
        workspacePolicy: makeWorkspacePolicy({}),
        workspacePolicyRevision: parse(Revision)(0),
        lifecycle: "Active",
        revision: parse(Revision)(0),
      });
      yield* sessions.create({
        sessionId: SESSION_ID,
        binding: { _tag: "WorkspacePrimary", workspaceId: WORKSPACE_ID },
        contextEpoch: parse(ContextEpochNumber)(0),
        lifecycle: "Open",
        entries: [],
        artifacts: [],
        provenance: makeAuditProvenance("HUMAN_COMMAND"),
      } as never);
    }),
  );
});

describe("Schema 62 unified approvals and extended permission rules", () => {
  it("migrates Schema 61 -> 62 non-destructively, backfilling rule_kind/match_mode/target_pattern and approval_kind while preserving FKs and V60 columns", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(62);
    expect(V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION).toMatchObject({
      id: 62,
      requiresUserVersion: 61,
      foreignKeysOff: true,
    });

    const fixture = await createSchema42TestDatabase({
      targetSchemaVersion: 61,
    });
    try {
      const filename = fixture.databaseFilename;
      // Seed Project + Workspace via repositories at Schema 61 before applying V62
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(seedProjectAndWorkspace, makeStoresLayer(filename)),
        ),
      );

      // Seed legacy Schema 61 rows directly before applying V62
      const db = new DatabaseSync(filename);
      try {
        const userVersion = (
          db.prepare("PRAGMA user_version").get() as { user_version: number }
        ).user_version;
        expect(userVersion).toBe(61);

        db.exec(`
          INSERT INTO workspace_permission_rules (
            rule_id, workspace_id, project_id, tool_name, command_pattern,
            created_at, created_by, revoked_at, revoked_by
          ) VALUES
            ('wpr_exact', '${WORKSPACE_ID}', '${PROJECT_ID}', 'shell', 'git status', '${NOW}', '${HUMAN}', NULL, NULL),
            ('wpr_prefix', '${WORKSPACE_ID}', '${PROJECT_ID}', 'shell', 'pnpm test *', '${NOW}', '${HUMAN}', NULL, NULL),
            ('wpr_mcp', '${WORKSPACE_ID}', '${PROJECT_ID}', 'mcp__github__create_issue', NULL, '${NOW}', '${HUMAN}', NULL, NULL),
            ('wpr_ctrl', '${WORKSPACE_ID}', '${PROJECT_ID}', 'core.control.assign-work', '${WORKSPACE_ID}', '${NOW}', '${HUMAN}', NULL, NULL);

          INSERT INTO action_approvals (
            approval_id, route_kind, project_id, workspace_id, execution_id,
            subject_ref, stable_action_id, action_version, side_effect_semantics,
            action_digest, arguments_json, target_ref, target_resource_space_ids_json,
            control_basis_digest, state, revision, requested_at, expires_at,
            decided_at, decided_by, decision_reason, consumed_at, consumed_by,
            binding_proven, source_state, logical_step_no, repair_attempt,
            action_index, logical_action_id, call_ref, tool_invocation_id,
            cancelled_at, cancelled_by, cancellation_reason,
            cpu_packet_id, cpu_instruction_index, args_canonical_sha256, source_audit_refs_json
          ) VALUES
            ('eap_shell', 'Executable', '${PROJECT_ID}', '${WORKSPACE_ID}', '${EXECUTION_ID}',
             'ws:${WORKSPACE_ID}', 'shell', '3', 'NonIdempotent',
             'dig_1', '{"command":"git push origin main"}', 'ws:${WORKSPACE_ID}', '[]',
             'cb_1', 'Pending', 0, '${NOW}', '2026-12-21T12:00:00.000Z',
             NULL, NULL, NULL, NULL, NULL,
             1, NULL, 0, 0, 0, 'la_1', 'call_1', 'inv_1',
             NULL, NULL, NULL,
             'pkt_1', 2, 'sha_abc', '["ref1"]'),
            ('eap_mcp', 'Executable', '${PROJECT_ID}', '${WORKSPACE_ID}', '${EXECUTION_ID}',
             'ws:${WORKSPACE_ID}', 'mcp__github__create_issue', '1', 'NonIdempotent',
             'dig_2', '{"title":"hi"}', 'ws:${WORKSPACE_ID}', '[]',
             'cb_2', 'Pending', 0, '${NOW}', '2026-12-21T12:00:00.000Z',
             NULL, NULL, NULL, NULL, NULL,
             1, NULL, 0, 0, 1, 'la_2', 'call_2', 'inv_2',
             NULL, NULL, NULL,
             NULL, NULL, NULL, NULL),
            ('cap_form', 'Control', '${PROJECT_ID}', '${WORKSPACE_ID}', '${EXECUTION_ID}',
             'ws:${WORKSPACE_ID}', 'core.control.propose-workspace', '2', 'InternalControl',
             'dig_3', '{}', '${WORKSPACE_ID}', '[]',
             'cb_3', 'Pending', 0, '${NOW}', '2026-12-21T12:00:00.000Z',
             NULL, NULL, NULL, NULL, NULL,
             1, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
             NULL, NULL, NULL,
             NULL, NULL, NULL, NULL);
        `);
      } finally {
        db.close();
      }

      // Apply Schema 62
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            runMigrations(
              [V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION],
              { allowOfflineOnly: true },
            ),
            sqliteLayer({ filename }),
          ),
        ),
      );

      const verifyDb = new DatabaseSync(filename);
      try {
        const userVersion = (
          verifyDb.prepare("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version;
        expect(userVersion).toBe(62);

        const fkViolations = verifyDb.prepare("PRAGMA foreign_key_check").all();
        expect(fkViolations).toEqual([]);

        const rules = verifyDb
          .prepare(
            "SELECT rule_id, rule_kind, match_mode, target_pattern, expires_at FROM workspace_permission_rules ORDER BY rule_id",
          )
          .all() as Array<Record<string, unknown>>;
        expect(rules).toEqual([
          {
            rule_id: "wpr_ctrl",
            rule_kind: "Tool",
            match_mode: "Exact",
            target_pattern: WORKSPACE_ID,
            expires_at: null,
          },
          {
            rule_id: "wpr_exact",
            rule_kind: "Command",
            match_mode: "Exact",
            target_pattern: "git status",
            expires_at: null,
          },
          {
            rule_id: "wpr_mcp",
            rule_kind: "Tool",
            match_mode: "Exact",
            target_pattern: "mcp__github__create_issue",
            expires_at: null,
          },
          {
            rule_id: "wpr_prefix",
            rule_kind: "Command",
            match_mode: "Prefix",
            target_pattern: "pnpm test *",
            expires_at: null,
          },
        ]);

        // DB CHECK forbids Prefix match_mode on Domain or Tool rules
        expect(() =>
          verifyDb.exec(`
            INSERT INTO workspace_permission_rules (
              rule_id, workspace_id, project_id, rule_kind, match_mode,
              target_pattern, tool_name, command_pattern, expires_at,
              created_at, created_by, revoked_at, revoked_by
            ) VALUES (
              'wpr_bad_domain', '${WORKSPACE_ID}', '${PROJECT_ID}', 'Domain', 'Prefix',
              '*.example.com', 'network:domain', '*.example.com', NULL,
              '${NOW}', '${HUMAN}', NULL, NULL
            );
          `),
        ).toThrow();

        const approvals = verifyDb
          .prepare(
            "SELECT approval_id, route_kind, approval_kind, cpu_packet_id, args_canonical_sha256 FROM action_approvals ORDER BY approval_id",
          )
          .all() as Array<Record<string, unknown>>;
        expect(approvals).toEqual([
          {
            approval_id: "cap_form",
            route_kind: "Control",
            approval_kind: "Formation",
            cpu_packet_id: null,
            args_canonical_sha256: null,
          },
          {
            approval_id: "eap_mcp",
            route_kind: "Executable",
            approval_kind: "Tool",
            cpu_packet_id: null,
            args_canonical_sha256: null,
          },
          {
            approval_id: "eap_shell",
            route_kind: "Executable",
            approval_kind: "Command",
            cpu_packet_id: "pkt_1",
            args_canonical_sha256: "sha_abc",
          },
        ]);
      } finally {
        verifyDb.close();
      }

      // Pre-v62 in-flight Pending approvals remain resolvable via ActionApprovalStore after upgrade
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const approvals = yield* ActionApprovalStore;
              yield* tx.transact(
                Effect.gen(function* () {
                  const decidedExec = yield* approvals.decide({
                    approvalId: "eap_shell",
                    expectedRevision: 0,
                    decision: "ApproveOnce",
                    reason: null,
                    decidedAt: NOW,
                    decidedBy: HUMAN,
                    commandId: parse(CommandId)(
                      "cmd_01960000-0000-7000-8000-000000000628",
                    ),
                  });
                  expect(Option.isSome(decidedExec)).toBe(true);
                  if (Option.isSome(decidedExec)) {
                    expect(decidedExec.value.state).toBe("Approved");
                    expect(decidedExec.value.approvalKind).toBe("Command");
                    expect(decidedExec.value.revision).toBe(1);
                  }

                  const decidedCtrl = yield* approvals.decide({
                    approvalId: "cap_form",
                    expectedRevision: 0,
                    decision: "RejectWithFeedback",
                    reason: "Stay in root workspace",
                    decidedAt: NOW,
                    decidedBy: HUMAN,
                    commandId: parse(CommandId)(
                      "cmd_01960000-0000-7000-8000-000000000629",
                    ),
                  });
                  expect(Option.isSome(decidedCtrl)).toBe(true);
                  if (Option.isSome(decidedCtrl)) {
                    expect(decidedCtrl.value.state).toBe("Rejected");
                    expect(decidedCtrl.value.approvalKind).toBe("Formation");
                    expect(decidedCtrl.value.revision).toBe(1);
                  }
                }),
              );
            }),
            makeStoresLayer(filename),
          ),
        ),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("persists timed/permanent Domain rules, filters expired rules, revokes by ruleKind, and coalesces concurrent pending Domain approvals", async () => {
    if (factory === undefined) {
      throw new Error("factory not initialized");
    }
    const db = factory.create();
    try {
      const layer = makeStoresLayer(db.databaseFilename);
      await Effect.runPromise(
        Effect.scoped(Effect.provide(seedProjectAndWorkspace, layer)),
      );

      // 1. Permission rules: Domain + Command, timed vs expired, revokeRulesByKind("Domain")
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const perms = yield* WorkspacePermissionStore;
              const approvals = yield* ActionApprovalStore;

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* perms.putRule({
                    ruleId: "wpr_dom_active",
                    workspaceId: WORKSPACE_ID,
                    projectId: PROJECT_ID,
                    ruleKind: "Domain",
                    matchMode: "Exact",
                    targetPattern: "api.example.com",
                    toolName: "network:domain",
                    commandPattern: "api.example.com",
                    expiresAt: "2026-12-20T20:00:00.000Z",
                    createdAt: NOW,
                    createdBy: HUMAN,
                    revokedAt: null,
                    revokedBy: null,
                  });
                  yield* perms.putRule({
                    ruleId: "wpr_dom_expired",
                    workspaceId: WORKSPACE_ID,
                    projectId: PROJECT_ID,
                    ruleKind: "Domain",
                    matchMode: "Exact",
                    targetPattern: "expired.example.com",
                    toolName: "network:domain",
                    commandPattern: "expired.example.com",
                    expiresAt: "2026-12-20T11:00:00.000Z",
                    createdAt: "2026-12-20T10:00:00.000Z",
                    createdBy: HUMAN,
                    revokedAt: null,
                    revokedBy: null,
                  });
                  yield* perms.putRule({
                    ruleId: "wpr_cmd_perm",
                    workspaceId: WORKSPACE_ID,
                    projectId: PROJECT_ID,
                    ruleKind: "Command",
                    matchMode: "Prefix",
                    targetPattern: "pnpm test *",
                    toolName: "shell",
                    commandPattern: "pnpm test *",
                    expiresAt: null,
                    createdAt: NOW,
                    createdBy: HUMAN,
                    revokedAt: null,
                    revokedBy: null,
                  });

                  const activeRules = yield* perms.listRules(WORKSPACE_ID, {
                    asOf: NOW,
                  });
                  expect(activeRules.map((r) => r.ruleId)).toEqual([
                    "wpr_cmd_perm",
                    "wpr_dom_active",
                  ]);

                  const domainOnly = yield* perms.listRules(WORKSPACE_ID, {
                    asOf: NOW,
                    ruleKind: "Domain",
                  });
                  expect(domainOnly.map((r) => r.targetPattern)).toEqual([
                    "api.example.com",
                  ]);

                  // Revoking Domain rules preserves Command rules
                  if (perms.revokeRulesByKind === undefined) {
                    throw new Error("revokeRulesByKind not implemented");
                  }
                  const revokedCount = yield* perms.revokeRulesByKind({
                    workspaceId: WORKSPACE_ID,
                    ruleKind: "Domain",
                    revokedAt: NOW,
                    revokedBy: HUMAN,
                  });
                  expect(revokedCount).toBe(2);

                  const remaining = yield* perms.listRules(WORKSPACE_ID, {
                    asOf: NOW,
                  });
                  expect(remaining.map((r) => r.ruleId)).toEqual([
                    "wpr_cmd_perm",
                  ]);

                  // 2. Concurrent pending Domain approvals coalesce to one row
                  const first = yield* approvals.putPendingDomain({
                    approvalId: "dap_1",
                    projectId: PROJECT_ID,
                    workspaceId: WORKSPACE_ID,
                    executionId: null,
                    targetDomain: "api.stripe.com",
                    argumentsJson: JSON.stringify({
                      domain: "api.stripe.com",
                      port: 443,
                      initiator: "shell",
                    }),
                    targetMetadataJson: JSON.stringify({ port: 443 }),
                    requestedAt: NOW,
                    expiresAt: "2026-12-20T12:05:00.000Z",
                  });
                  const coalesced = yield* approvals.putPendingDomain({
                    approvalId: "dap_2",
                    projectId: PROJECT_ID,
                    workspaceId: WORKSPACE_ID,
                    executionId: null,
                    targetDomain: "api.stripe.com",
                    argumentsJson: JSON.stringify({
                      domain: "api.stripe.com",
                      port: 443,
                      initiator: "fetch",
                    }),
                    targetMetadataJson: JSON.stringify({ port: 443 }),
                    requestedAt: NOW,
                    expiresAt: "2026-12-20T12:05:00.000Z",
                  });
                  expect(coalesced.approvalId).toBe(first.approvalId);
                  expect(coalesced.approvalKind).toBe("Domain");
                  expect(coalesced.targetDomain).toBe("api.stripe.com");

                  const found = yield* approvals.findById(first.approvalId);
                  expect(Option.isSome(found)).toBe(true);
                  if (Option.isSome(found)) {
                    expect(found.value.approvalKind).toBe("Domain");
                    expect(found.value.routeKind).toBe("Domain");
                  }

                  // 3. Decide Domain approval via unified store
                  const decided = yield* approvals.decide({
                    approvalId: first.approvalId,
                    expectedRevision: 0,
                    decision: "ApproveAndRemember",
                    reason: null,
                    decidedAt: NOW,
                    decidedBy: HUMAN,
                    commandId: parse(CommandId)(
                      "cmd_01960000-0000-7000-8000-000000000629",
                    ),
                  });
                  expect(Option.isSome(decided)).toBe(true);
                  if (Option.isSome(decided)) {
                    expect(decided.value.state).toBe("Approved");
                    expect(decided.value.revision).toBe(1);
                  }
                }),
              );
            }),
            layer,
          ),
        ),
      );
    } finally {
      db.cleanup();
    }
  });
});
