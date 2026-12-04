import {
  CommandGateway,
  newUuid7,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  ContextEpochNumber,
  DecisionId,
  ExecutionId,
  Principal,
  type Project,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  AgentExecutionStateStore,
  Clock,
  ControlApprovalStore,
  DecisionRequestStore,
  DomainEventJournal,
  ExecutableApprovalStore,
  ExecutionDriverPort,
  ExecutionRepository,
  ExecutionScheduler,
  IdGenerator,
  InboxProjectionStore,
  type LeaseRecord,
  LeaseService,
  RecoveryAttentionFactStore,
  RuntimeSafetyGate,
  TransactionPort,
  TransactionScope,
  WorkerDispatchPort,
  WorkReadmissionGateStore,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import { makeAdmitExecutionHandler } from "../src/commands/admit-execution.js";
import { consumeWorkspaceWake } from "../src/wake-consumer.js";

const projectId = parse(ProjectId)("prj_00000000-0000-7000-8000-000000000031");
const workspaceId = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000031",
);
const sessionId = parse(SessionId)("ses_00000000-0000-7000-8000-000000000031");
const executionId = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000031",
);
const decisionId = parse(DecisionId)(
  "dec_00000000-0000-7000-8000-000000000031",
);
const work1 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000031");
const work2 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000032");
const principal = parse(Principal)("system:execution-scheduler");
const commandId = parse(CommandId)("cmd_00000000-0000-7000-8000-000000000031");

const project = {
  projectId,
  name: "Decision readmission guard",
  rootWorkspaceId: workspaceId,
  lifecycle: "Open",
  revision: 0,
} as unknown as Project;

const workspace = {
  workspaceId,
  projectId,
  parentWorkspaceId: null,
  name: "Root",
  primarySessionId: sessionId,
  lifecycle: "Active",
  revision: 0,
} as unknown as Workspace;

describe("DecisionEpisode readmission guard", () => {
  it.effect(
    "makeAdmitExecutionHandler fails with DecisionReadmissionHeld when hasDecisionBlockingSource returns a hold",
    () =>
      Effect.gen(function* () {
        const payload = {
          _tag: "WorkspaceMain" as const,
          executionId,
          workspaceId,
          episode: {
            _tag: "DecisionEpisode" as const,
            decisionId,
            decisionKind: "SelectCurrentWork" as const,
            requestRevision: 0,
          },
        };
        const handler = makeAdmitExecutionHandler({
          projects: {
            findById: () => Effect.succeed(Option.some(project)),
          } as never,
          workspaces: {
            findById: () => Effect.succeed(Option.some(workspace)),
          } as never,
          sessions: {} as never,
          executions: {} as never,
          readmissionGate: {
            hasBlockingSource: () => Effect.succeed(Option.none()),
            hasDecisionBlockingSource: () =>
              Effect.succeed(
                Option.some({
                  sourceKind: "DecisionTerminalProviderFailure",
                  executionId: parse(ExecutionId)(
                    "exe_00000000-0000-7000-8000-000000000099",
                  ),
                  failureKind: "RequestRejected",
                }),
              ),
          },
        });

        const exit = yield* Effect.exit(
          handler
            .execute(
              {
                commandType: "AdmitExecution",
                commandId,
                projectId,
                actor: parse(Actor)("system:execution-scheduler"),
                issuedAt: "2026-12-04T00:00:00.000Z",
                payload,
                schemaVersion: "1",
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "AdmitExecution",
                  projectId,
                  actor: parse(Actor)("system:execution-scheduler"),
                  schemaVersion: "1",
                  payload,
                }),
                authority: {
                  _tag: "AdmitExecutionAuthority",
                  submissionOrigin: "System",
                  principal,
                  commandId,
                  semanticRequestFingerprint: semanticRequestFingerprint({
                    commandType: "AdmitExecution",
                    projectId,
                    actor: parse(Actor)("system:execution-scheduler"),
                    schemaVersion: "1",
                    payload,
                  }),
                  projectId,
                  commandKind: "AdmitExecution",
                  workspaceId,
                  bindingKind: "WorkspaceMain",
                },
              } as never,
              {
                _tag: "System",
                principal,
                causationRef: "execution-scheduler",
              },
            )
            .pipe(
              Effect.provideService(TransactionScope, {
                session: { id: "test" },
              } as never),
            ),
        );

        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(JSON.stringify(exit.cause)).toContain(
            '"_tag":"DecisionReadmissionHeld"',
          );
        }
      }),
  );

  it.effect(
    "consumeWorkspaceWake skips admitting a DecisionEpisode when WorkReadmissionGateStore holds it",
    () =>
      Effect.gen(function* () {
        let upsertedPending = 0;
        let admittedExecutions = 0;
        const expectedDecisionId = parse(DecisionId)(
          `dec_${newUuid7(
            "work-selection-decision",
            `${workspaceId}:${String(workspace.revision)}:${[work1, work2].join(",")}`,
          )}`,
        );

        const layer = Layer.mergeAll(
          Layer.succeed(TransactionPort, {
            transact: (effect) => effect as never,
          }),
          Layer.succeed(ExecutionScheduler, {
            reevaluate: () =>
              Effect.succeed({
                _tag: "RequestWorkSelection" as const,
                candidateWorkIds: [work1, work2],
              }),
            registerWorkWait: () => Effect.void,
            clearWorkWait: () => Effect.void,
            scheduleTimer: () => Effect.void,
            dueTimers: () => Effect.succeed([]),
          }),
          Layer.succeed(CommandGateway, {
            execute: () =>
              Effect.sync(() => {
                admittedExecutions += 1;
                return {
                  resolution: { _tag: "Committed" as const, result: {} },
                } as never;
              }),
          } as never),
          Layer.succeed(WorkspaceRepository, {
            findById: () => Effect.succeed(Option.some(workspace)),
          } as never),
          Layer.succeed(WorkRepository, {
            findById: () => Effect.succeed(Option.none()),
          } as never),
          Layer.succeed(Clock, {
            now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
          }),
          Layer.succeed(IdGenerator, {
            generate: () => Effect.succeed("seed-1" as never),
          }),
          Layer.succeed(DecisionRequestStore, {
            upsertPending: () =>
              Effect.sync(() => {
                upsertedPending += 1;
              }),
          } as never),
          Layer.succeed(InboxProjectionStore, {
            listUnconsumed: () => Effect.succeed([]),
          } as never),
          Layer.succeed(WorkReadmissionGateStore, {
            hasBlockingSource: () => Effect.succeed(Option.none()),
            hasDecisionBlockingSource: (input) =>
              Effect.succeed(
                input.decisionId === expectedDecisionId &&
                  input.requestRevision === 0
                  ? Option.some({
                      sourceKind: "DecisionTerminalProviderFailure",
                      executionId,
                      failureKind: "RequestRejected",
                    })
                  : Option.none(),
              ),
          }),
          Layer.succeed(ExecutionRepository, {} as never),
          Layer.succeed(AgentExecutionStateStore, {} as never),
          Layer.succeed(LeaseService, {
            acquire: () =>
              Effect.succeed({
                executionId,
                workerId: "w",
                workerIncarnationId: "i",
                generation: 1 as LeaseRecord["generation"],
                expiresAt: "2026-12-04T01:00:00.000Z",
                updatedAt: "2026-12-04T00:00:00.000Z",
              }),
          } as never),
          Layer.succeed(WorkerDispatchPort, {} as never),
          Layer.succeed(ExecutionDriverPort, {} as never),
          Layer.succeed(RuntimeSafetyGate, {} as never),
          Layer.succeed(RecoveryAttentionFactStore, {} as never),
          Layer.succeed(ControlApprovalStore, {} as never),
          Layer.succeed(ExecutableApprovalStore, {} as never),
          Layer.succeed(DomainEventJournal, {} as never),
        );

        void ContextEpochNumber;
        yield* consumeWorkspaceWake(
          workspaceId,
          { _tag: "WorkSelected" },
          principal,
        ).pipe(Effect.provide(layer));

        expect(upsertedPending).toBe(0);
        expect(admittedExecutions).toBe(0);
      }),
  );
});
