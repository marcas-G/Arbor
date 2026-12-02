import { CommandGateway } from "@arbor/application";
import {
  ExecutionId,
  parse,
  providerTurnInferenceId,
  WorkspaceId,
} from "@arbor/domain";
import { Clock, TransactionPort, WorkspaceRepository } from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { assignWorkHandler } from "../src/runtime/control-actions.js";
import {
  claimCompletionTurn,
  context,
  declareDependencyTurn,
  dependencyId,
  executionId,
  manualWaitTurn,
  mixedSelfVerificationAndDependencyWaitTurn,
  oldRevisionSelfVerificationWaitTurn,
  projectId,
  proposeChildTurn,
  runTurns,
  seed,
  selfVerificationWaitTurn,
  sessionId,
  setupDatabaseApp,
  spawnSpecialistTurn,
  workId,
  workspaceId,
} from "./claim-completion-support.js";

let fixtureFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
let fixture:
  | ReturnType<NonNullable<typeof fixtureFactory>["create"]>
  | undefined;

beforeAll(async () => {
  fixtureFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".wave2-schema44-",
  });
}, 120_000);

beforeEach(() => {
  if (fixtureFactory === undefined)
    throw new Error("Schema 42 factory is missing");
  fixture = fixtureFactory.create();
});

const cleanupFixture = () => {
  const current = fixture;
  fixture = undefined;
  try {
    current?.cleanup();
  } finally {
    fixture = undefined;
  }
};

const setupApp = (turns: ReadonlyArray<ReadonlyArray<unknown>>) =>
  setupDatabaseApp(fixture?.databaseFilename, turns);

describe("Wave 2 — model-facing control actions through the adopted route", () => {
  it("AssignWork binds ids, revisions and predecessor provenance in Runtime", async () => {
    const { app } = setupApp([]);
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const handler = assignWorkHandler({
            gateway: yield* CommandGateway,
            workspaces: yield* WorkspaceRepository,
            clock: yield* Clock,
            tx: yield* TransactionPort,
          });
          const outcome = yield* handler.handle({
            action: {
              _tag: "AssignWork",
              objective: "produce an independently verified release report",
              why: "the parent Work needs a bounded report outcome",
              constraints: ["cite exact evidence"],
              completionExpectation:
                "one report with exact evidence references",
              verificationMission: {
                goal: "verify the assigned release report",
                criteria: [
                  {
                    criterionId: "report-evidence",
                    requirement: "the report exists and cites exact evidence",
                    required: true,
                  },
                ],
                riskRequirements: ["uncited claims fail verification"],
              },
              reason: "delegate a bounded outcome from the current parent Work",
            },
            invocation: {
              providerTurnId: providerTurnInferenceId(
                parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
                0,
              ),
              outputPosition: 0,
              callRef: "assign-call",
              toolName: "assign_work",
              argumentsJson: "{}",
            },
            execution: {
              executionId,
              projectId,
              workspaceId,
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId,
                episode: {
                  _tag: "WorkEpisode",
                  workId,
                  targetWorkRevision: 0 as never,
                },
              },
              sessionId,
              admittedAt: "t",
              stopRequestedAt: null,
              state: { status: "Active", settlement: null },
            },
            context,
          });
          const sql = yield* SqlClient;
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
          return { outcome, assignedWorks };
        }),
        app,
      ),
    );
    expect(result.outcome._tag).toBe("Observation");
    expect(result.assignedWorks).toHaveLength(1);
    const assigned = result.assignedWorks[0];
    expect(assigned?.work_id).toMatch(/^wrk_/);
    expect(assigned?.workspace_id).toBe(workspaceId);
    expect(assigned?.objective).toContain("release report");
    expect(JSON.parse(assigned?.provenance ?? "{}")).toEqual({
      predecessorWorkId: workId,
      reason: "delegate a bounded outcome from the current parent Work",
    });
    expect(JSON.parse(assigned?.verification_mission ?? "{}").criteria).toEqual(
      [
        expect.objectContaining({
          criterionId: "report-evidence",
          required: true,
        }),
      ],
    );
  });

  it("MAC-binds RootConversation AssignWork to the current Workspace", async () => {
    const { app } = setupApp([]);
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const handler = assignWorkHandler({
            gateway: yield* CommandGateway,
            workspaces: yield* WorkspaceRepository,
            clock: yield* Clock,
            tx: yield* TransactionPort,
          });
          const baseAction = {
            _tag: "AssignWork" as const,
            objective: "research a bounded strategy without live trading",
            why: "the user requested a durable research outcome",
            constraints: ["do not place real orders"],
            completionExpectation: "an evidence-backed research report",
            verificationMission: {
              goal: "verify the research report and the no-trading constraint",
              criteria: [
                {
                  criterionId: "report",
                  requirement: "the report exists and cites evidence",
                  required: true,
                },
              ],
              riskRequirements: ["no real order execution"],
            },
            reason: "start the bounded goal from the root conversation",
          };
          const conversationExecution = {
            executionId,
            projectId,
            workspaceId,
            binding: {
              _tag: "WorkspaceExecution" as const,
              workspaceId,
              episode: {
                _tag: "ConversationResponseEpisode" as const,
                messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789b2" as never,
                responseJobRevision: 0,
              },
            },
            sessionId,
            admittedAt: "t",
            stopRequestedAt: null,
            state: {
              status: "Active" as const,
              settlement: null,
            },
          };
          const rejected = yield* Effect.flip(
            handler.handle({
              action: {
                ...baseAction,
                targetWorkspaceId: parse(WorkspaceId)(
                  "ws_018f2b3c-4d5e-7abc-8def-0123456789b3",
                ),
              },
              invocation: {
                providerTurnId: providerTurnInferenceId(
                  parse(ExecutionId)(
                    "exe_018f2b3c-4d5e-7abc-8def-0123456789a2",
                  ),
                  0,
                ),
                outputPosition: 0,
                callRef: "root-assign-rejected",
                toolName: "assign_work",
                argumentsJson: "{}",
              },
              execution: conversationExecution,
              context,
            }),
          );
          const accepted = yield* handler.handle({
            action: baseAction,
            invocation: {
              providerTurnId: providerTurnInferenceId(
                parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a3"),
                0,
              ),
              outputPosition: 0,
              callRef: "root-assign-accepted",
              toolName: "assign_work",
              argumentsJson: "{}",
            },
            execution: conversationExecution,
            context,
          });
          const sql = yield* SqlClient;
          const works = yield* sql.unsafe<{
            workspace_id: string;
            provenance: string;
            constraints: string;
          }>(
            "SELECT workspace_id, provenance, constraints FROM works WHERE work_id <> ?",
            [workId],
          );
          return { rejected, accepted, works };
        }),
        app,
      ),
    );
    expect(result.rejected).toMatchObject({
      _tag: "AgentActionRejected",
      code: "action/target-unavailable",
      correction: "RetryWithChangedInput",
    });
    expect(result.accepted._tag).toBe("Observation");
    expect(result.works).toHaveLength(1);
    expect(result.works[0]?.workspace_id).toBe(workspaceId);
    expect(JSON.parse(result.works[0]?.provenance ?? "{}")).toEqual({
      predecessorWorkId: null,
      reason: "start the bounded goal from the root conversation",
    });
    expect(JSON.parse(result.works[0]?.constraints ?? "[]")).toContain(
      "do not place real orders",
    );
  });

  it("ClaimCompletion settles Completed(CompletionClaimed) and keeps the Work Open", async () => {
    const { app } = setupApp([claimCompletionTurn]);
    const result = await Effect.runPromise(
      Effect.provide(runTurns([claimCompletionTurn]), app),
    ).finally(cleanupFixture);
    expect(result.settlement).toEqual({
      _tag: "Completed",
      result: {
        _tag: "CompletionClaimed",
        workRevision: 0,
        claimRef: expect.stringMatching(/^clm_[0-9a-f-]+$/) as string,
      },
    });
    expect(result.work[0]?.lifecycle).toBe("Open");
    expect(result.waits).toHaveLength(1);
    expect(result.waits[0]?.work_id).toBe(workId);
    expect(JSON.parse(result.waits[0]?.conditions_json ?? "[]")).toEqual([
      {
        _tag: "VerificationChanged",
        workId,
        targetWorkRevision: 0,
      },
    ]);
    expect(result.workspaces).toHaveLength(1);
  }, 120_000);

  it("rejects a same-Work VerificationChanged self-wait without a verifier source and continues the Work loop", async () => {
    const { app } = setupApp([selfVerificationWaitTurn, claimCompletionTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([selfVerificationWaitTurn, claimCompletionTurn]),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "CompletionClaimed" },
    });
    expect(result.work[0]?.lifecycle).toBe("Open");
    expect(result.loopActions).toHaveLength(2);
    expect(result.loopActions[0]).toMatchObject({
      action_kind: "wait",
      state: "Applied",
    });
    expect(result.loopActions[0]?.disposition_json).toContain(
      "ModelUsable:action/precondition",
    );
    expect(result.loopActions[1]).toMatchObject({
      action_kind: "claim_completion",
    });
    const firstCursor = result.loopActions[0];
    const nextCursor = result.loopActions[1];
    expect(firstCursor).toBeDefined();
    expect(nextCursor).toBeDefined();
    expect(
      nextCursor !== undefined &&
        firstCursor !== undefined &&
        (nextCursor.logical_step_no > firstCursor.logical_step_no ||
          (nextCursor.logical_step_no === firstCursor.logical_step_no &&
            (nextCursor.repair_attempt > firstCursor.repair_attempt ||
              (nextCursor.repair_attempt === firstCursor.repair_attempt &&
                nextCursor.action_index > firstCursor.action_index)))),
    ).toBe(true);
    expect(result.waits).toHaveLength(1);
    expect(result.waits[0]?.work_id).toBe(workId);
    expect(JSON.parse(result.waits[0]?.conditions_json ?? "[]")).toEqual([
      {
        _tag: "VerificationChanged",
        workId,
        targetWorkRevision: 0,
      },
    ]);
  }, 120_000);

  it("preserves independently producible Dependency and Inbox alternatives in a mixed Any Wait", async () => {
    const { app } = setupApp([mixedSelfVerificationAndDependencyWaitTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([mixedSelfVerificationAndDependencyWaitTurn], {
          withDependency: true,
        }),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "Yielded" },
    });
    expect(result.dependencies).toHaveLength(1);
    expect(result.waits).toHaveLength(1);
    expect(JSON.parse(result.waits[0]?.conditions_json ?? "[]")).toEqual([
      {
        _tag: "VerificationChanged",
        workId,
        targetWorkRevision: 0,
      },
      { _tag: "DependencyChanged", dependencyId, observedRevision: 0 },
      { _tag: "InboxAdvanced", workspaceId, observedSequence: 0 },
    ]);
  }, 120_000);

  it("allows a same-Work VerificationChanged wait when the exact Verification is Open", async () => {
    const { app } = setupApp([selfVerificationWaitTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([selfVerificationWaitTurn], { verificationStates: ["Open"] }),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "Yielded" },
    });
    expect(result.waits).toHaveLength(1);
    expect(JSON.parse(result.waits[0]?.conditions_json ?? "[]")).toEqual([
      {
        _tag: "VerificationChanged",
        workId,
        targetWorkRevision: 0,
      },
    ]);
    expect(result.loopActions[0]?.disposition_json).toContain(
      "ExecutionSettlement:Completed",
    );
  }, 120_000);

  it("prefers an Open Verification over concluded history for the same revision", async () => {
    const { app } = setupApp([selfVerificationWaitTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([selfVerificationWaitTurn], {
          verificationStates: ["Concluded", "Open"],
        }),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "Yielded" },
    });
    expect(result.waits).toHaveLength(1);
  }, 120_000);

  it("returns a model-usable result when the exact Work revision's Verification already concluded", async () => {
    const { app } = setupApp([selfVerificationWaitTurn, claimCompletionTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([selfVerificationWaitTurn, claimCompletionTurn], {
          verificationStates: ["Concluded"],
        }),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "CompletionClaimed" },
    });
    expect(result.loopActions[0]?.disposition_json).toContain(
      "ModelUsable:action/precondition",
    );
  }, 120_000);

  it("does not treat another revision of the same Work as an independent Wait source", async () => {
    const { app } = setupApp([
      oldRevisionSelfVerificationWaitTurn,
      claimCompletionTurn,
    ]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([oldRevisionSelfVerificationWaitTurn, claimCompletionTurn]),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "CompletionClaimed" },
    });
    expect(result.loopActions[0]?.disposition_json).toContain(
      "ModelUsable:action/precondition",
    );
  }, 120_000);

  it("rejects a same-Work VerificationChanged wait from a stale non-current WorkEpisode", async () => {
    const { app } = setupApp([selfVerificationWaitTurn, manualWaitTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([selfVerificationWaitTurn, manualWaitTurn], {
          advanceWorkRevisionAfterAdmission: true,
        }),
        app,
      ),
    ).finally(cleanupFixture);

    expect(result.work[0]?.revision).toBe(1);
    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: {
        _tag: "Yielded",
        waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
      },
    });
    expect(result.loopActions[0]?.disposition_json).toContain(
      "ModelUsable:action/precondition",
    );
    expect(JSON.parse(result.waits[0]?.conditions_json ?? "[]")).toEqual([
      { _tag: "Manual" },
    ]);
  }, 120_000);

  it("MAC-exposes governed ProposeChildWorkspace without creating the child before approval", async () => {
    const { app } = setupApp([proposeChildTurn]);
    const databaseFilename =
      fixture?.databaseFilename ?? "<fixture unavailable>";
    const result = await Effect.runPromise(
      Effect.provide(runTurns([proposeChildTurn]), app),
    )
      .finally(cleanupFixture)
      .catch((cause: unknown) => {
        let serializedCause: string;
        try {
          serializedCause = JSON.stringify(cause) ?? String(cause);
        } catch {
          serializedCause = String(cause);
        }
        throw new Error(
          `MAC-P2 ProposeChildWorkspace failed for schema-42 primary ${databaseFilename}: ${serializedCause}`,
          { cause },
        );
      });
    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "Yielded" },
    });
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]?.state).toBe("Pending");
    expect(result.proposals[0]?.proposal_json).toContain("data-pipeline");
    expect(result.inbox).toEqual([
      expect.objectContaining({
        entry_key: expect.stringMatching(/^gov:fpr_.+:1$/),
        kind: "Governance",
        consumed_at: null,
      }),
    ]);
    expect(result.workspaces).toHaveLength(1);
  }, 120_000);

  it("MAC-hides legacy SpawnSpecialist from WorkEpisode new writes", async () => {
    const { app } = setupApp([spawnSpecialistTurn]);
    const result = await Effect.runPromise(
      Effect.provide(runTurns([spawnSpecialistTurn]), app),
    ).finally(cleanupFixture);
    // UnknownTool returns a recoverable ToolResult error instead of killing
    // the Execution, and legacy SpawnSpecialist never writes specialist state.
    expect(result.settlement._tag).not.toBe("CompletionClaimed");
    expect(result.specialists).toHaveLength(0);
    expect(result.workspaces).toHaveLength(1);
  }, 120_000);

  it("MAC-exposes DeclareDependency and persists an Unsatisfied exact contract", async () => {
    const { app } = setupApp([declareDependencyTurn]);
    const result = await Effect.runPromise(
      Effect.provide(
        runTurns([declareDependencyTurn], { withAnyProducerEvidence: true }),
        app,
      ),
    ).finally(cleanupFixture);
    expect(result.settlement).toMatchObject({
      _tag: "Completed",
      result: { _tag: "Yielded" },
    });
    expect(result.dependencies).toHaveLength(1);
    const dependency = result.dependencies[0];
    expect(dependency?.consumer_work_id).toBe(workId);
    expect(dependency?.state).toBe("Unsatisfied");
    expect(dependency?.dependency_id).toMatch(/^dep_/);
  }, 120_000);
});

afterEach(cleanupFixture);

afterAll(() => {
  fixtureFactory?.cleanup();
  fixtureFactory = undefined;
});
