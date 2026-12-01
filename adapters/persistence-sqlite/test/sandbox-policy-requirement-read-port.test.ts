import {
  canonicalizeRecoveryBindingV1,
  type RecoveryBindingV1,
  recoveryBindingV1Digest,
  SandboxPolicyRequirementReadPort,
  sha256Hex,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  argumentsJson,
  binding,
  bindingDigest,
  callRef,
  episode,
  executionId,
  intentAt,
  invocationId,
  logicalActionId,
  makeApp,
  preIntentStaleMutations,
  projectId,
  providerTurnId,
  seedPreIntentSchema,
  seedSchema,
  workspaceId,
} from "./sandbox-policy-requirement-read-port-support.js";

describe("SandboxPolicyRequirementReadPort", () => {
  it("does not treat an open Verification shell as a Workspace policy requirement", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          yield* sql.unsafe(
            "INSERT INTO verifications VALUES ('ver-open', 'Open')",
          );
          yield* sql.unsafe(
            "INSERT INTO verification_executions VALUES ('ver-open', ?)",
            [executionId],
          );
          yield* sql.unsafe(
            "UPDATE agent_execution_state SET episode_json = ? WHERE execution_id = ?",
            [
              JSON.stringify({
                _tag: "ExecutionBoundEpisode",
                executionId,
              }),
              executionId,
            ],
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toEqual(Option.none());
  });

  it("returns the exact Pending Action and approval before intent, read-only", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedPreIntentSchema(sql);
          const before = yield* sql.unsafe<{ readonly count: number }>(
            "SELECT total_changes() AS count",
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          const requirement = yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
          const after = yield* sql.unsafe<{ readonly count: number }>(
            "SELECT total_changes() AS count",
          );
          return {
            requirement,
            changes: (after[0]?.count ?? -1) - (before[0]?.count ?? -1),
          };
        }),
        makeApp(),
      ),
    );
    expect(result.requirement).toEqual(
      Option.some({
        _tag: "SandboxPolicyPreIntentRequirementV1",
        version: 1,
        projectId,
        workspaceId,
        executionId,
        episodeBinding: episode,
        expectedEpisodeRevision: 6,
        providerTurnId,
        logicalStepNo: 2,
        repairAttempt: 0,
        logicalActionId,
        actionIndex: 1,
        callRef,
        actionRevision: 3,
        inputHash: sha256Hex(argumentsJson),
        toolName: "shell",
        toolVersion: "shell-v1",
        approvalId: "approval-exact",
        approvalState: "Pending",
        approvalRevision: 0,
        approvalConsumedBy: null,
        approvalExpiresAt: "2026-10-21T12:00:00.000Z",
      }),
    );
    expect(result.changes).toBe(0);
  });

  it("does not expose a pre-intent requirement for an already Approved approval", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedPreIntentSchema(sql);
          yield* sql.unsafe(
            "UPDATE action_approvals SET state = 'Approved', revision = 1 WHERE approval_id = ?",
            ["approval-exact"],
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toEqual(Option.none());
  });

  it("fails closed on duplicate or mismatched pre-intent source evidence", async () => {
    const duplicate = Effect.provide(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* seedPreIntentSchema(sql);
        yield* sql.unsafe(
          `INSERT INTO action_approvals SELECT 'approval-duplicate', route_kind,
             project_id, workspace_id, execution_id, logical_step_no,
             repair_attempt, action_index, logical_action_id, call_ref,
             tool_invocation_id, stable_action_id, action_version,
             arguments_json, binding_proven, state, revision, expires_at,
             consumed_by FROM action_approvals WHERE approval_id = ?`,
          ["approval-exact"],
        );
        const transactions = yield* TransactionPort;
        const port = yield* SandboxPolicyRequirementReadPort;
        return yield* transactions.transact(
          port.findPendingByExecution({ projectId, workspaceId, executionId }),
        );
      }),
      makeApp(),
    );
    const duplicateResult = await Effect.runPromiseExit(duplicate);
    expect(duplicateResult._tag).toBe("Failure");

    const mismatched = Effect.provide(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* seedPreIntentSchema(sql);
        yield* sql.unsafe(
          "UPDATE action_approvals SET arguments_json = ? WHERE approval_id = ?",
          ['{"command":"different"}', "approval-exact"],
        );
        const transactions = yield* TransactionPort;
        const port = yield* SandboxPolicyRequirementReadPort;
        return yield* transactions.transact(
          port.findPendingByExecution({ projectId, workspaceId, executionId }),
        );
      }),
      makeApp(),
    );
    const mismatchResult = await Effect.runPromiseExit(mismatched);
    expect(mismatchResult._tag).toBe("Failure");
  });

  it("compares Action before approval and uses trusted GatewayNow for expiry", async () => {
    const exact = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedPreIntentSchema(sql);
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          const requirement = yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
          if (
            Option.isNone(requirement) ||
            requirement.value._tag !== "SandboxPolicyPreIntentRequirementV1"
          )
            throw new Error("pre-intent requirement fixture missing");
          const exactField = yield* transactions.transact(
            port.comparePreIntentSource({
              expected: requirement.value,
              trustedNow: "2026-10-21T11:59:59.999Z",
            }),
          );
          yield* sql.unsafe(
            "UPDATE executions SET episode_revision = episode_revision + 1 WHERE execution_id = ?",
            [executionId],
          );
          const episodeChanged = yield* transactions.transact(
            port.comparePreIntentSource({
              expected: requirement.value,
              trustedNow: "2026-10-21T11:59:59.999Z",
            }),
          );
          yield* sql.unsafe(
            "UPDATE executions SET episode_revision = episode_revision - 1 WHERE execution_id = ?",
            [executionId],
          );
          yield* sql.unsafe(
            "UPDATE action_approvals SET arguments_json = ? WHERE approval_id = ?",
            ['{"command":"different"}', requirement.value.approvalId],
          );
          const approvalArgumentsChanged = yield* transactions.transact(
            port.comparePreIntentSource({
              expected: requirement.value,
              trustedNow: "2026-10-21T11:59:59.999Z",
            }),
          );
          yield* sql.unsafe(
            "UPDATE action_approvals SET arguments_json = ? WHERE approval_id = ?",
            [argumentsJson, requirement.value.approvalId],
          );
          yield* sql.unsafe(
            "UPDATE agent_loop_step_actions SET revision = revision + 1 WHERE logical_action_id = ?",
            [logicalActionId],
          );
          yield* sql.unsafe(
            "UPDATE action_approvals SET state = 'Approved', revision = revision + 1 WHERE approval_id = ?",
            [requirement.value.approvalId],
          );
          const actionFirst = yield* transactions.transact(
            port.comparePreIntentSource({
              expected: requirement.value,
              trustedNow: "2026-10-21T11:59:59.999Z",
            }),
          );
          yield* sql.unsafe(
            "UPDATE agent_loop_step_actions SET revision = revision - 1 WHERE logical_action_id = ?",
            [logicalActionId],
          );
          const approvalChanged = yield* transactions.transact(
            port.comparePreIntentSource({
              expected: requirement.value,
              trustedNow: "2026-10-21T11:59:59.999Z",
            }),
          );
          yield* sql.unsafe(
            "UPDATE action_approvals SET state = 'Pending', revision = 0 WHERE approval_id = ?",
            [requirement.value.approvalId],
          );
          const timeExpired = yield* transactions.transact(
            port.comparePreIntentSource({
              expected: requirement.value,
              trustedNow: "2026-10-21T12:00:00.000Z",
            }),
          );
          return {
            exactField,
            episodeChanged,
            approvalArgumentsChanged,
            actionFirst,
            approvalChanged,
            timeExpired,
          };
        }),
        makeApp(),
      ),
    );
    expect(exact).toEqual({
      exactField: undefined,
      episodeChanged: "ActionRevision",
      approvalArgumentsChanged: "ExecutableApprovalRevision",
      actionFirst: "ActionRevision",
      approvalChanged: "ExecutableApprovalRevision",
      timeExpired: "ExecutableApprovalRevision",
    });
  });

  it.each(preIntentStaleMutations)(
    "classifies $name drift at its accepted source boundary",
    async ({ sql: mutation, params, field }) => {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* seedPreIntentSchema(sql);
            const transactions = yield* TransactionPort;
            const port = yield* SandboxPolicyRequirementReadPort;
            const requirement = yield* transactions.transact(
              port.findPendingByExecution({
                projectId,
                workspaceId,
                executionId,
              }),
            );
            if (
              Option.isNone(requirement) ||
              requirement.value._tag !== "SandboxPolicyPreIntentRequirementV1"
            )
              throw new Error("pre-intent requirement fixture missing");
            yield* sql.unsafe(mutation, [...params]);
            return yield* transactions.transact(
              port.comparePreIntentSource({
                expected: requirement.value,
                trustedNow: "2026-10-21T11:59:59.999Z",
              }),
            );
          }),
          makeApp(),
        ),
      );
      expect(result).toBe(field);
    },
  );

  it("returns exact active NotAdmitted /evidence read-only in caller's transaction", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          const before = yield* sql.unsafe<{ readonly count: number }>(
            "SELECT total_changes() AS count",
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          const requirements = yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
          const after = yield* sql.unsafe<{ readonly count: number }>(
            "SELECT total_changes() AS count",
          );
          return {
            requirements,
            changes: (after[0]?.count ?? -1) - (before[0]?.count ?? -1),
          };
        }),
        makeApp(),
      ),
    );
    expect(result.requirements).toEqual(
      Option.some({
        _tag: "SandboxPolicyRequirementV1",
        projectId,
        workspaceId,
        executionId,
        episodeBinding: episode,
        expectedEpisodeRevision: 6,
        invocationId,
        providerTurnId,
        logicalStepNo: 2,
        repairAttempt: 0,
        logicalActionId,
        actionIndex: 1,
        callRef,
        recoveryBindingDigest: bindingDigest,
      }),
    );
    expect(result.changes).toBe(0);
  });

  it("returns None for a valid terminal invocation", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          yield* sql.unsafe(
            "UPDATE tool_invocations SET settled_at = ? WHERE invocation_id = ?",
            [intentAt, invocationId],
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toEqual(Option.none());
  });

  it("returns None when the exact action is no longer Pending", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          yield* sql.unsafe(
            "UPDATE agent_loop_step_actions SET state = 'Applied' WHERE execution_id = ?",
            [executionId],
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toEqual(Option.none());
  });

  it("returns None for a valid non-policy-bearing executable invocation", async () => {
    const nonPolicyBinding: RecoveryBindingV1 = {
      ...binding,
      toolName: "read_file",
      profileId: null,
      profileVersion: null,
      profileHash: null,
      profileProtocol: null,
      effectKey: null,
    };
    const nonPolicyBindingJson =
      canonicalizeRecoveryBindingV1(nonPolicyBinding);
    const nonPolicyBindingDigest = recoveryBindingV1Digest(nonPolicyBinding);
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          yield* sql.unsafe(
            "UPDATE tool_invocations SET tool_name = 'read_file' WHERE invocation_id = ?",
            [invocationId],
          );
          yield* sql.unsafe(
            "UPDATE tool_invocation_recovery_bindings SET canonical_binding_json = ?, binding_sha256 = ? WHERE invocation_id = ?",
            [nonPolicyBindingJson, nonPolicyBindingDigest, invocationId],
          );
          yield* sql.unsafe(
            "UPDATE tool_invocations SET recovery_binding_sha256 = ? WHERE invocation_id = ?",
            [nonPolicyBindingDigest, invocationId],
          );
          yield* sql.unsafe(
            "UPDATE agent_loop_step_actions SET action_kind = 'read_file' WHERE execution_id = ?",
            [executionId],
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toEqual(Option.none());
  });

  it("recognizes a non-shell executable only when its exact sandbox profile is bound", async () => {
    const profileBinding: RecoveryBindingV1 = {
      ...binding,
      toolName: "write_file",
    };
    const profileBindingJson = canonicalizeRecoveryBindingV1(profileBinding);
    const profileBindingDigest = recoveryBindingV1Digest(profileBinding);
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          yield* sql.unsafe(
            "UPDATE tool_invocations SET tool_name = 'write_file', recovery_binding_sha256 = ? WHERE invocation_id = ?",
            [profileBindingDigest, invocationId],
          );
          yield* sql.unsafe(
            "UPDATE tool_invocation_recovery_bindings SET canonical_binding_json = ?, binding_sha256 = ? WHERE invocation_id = ?",
            [profileBindingJson, profileBindingDigest, invocationId],
          );
          yield* sql.unsafe(
            "UPDATE agent_loop_step_actions SET action_kind = 'write_file' WHERE execution_id = ?",
            [executionId],
          );
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* transactions.transact(
            port.findPendingByExecution({
              projectId,
              workspaceId,
              executionId,
            }),
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toMatchObject(
      Option.some({
        _tag: "SandboxPolicyRequirementV1",
        invocationId,
        logicalActionId,
        recoveryBindingDigest: profileBindingDigest,
      }),
    );
  });

  it.each([
    {
      label: "when a bound effect-attempt profile differs from RecoveryBinding",
      corrupt: `UPDATE tool_invocation_effect_attempts
                SET profile_id = 'other-profile', profile_version = '1',
                    profile_hash = ?, profile_protocol = 'native-v1',
                    effect_key = 'effect-sandbox-policy-required'
              WHERE invocation_id = ?`,
      params: ["e".repeat(64), invocationId],
      repository: undefined,
    },
    {
      label: "on duplicate action evidence",
      corrupt: `INSERT INTO agent_loop_step_actions
             SELECT * FROM agent_loop_step_actions WHERE execution_id = ?`,
      params: [executionId],
      repository: undefined,
    },
    {
      label: "when a Pending action is not at the current Step cursor",
      corrupt:
        "UPDATE agent_loop_steps SET next_action_index = 0 WHERE execution_id = ?",
      params: [executionId],
      repository: undefined,
    },
    {
      label:
        "on corrupt exact recovery proof instead of treating it as absence",
      corrupt:
        "UPDATE tool_invocation_recovery_bindings SET binding_sha256 = ? WHERE invocation_id = ?",
      params: ["d".repeat(64), invocationId],
      repository: "ToolObservationEvidenceStore",
    },
  ] as const)("fails closed %s", async ({ corrupt, params, repository }) => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedSchema(sql);
          yield* sql.unsafe(corrupt, params);
          const transactions = yield* TransactionPort;
          const port = yield* SandboxPolicyRequirementReadPort;
          return yield* Effect.match(
            transactions.transact(
              port.findPendingByExecution({
                projectId,
                workspaceId,
                executionId,
              }),
            ),
            {
              onFailure: (error) => ({ _tag: "Failure" as const, error }),
              onSuccess: (value) => ({ _tag: "Success" as const, value }),
            },
          );
        }),
        makeApp(),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      error: {
        _tag: "PersistenceCorruption",
        ...(repository === undefined
          ? {}
          : { repository: repository as string }),
        operation: "sandbox-policy-requirement-read",
      },
    });
  });
});
