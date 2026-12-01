import type { LeaseGeneration } from "@arbor/domain";
import {
  invocationAuthoritySourceRevisionOf,
  ToolInvocationStore,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Exit, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { P36_MIGRATIONS } from "../src/index.js";
import {
  approvalId,
  executionId,
  fence,
  fenceNow,
  intent,
  invocationA,
  invocationB,
  invocationC,
  invocationE,
  makeApp,
  nativeSourceIdentity,
  prepareWithLegacyApproval,
  seedNativeAction,
  workspaceId,
} from "./dg03-store-support.js";

describe("SQLite store contract", () => {
  it("provides the forward migration and fenced no-effect store operations", () => {
    expect(P36_MIGRATIONS, "P36 migration must be exported").toBeDefined();
  });

  it("exposes fenced intent, denial, interruption and effect-admission store operations", async () => {
    const app = makeApp();
    const store = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return (yield* ToolInvocationStore) as unknown as Record<
            string,
            unknown
          >;
        }),
        app,
      ),
    );
    expect(typeof store.recordIntent).toBe("function");
    expect(typeof store.consumeApproval).toBe("function");
    expect(typeof store.recordNoEffectDenial).toBe("function");
    expect(typeof store.recordNoEffectInterruption).toBe("function");
    expect(typeof store.admitEffect).toBe("function");
  });

  it("rolls back pre-commit process-mode denial, then commits and replays the exact NotAdmitted denial", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* prepareWithLegacyApproval;
      const tx = yield* TransactionPort;
      const store = yield* ToolInvocationStore;
      const deniedIntent = intent(invocationB, false, approvalId, "shell");
      yield* seedNativeAction("shell");

      yield* tx.transact(store.recordIntent(deniedIntent, fence, fenceNow));
      const preCommit = yield* Effect.exit(
        tx.transact(
          Effect.gen(function* () {
            yield* store.recordNoEffectDenial(
              deniedIntent,
              "ProcessExecutionDisabled",
              fenceNow,
              fence,
              fenceNow,
              nativeSourceIdentity,
            );
            return yield* Effect.fail(
              new Error("qualification pre-commit stop"),
            );
          }),
        ),
      );
      expect(Exit.isFailure(preCommit)).toBe(true);

      const afterRollback = yield* tx.transact(store.findById(invocationB));
      expect(Option.isSome(afterRollback)).toBe(true);
      if (Option.isSome(afterRollback)) {
        expect(afterRollback.value).toMatchObject({
          effectAdmissionState: "NotAdmitted",
          settlement: null,
        });
      }

      const committed = yield* tx.transact(
        store.recordNoEffectDenial(
          deniedIntent,
          "ProcessExecutionDisabled",
          fenceNow,
          fence,
          fenceNow,
          nativeSourceIdentity,
        ),
      );
      const replayed = yield* tx.transact(
        store.recordNoEffectDenial(
          deniedIntent,
          "ProcessExecutionDisabled",
          fenceNow,
          fence,
          fenceNow,
          nativeSourceIdentity,
        ),
      );
      const persisted = yield* tx.transact(store.findById(invocationB));
      return { committed, replayed, persisted };
    });

    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(result.committed).toMatchObject({
      effectAdmissionState: "NotAdmitted",
      settlement: {
        _tag: "Denied",
        reasonCode: "ProcessExecutionDisabled",
      },
    });
    expect(result.replayed).toEqual(result.committed);
    expect(Option.isSome(result.persisted)).toBe(true);
    if (Option.isSome(result.persisted)) {
      expect(result.persisted.value).toEqual(result.committed);
    }
  });

  it("does not commit Native process denial when the exact action is no longer Pending", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* prepareWithLegacyApproval;
      const tx = yield* TransactionPort;
      const store = yield* ToolInvocationStore;
      const sql = yield* SqlClient;
      const deniedIntent = intent(invocationC, false, approvalId, "shell");
      yield* seedNativeAction("shell");
      yield* tx.transact(store.recordIntent(deniedIntent, fence, fenceNow));
      yield* sql.unsafe(
        `UPDATE agent_loop_step_actions SET state = 'Applied'
          WHERE execution_id = ? AND logical_action_id = ?`,
        [executionId, nativeSourceIdentity.logicalActionId],
      );
      const denial = yield* Effect.exit(
        tx.transact(
          store.recordNoEffectDenial(
            deniedIntent,
            "ProcessExecutionDisabled",
            fenceNow,
            fence,
            fenceNow,
            nativeSourceIdentity,
          ),
        ),
      );
      const persisted = yield* tx.transact(store.findById(invocationC));
      return { denial, persisted };
    });

    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.denial)).toBe(true);
    expect(Option.isSome(result.persisted)).toBe(true);
    if (Option.isSome(result.persisted)) {
      expect(result.persisted.value.settlement).toBeNull();
    }
  });

  it("preserves migrated approval history while fenced intent rollback remains atomic", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* prepareWithLegacyApproval;
      const tx = yield* TransactionPort;
      const store = (yield* ToolInvocationStore) as unknown as {
        recordIntent: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<void, unknown, never>;
        consumeApproval: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<boolean, unknown, never>;
      };
      const sql = yield* SqlClient;

      const failedClaim = yield* Effect.exit(
        tx.transact(
          Effect.gen(function* () {
            yield* store.recordIntent(
              intent(invocationA, true),
              fence,
              fenceNow,
            );
            const consumed = yield* store.consumeApproval(
              approvalId,
              invocationA,
              fence,
              fenceNow,
            );
            if (!consumed)
              return yield* Effect.fail(new Error("approval claim lost"));
            return yield* Effect.fail(new Error("injected claim rollback"));
          }),
        ),
      );
      const rolledBack = yield* sql.unsafe<{
        intents: number;
        consumed_by: string | null;
      }>(
        `SELECT (SELECT COUNT(*) FROM tool_invocations WHERE invocation_id = ?) AS intents,
                (SELECT consumed_by FROM action_approvals WHERE approval_id = ?) AS consumed_by`,
        [invocationA, approvalId],
      );

      const claimWon = yield* tx.transact(
        Effect.gen(function* () {
          yield* store.recordIntent(intent(invocationA, true), fence, fenceNow);
          return yield* store.consumeApproval(
            approvalId,
            invocationA,
            fence,
            fenceNow,
          );
        }),
      );
      const committed = yield* sql.unsafe<{
        invocation_id: string;
        effect_admission_state: string;
        consumed_by: string | null;
      }>(
        `SELECT i.invocation_id, i.effect_admission_state, a.consumed_by
           FROM tool_invocations i
           JOIN action_approvals a ON a.approval_id = i.approval_id
          WHERE i.invocation_id = ?`,
        [invocationA],
      );

      const loser = yield* Effect.exit(
        tx.transact(
          Effect.gen(function* () {
            yield* store.recordIntent(
              intent(invocationB, true),
              fence,
              fenceNow,
            );
            const consumed = yield* store.consumeApproval(
              approvalId,
              invocationB,
              fence,
              fenceNow,
            );
            if (consumed)
              return yield* Effect.fail(
                new Error("unexpected approval winner"),
              );
            return yield* Effect.fail(
              new Error("roll back losing claim intent"),
            );
          }),
        ),
      );
      const loserRows = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM tool_invocations WHERE invocation_id = ?",
        [invocationB],
      );
      return {
        failedClaim,
        rolledBack: rolledBack[0],
        claimWon,
        committed: committed[0],
        loser,
        loserRows: loserRows[0],
      };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.failedClaim)).toBe(true);
    expect(result.rolledBack).toEqual({ intents: 0, consumed_by: null });
    expect(result.claimWon).toBe(false);
    expect(result.committed).toEqual({
      invocation_id: invocationA,
      effect_admission_state: "NotAdmitted",
      consumed_by: null,
    });
    expect(Exit.isFailure(result.loser)).toBe(true);
    expect(result.loserRows?.count).toBe(0);
  });

  it("stores Denied/Interrupted only while NotAdmitted and rejects a stale fence", async () => {
    const app = makeApp();
    const program = Effect.gen(function* () {
      yield* prepareWithLegacyApproval;
      const tx = yield* TransactionPort;
      const store = (yield* ToolInvocationStore) as unknown as {
        recordIntent: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<void, unknown, never>;
        recordNoEffectDenial: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<unknown, unknown, never>;
        recordNoEffectInterruption: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<boolean, unknown, never>;
        admitEffect: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<unknown, unknown, never>;
        consumeApproval: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<boolean, unknown, never>;
        settle: (
          ...args: ReadonlyArray<unknown>
        ) => Effect.Effect<boolean, unknown, never>;
      };
      const sql = yield* SqlClient;
      const staleFence = { ...fence, fencingGeneration: 1 as LeaseGeneration };

      const staleWrite = yield* Effect.exit(
        tx.transact(
          store.recordIntent(intent(invocationC, false), staleFence, fenceNow),
        ),
      );
      const staleRows = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM tool_invocations WHERE invocation_id = ?",
        [invocationC],
      );
      yield* tx.transact(
        store.recordIntent(intent(invocationC, true), fence, fenceNow),
      );
      const staleConsume = yield* Effect.exit(
        tx.transact(
          store.consumeApproval(approvalId, invocationC, staleFence, fenceNow),
        ),
      );
      const approvalAfterStaleConsume = yield* tx.transact(
        (yield* ToolInvocationStore).findApproval(approvalId),
      );
      const staleDenial = yield* Effect.exit(
        tx.transact(
          store.recordNoEffectDenial(
            intent(invocationE, false),
            "InvocationAuthorityDenied",
            fenceNow,
            staleFence,
            fenceNow,
          ),
        ),
      );
      const staleDenialRows = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM tool_invocations WHERE invocation_id = ?",
        [invocationE],
      );

      yield* tx.transact(
        store.recordIntent(intent(invocationE, false), fence, fenceNow),
      );
      const authority = {
        principal: "worker:ah7-dg03",
        workspaceId,
        executionId,
        toolName: "write_once",
        toolVersion: "1",
        resourceSpaceIds: [],
        allowedCapabilities: [],
        controlBasisDigest: "basis",
        expiresAt: "2999-01-01T00:00:00.000Z",
        delegationDepth: 0,
        sourceRevision: invocationAuthoritySourceRevisionOf({
          workspacePolicyRevision: 0,
          activeGrants: [],
          verifierId: null,
        }),
      };
      const staleAdmission = yield* Effect.exit(
        tx.transact(
          store.admitEffect(invocationE, authority, fenceNow, staleFence),
        ),
      );
      const stateAfterStaleAdmission = yield* sql.unsafe<{
        effect_admission_state: string;
      }>(
        "SELECT effect_admission_state FROM tool_invocations WHERE invocation_id = ?",
        [invocationE],
      );
      const admitted = yield* tx.transact(
        store.admitEffect(invocationE, authority, fenceNow, fence),
      );
      const staleSettlement = yield* Effect.exit(
        tx.transact(
          store.settle(
            invocationE,
            { _tag: "Success" },
            null,
            fenceNow,
            staleFence,
            fenceNow,
          ),
        ),
      );
      const afterStaleSettlement = yield* sql.unsafe<{
        settlement_kind: string | null;
        effect_admission_state: string;
      }>(
        "SELECT settlement_kind, effect_admission_state FROM tool_invocations WHERE invocation_id = ?",
        [invocationE],
      );

      const denial = yield* tx.transact(
        store.recordNoEffectDenial(
          intent(invocationA, true),
          "InvocationAuthorityDenied",
          fenceNow,
          fence,
          fenceNow,
        ),
      );
      const denialRow = yield* sql.unsafe<{
        effect_admission_state: string;
        settlement_kind: string;
        settlement_json: string;
        consumed_by: string | null;
      }>(
        `SELECT i.effect_admission_state, i.settlement_kind,
                i.settlement_json, a.consumed_by
           FROM tool_invocations i
           JOIN action_approvals a ON a.approval_id = i.approval_id
          WHERE i.invocation_id = ?`,
        [invocationA],
      );

      yield* tx.transact(
        store.recordIntent(intent(invocationB, false), fence, fenceNow),
      );
      yield* sql.unsafe(
        "UPDATE executions SET stop_requested_at = ? WHERE execution_id = ?",
        [fenceNow, executionId],
      );
      const stoppedGate = yield* tx.transact(
        store.admitEffect(
          invocationB,
          { controlBasisDigest: "basis" },
          fenceNow,
          fence,
        ),
      );
      const interrupted = yield* tx.transact(
        store.recordNoEffectInterruption(
          invocationB,
          fenceNow,
          fence,
          fenceNow,
        ),
      );
      const interruptionRow = yield* sql.unsafe<{
        effect_admission_state: string;
        settlement_kind: string | null;
      }>(
        "SELECT effect_admission_state, settlement_kind FROM tool_invocations WHERE invocation_id = ?",
        [invocationB],
      );
      yield* sql.unsafe(
        "UPDATE executions SET stop_requested_at = NULL WHERE execution_id = ?",
        [executionId],
      );
      yield* sql.unsafe(
        "UPDATE execution_leases SET expires_at = ? WHERE execution_id = ?",
        [fenceNow, executionId],
      );
      const expiredLeaseAdmission = yield* Effect.exit(
        tx.transact(store.admitEffect(invocationC, authority, fenceNow, fence)),
      );
      const stateAfterExpiredLease = yield* sql.unsafe<{
        effect_admission_state: string;
      }>(
        "SELECT effect_admission_state FROM tool_invocations WHERE invocation_id = ?",
        [invocationC],
      );

      return {
        staleWrite,
        staleRows: staleRows[0],
        staleConsume,
        approvalAfterStaleConsume,
        staleDenial,
        staleDenialRows: staleDenialRows[0],
        staleAdmission,
        stateAfterStaleAdmission: stateAfterStaleAdmission[0],
        admitted,
        staleSettlement,
        afterStaleSettlement: afterStaleSettlement[0],
        denial,
        denialRow: denialRow[0],
        stoppedGate,
        interrupted,
        interruptionRow: interruptionRow[0],
        expiredLeaseAdmission,
        stateAfterExpiredLease: stateAfterExpiredLease[0],
      };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.staleWrite)).toBe(true);
    expect(result.staleRows?.count).toBe(0);
    expect(Exit.isFailure(result.staleConsume)).toBe(true);
    expect(
      Option.isSome(result.approvalAfterStaleConsume) &&
        result.approvalAfterStaleConsume.value.consumedBy,
    ).toBeNull();
    expect(Exit.isFailure(result.staleDenial)).toBe(true);
    expect(result.staleDenialRows?.count).toBe(0);
    expect(Exit.isFailure(result.staleAdmission)).toBe(true);
    expect(result.stateAfterStaleAdmission?.effect_admission_state).toBe(
      "NotAdmitted",
    );
    expect(result.admitted).toEqual({ _tag: "Admitted" });
    expect(Exit.isFailure(result.staleSettlement)).toBe(true);
    expect(result.afterStaleSettlement).toEqual({
      settlement_kind: null,
      effect_admission_state: "MayHaveStarted",
    });
    expect(result.denial).toBeDefined();
    expect(result.denialRow).toEqual({
      effect_admission_state: "NotAdmitted",
      settlement_kind: "Denied",
      settlement_json: JSON.stringify({
        _tag: "Denied",
        reasonCode: "InvocationAuthorityDenied",
        projectionVersion: 1,
      }),
      consumed_by: null,
    });
    expect(result.stoppedGate).toEqual({ _tag: "ExecutionStopping" });
    expect(result.interrupted).toBe(true);
    expect(result.interruptionRow).toEqual({
      effect_admission_state: "NotAdmitted",
      settlement_kind: "Interrupted",
    });
    expect(Exit.isFailure(result.expiredLeaseAdmission)).toBe(true);
    expect(result.stateAfterExpiredLease?.effect_admission_state).toBe(
      "NotAdmitted",
    );
  });
});
