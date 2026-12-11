import {
  Actor,
  CommandId,
  MessageId,
  Principal,
  ProjectId,
  parse,
  Revision,
  WorkspaceId,
} from "@arbor/domain";
import { type ConversationResponseJob, TransactionScope } from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { makeCloseProjectHandler } from "../src/commands/project-management.js";
import { runConversationResponseTrigger } from "../src/conversation-response-runtime.js";

const PROJECT = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000d001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000d002");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000d003");
const HUMAN = parse(Principal)("user:local");
const ACTOR = parse(Actor)("user:local");
const NOW = "2026-12-11T01:00:00.000Z";

const txScope = Layer.succeed(TransactionScope, {
  session: { id: "unit-tx" },
}) as unknown as Layer.Layer<TransactionScope>;

const makeQueuedJob = (
  messageId: string,
  workspaceId: WorkspaceId,
): ConversationResponseJob => ({
  messageId: parse(MessageId)(messageId),
  projectId: PROJECT,
  rootWorkspaceId: workspaceId,
  state: { _tag: "Queued" },
  nextAttemptNo: 1,
  lastFailureClass: null,
  policyVersion: "v1",
  providerReasoning: null,
  revision: 0,
  createdAt: NOW,
  updatedAt: NOW,
});

describe("Unified conversation trigger & CloseProject multi-workspace cleanup", () => {
  it("admits Root + Child idle workspaces in parallel in one tick while holding a 2nd queued job on the same workspace", async () => {
    const jobRoot1 = makeQueuedJob(
      "msg_01950000-0000-7000-8000-00000000d010",
      ROOT_WS,
    );
    const jobRoot2 = makeQueuedJob(
      "msg_01950000-0000-7000-8000-00000000d011",
      ROOT_WS,
    );
    const jobChild1 = makeQueuedJob(
      "msg_01950000-0000-7000-8000-00000000d012",
      CHILD_WS,
    );

    const jobMap = new Map<string, ConversationResponseJob>([
      [jobRoot1.messageId, jobRoot1],
      [jobRoot2.messageId, jobRoot2],
      [jobChild1.messageId, jobChild1],
    ]);
    const admittedWorkspaces: string[] = [];

    const records = await Effect.runPromise(
      runConversationResponseTrigger(
        {
          gateway: {
            execute: (envelope: {
              readonly payload: { readonly workspaceId: string };
            }) => {
              admittedWorkspaces.push(envelope.payload.workspaceId);
              return Effect.succeed({
                resolution: { _tag: "Committed" as const, result: {} },
              });
            },
          } as never,
          jobs: {
            find: (messageId) =>
              Effect.succeed(
                jobMap.has(messageId)
                  ? Option.some(
                      jobMap.get(messageId) as ConversationResponseJob,
                    )
                  : Option.none(),
              ),
            listEligible: () =>
              Effect.succeed(
                Array.from(jobMap.values()).filter(
                  (j) => j.state._tag === "Queued",
                ),
              ),
            transition: ({ messageId, next }) => {
              jobMap.set(messageId, next);
              return Effect.succeed(next);
            },
          },
          attempts: {
            insert: () => Effect.void,
            list: () => Effect.succeed([]),
            settle: () => Effect.void,
          },
          projects: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  projectId: PROJECT,
                  name: "demo",
                  rootWorkspaceId: ROOT_WS,
                  lifecycle: "Open" as const,
                  revision: parse(Revision)(0),
                } as never),
              ),
          },
          executions: {
            findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
          },
          clock: { now: () => Effect.succeed(NOW) },
          tx: {
            transact: <A, E, R>(
              eff: Effect.Effect<A, E, R | TransactionScope>,
            ) => Effect.provide(eff, txScope) as never,
          },
          principal: HUMAN,
        },
        PROJECT,
      ),
    );

    expect(records).toHaveLength(3);
    expect(records[0]).toMatch(/^admitted:exe_/);
    expect(records[1]).toBe(`queued:${jobRoot2.messageId}`);
    expect(records[2]).toMatch(/^admitted:exe_/);
    expect(admittedWorkspaces).toEqual([ROOT_WS, CHILD_WS]);
    expect(jobMap.get(jobRoot1.messageId)?.state._tag).toBe("Running");
    expect(jobMap.get(jobChild1.messageId)?.state._tag).toBe("Running");
    // Second queued job on ROOT_WS remains queued until the first finishes
    expect(jobMap.get(jobRoot2.messageId)?.state._tag).toBe("Queued");
  });

  it("CloseProject cancels conversation_response_jobs across Root and all Child Workspaces", async () => {
    const rootJob = makeQueuedJob(
      "msg_01950000-0000-7000-8000-00000000d020",
      ROOT_WS,
    );
    const childJob: ConversationResponseJob = {
      ...makeQueuedJob("msg_01950000-0000-7000-8000-00000000d021", CHILD_WS),
      state: {
        _tag: "RetryScheduled",
        attemptNo: 1,
        nextEligibleAt: NOW,
        failureFingerprint: "transient:test",
      },
    };
    const allJobs = new Map<string, ConversationResponseJob>([
      [rootJob.messageId, rootJob],
      [childJob.messageId, childJob],
    ]);
    const consumedEntries: Array<{
      readonly workspaceId: WorkspaceId;
      readonly entryKey: string;
    }> = [];

    const handler = makeCloseProjectHandler({
      projects: {
        findById: () =>
          Effect.succeed(
            Option.some({
              projectId: PROJECT,
              name: "demo",
              rootWorkspaceId: ROOT_WS,
              lifecycle: "Open" as const,
              revision: parse(Revision)(0),
            } as never),
          ),
        closeIfRevision: () => Effect.void,
      } as never,
      workspaces: {
        listWorkspaceIdsByProject: () => Effect.succeed([ROOT_WS, CHILD_WS]),
      },
      executions: {
        findUnsettledExecutions: () => Effect.succeed([]),
      } as never,
      responseJobs: {
        listForWorkspace: (workspaceId) =>
          Effect.succeed(
            Array.from(allJobs.values()).filter(
              (job) => job.rootWorkspaceId === workspaceId,
            ),
          ),
        transition: ({ messageId, next }) => {
          allJobs.set(messageId, next);
          return Effect.succeed(next);
        },
      },
      inbox: {
        markConsumed: (workspaceId, entryKey) => {
          consumedEntries.push({ workspaceId, entryKey });
          return Effect.void;
        },
      },
      executableApprovals: {
        cancelForExecution: () => Effect.succeed([]),
      },
    });

    const outcome = await Effect.runPromise(
      Effect.provide(
        handler.execute(
          {
            commandType: "CloseProject",
            commandId: parse(CommandId)(
              "cmd_01950000-0000-7000-8000-00000000d030",
            ),
            projectId: PROJECT,
            actor: ACTOR,
            issuedAt: NOW,
            payload: {
              expectedRevision: parse(Revision)(0),
              confirmed: true,
            },
          },
          { _tag: "External", principal: HUMAN },
        ),
        txScope,
      ),
    );

    expect(outcome.ok).toBe(true);
    expect(allJobs.get(rootJob.messageId)?.state).toEqual({
      _tag: "Cancelled",
      reason: "ProjectClosed",
    });
    expect(allJobs.get(childJob.messageId)?.state).toEqual({
      _tag: "Cancelled",
      reason: "ProjectClosed",
    });
    expect(consumedEntries).toEqual([
      { workspaceId: ROOT_WS, entryKey: `humanmsg:${rootJob.messageId}` },
      { workspaceId: CHILD_WS, entryKey: `humanmsg:${childJob.messageId}` },
    ]);
  });
});
