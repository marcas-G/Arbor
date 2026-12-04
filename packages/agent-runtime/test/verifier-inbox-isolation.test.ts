import { InputPromotionService } from "@arbor/application";
import {
  type Execution,
  ExecutionId,
  executionBound,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  Clock,
  ConversationCheckpointStore,
  DecisionRequestStore,
  ExecutionDriverPort,
  InboxProjectionStore,
  RecoveryEvidenceStore,
  SessionRepository,
  ToolInvocationStore,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import { AgentLoopDriverLive } from "../src/agent-loop-driver.js";
import { ModelDecisionService } from "../src/model-decision-service.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789e1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789e1");
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789e1");
const principal = parse(Principal)("worker:verifier-isolation-test");

const runWithBinding = async (binding: Execution["binding"]) => {
  const listUnconsumedSpy = vi.fn(() =>
    Effect.succeed([
      {
        workspaceId,
        entryKey: "msg:guide:1",
        kind: "Message",
        envelopeKind: "Guide",
        summary: "Pending Guide envelope",
        admittedAt: "2026-12-03T12:00:00.000Z",
        inboxSequence: 1,
        consumedAt: null,
        consumedByExecutionId: null,
      },
    ]),
  );
  const promoteInboxSpy = vi.fn(() =>
    Effect.succeed({ sequence: 1, inserted: true }),
  );

  const deps = Layer.mergeAll(
    Layer.succeed(ModelDecisionService, {
      forExecution: () =>
        Effect.succeed({
          currentControlBasis: () => Effect.succeed({} as never),
          decide: () =>
            Effect.succeed({
              _tag: "Settle" as const,
              settlement: {
                _tag: "Completed" as const,
                result: { _tag: "Yielded" as const },
              },
            }),
        }),
    } as never),
    Layer.succeed(SessionRepository, {
      findById: () => Effect.succeed(Option.none()),
      listEntries: () => Effect.succeed([]),
      findEntries: () => Effect.succeed([]),
      appendEntryIdempotent: () => Effect.succeed({ inserted: false }),
    } as never),
    Layer.succeed(TransactionPort, {
      transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
        Effect.provideService(eff, TransactionScope, {} as never),
    } as never),
    Layer.succeed(InboxProjectionStore, {
      listUnconsumed: listUnconsumedSpy,
      currentSequence: () => Effect.succeed(1),
    } as never),
    Layer.succeed(InputPromotionService, {
      promoteInbox: promoteInboxSpy,
    } as never),
    Layer.succeed(ConversationCheckpointStore, {
      findCurrent: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(DecisionRequestStore, {
      listByExecution: () => Effect.succeed([]),
    } as never),
    Layer.succeed(ToolInvocationStore, {
      listByExecution: () => Effect.succeed([]),
    } as never),
    Layer.succeed(RecoveryEvidenceStore, {
      listByExecution: () => Effect.succeed([]),
    } as never),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-03T12:00:00.000Z"),
    } as never),
  );

  const execution: Execution = {
    executionId,
    projectId,
    workspaceId,
    binding,
    sessionId,
    admittedAt: "2026-12-03T12:00:00.000Z",
    stopRequestedAt: null,
    state: { status: "Active", settlement: null },
  };

  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const driver = yield* ExecutionDriverPort;
      return yield* driver.drive({
        execution,
        agentExecutionState: {
          executionId,
          focus: { _tag: "Work", workId },
          wakeReason: { _tag: "WorkSelected" },
          currentMode: "execute",
          activeSkillRefs: [],
          turnNo: 0,
          recentDirectiveRefs: [],
          recentActionFingerprints: [],
          updatedAt: "2026-12-03T12:00:00.000Z",
        } as never,
        wakeReason: { _tag: "WorkSelected" },
        context: {
          _tag: "ExecutionOrigin",
          principal,
          executionId,
          fencingGeneration: 0 as never,
          workerId: "w-test",
          workerIncarnationId: "inc-test",
        } as never,
        safetyGate: {
          admitActivity: () => Effect.succeed("Continue" as const),
        } as never,
      });
    }).pipe(Effect.provide(AgentLoopDriverLive().pipe(Layer.provide(deps)))),
  );

  return { outcome, listUnconsumedSpy, promoteInboxSpy };
};

describe("AgentLoopDriver ExecutionBound verifier inbox isolation", () => {
  it("never promotes Workspace Inbox entries during ExecutionBoundAgentBinding runs", async () => {
    const verifier = await runWithBinding(
      executionBound("IndependentVerifier", executionId),
    );
    expect(verifier.outcome._tag).toBe("Completed");
    expect(verifier.listUnconsumedSpy).not.toHaveBeenCalled();
    expect(verifier.promoteInboxSpy).not.toHaveBeenCalled();
  });

  it("promotes Workspace Inbox entries during WorkspaceExecution runs", async () => {
    const work = await runWithBinding(
      workspaceEpisodeExecution(workspaceId, {
        _tag: "WorkEpisode",
        workId,
        targetWorkRevision: parse(WorkRevision)(0),
      }),
    );
    expect(work.outcome._tag).toBe("Completed");
    expect(work.listUnconsumedSpy).toHaveBeenCalledTimes(1);
    expect(work.promoteInboxSpy).toHaveBeenCalledTimes(1);
  });
});
