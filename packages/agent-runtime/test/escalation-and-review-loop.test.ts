import { verifyBlockedActionRefs } from "@arbor/application";
import {
  ExecutionId,
  type InboxEntry,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type {
  AgentLoopStepActionRecord,
  AgentLoopStepRecord,
} from "@arbor/ports";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { makeBlockedSettlement } from "../src/agent-loop-actions.js";
import { decodeWaitControl } from "../src/control-decode-wait.js";
import { selectPendingInputPromotions } from "../src/safe-input-drain.js";

const EXEC = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789b1");
const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789b1");
const WS = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789b1");
const WORK = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789b1");
const SES = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789b1");
const TURN = parse(ProviderTurnId)("ptn_018f2b3c-4d5e-7abc-8def-0123456789b1");

describe("Escalation loop: WorkBlocked drain & unified CognitiveEscalation blockers", () => {
  it("drains WorkBlocked entries at freshDrain so Parent consumes Child blockers instead of spinning", () => {
    const blockedEntry: InboxEntry = {
      recipientWorkspaceId: WS,
      entryKey: String(EXEC),
      kind: "WorkBlocked",
      summary:
        "Child Work is blocked (ContractConflict): upstream schema missing",
      admittedAt: "2026-12-03T10:00:00.000Z",
    };
    const drained = selectPendingInputPromotions([blockedEntry], {
      freshDrain: true,
    });
    expect(drained).toEqual([{ entry: blockedEntry, delivery: "Queue" }]);
  });

  it("allows wait(Blocked) with blockerCategory ContractConflict or TrialExhausted without requiring a prior permission Denied action, and verifies pinned manifest", async () => {
    const decoded = await Effect.runPromise(
      decodeWaitControl(
        {
          callRef: "call_wait_1",
          toolName: "wait",
          argumentsJson: "{}",
          outputPosition: 0,
          providerTurnId: TURN,
        },
        {
          disposition: "Blocked",
          blockerCategory: "ContractConflict",
          request: "Clarify whether user.email can be null in V2 schema.",
          triedSummary:
            "Checked src/schema.ts (nullable) vs Work constraint #2 (non-null required); both cannot pass simultaneously.",
        },
      ),
    );
    expect(decoded.action).toMatchObject({
      _tag: "Wait",
      disposition: "Blocked",
      blockerCategory: "ContractConflict",
    });

    const step: AgentLoopStepRecord = {
      identity: { executionId: EXEC, logicalStepNo: 1, repairAttempt: 0 },
      providerTurnId: TURN,
      manifestId: "manifest_wait",
      state: "ActionsInProgress",
      nextActionIndex: 1,
      revision: 1,
      updatedAt: "2026-12-03T10:00:00.000Z",
    };
    const waitAction: AgentLoopStepActionRecord = {
      identity: step.identity,
      actionIndex: 0,
      logicalActionId: "lac_wait_0",
      callRef: "call_wait_1",
      routeKind: "Control",
      actionKind: "wait",
      inputHash: "wait-input-hash",
      state: "Pending",
      revision: 1,
      updatedAt: "2026-12-03T10:00:00.000Z",
    };
    const manifest = {
      executionId: EXEC,
      providerTurnId: TURN,
      logicalStepNo: 1,
      repairAttempt: 0,
      toolRoutes: [
        {
          name: "wait",
          route: "Control",
          stableId: "core.control.wait",
          version: "1",
          hash: "wait-hash",
        },
      ],
    };

    const deps = {
      input: {
        execution: {
          executionId: EXEC,
          projectId: PROJECT,
          workspaceId: WS,
          binding: {
            _tag: "WorkspaceExecution" as const,
            workspaceId: WS,
            episode: {
              _tag: "WorkEpisode" as const,
              workId: WORK,
              targetWorkRevision: 1 as never,
            },
          },
          sessionId: SES,
          admittedAt: "2026-12-03T10:00:00.000Z",
          stopRequestedAt: null,
          state: { status: "Active" as const, settlement: null },
        },
        context: {} as never,
      },
      tx: {
        transact: (effect: Effect.Effect<unknown, unknown, never>) => effect,
      },
      loopSteps: {
        find: () => Effect.succeed(Option.some(step)),
        listActions: () => Effect.succeed([waitAction]),
      },
      providerTurns: {
        findManifestByTurn: () =>
          Effect.succeed({
            manifestId: "manifest_wait",
            manifestJson: JSON.stringify(manifest),
            portableRequestJson: "{}",
          }),
      },
      inboxSequence: { currentSequence: () => Effect.succeed(5) },
      currentLoopStep: step,
      failure: (cause: unknown) => cause as never,
    };

    const settlement = await Effect.runPromise(
      makeBlockedSettlement(
        deps as never,
        "Clarify whether user.email can be null in V2 schema.",
        step,
        {
          blockerCategory: "ContractConflict",
          triedSummary:
            "Checked src/schema.ts (nullable) vs Work constraint #2 (non-null required); both cannot pass simultaneously.",
          loopAction: waitAction,
        },
      ).pipe(
        Effect.provideService(TransactionScope, {
          session: { id: "cognitive-blocker-test" },
        }),
      ),
    );

    expect(settlement).not.toBeNull();
    if (
      settlement !== null &&
      settlement._tag === "Completed" &&
      settlement.result._tag === "Blocked"
    ) {
      expect(settlement.result.failedActionRefs).toHaveLength(1);
      expect(settlement.result.failedActionRefs[0]?.terminalDenial).toEqual({
        _tag: "CognitiveEscalation",
        category: "ContractConflict",
        triedSummary:
          "Checked src/schema.ts (nullable) vs Work constraint #2 (non-null required); both cannot pass simultaneously.",
      });
      // And verifyBlockedActionRefs accepts the exact same ref!
      const verified = await Effect.runPromise(
        verifyBlockedActionRefs(
          {
            executionId: EXEC,
            refs: settlement.result.failedActionRefs,
          },
          {
            loopSteps: deps.loopSteps,
            providerTurns: deps.providerTurns,
          },
        ).pipe(
          Effect.provideService(TransactionScope, {
            session: { id: "verify-cognitive-blocker" },
          }),
        ),
      );
      expect(verified).toHaveLength(1);
    }
  });
});
