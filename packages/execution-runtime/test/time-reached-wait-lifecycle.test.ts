import {
  Actor,
  CommandId,
  createProject,
  createWorkspace,
  ExecutionId,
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
  ExecutionRepository,
  ExecutionScheduler,
  type SchedulerTimer,
  SchedulerTimerStore,
  TransactionPort,
  TransactionScope,
  WorkRepository,
  type WorkWait,
  WorkWaitStore,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import { makeSettleExecutionHandler } from "../src/commands/settle-execution.js";
import { fireDueTimers } from "../src/recovery-drive.js";

const projectId = parse(ProjectId)("prj_00000000-0000-7000-8000-000000000041");
const workspaceId = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000041",
);
const otherWorkspaceId = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000042",
);
const sessionId = parse(SessionId)("ses_00000000-0000-7000-8000-000000000041");
const executionId = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000041",
);
const work1 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000041");
const work2 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000042");
const orphanWorkId = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000043");
const principal = parse(Principal)("system:execution-scheduler");
const commandId = parse(CommandId)("cmd_00000000-0000-7000-8000-000000000041");

const episode = {
  _tag: "WorkEpisode" as const,
  workId: work1,
  targetWorkRevision: parse(WorkRevision)(0),
};

const activeExecution = {
  executionId,
  projectId,
  workspaceId,
  binding: workspaceEpisodeExecution(workspaceId, episode),
  sessionId,
  admittedAt: "2026-12-04T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active" as const, settlement: null },
};

describe("TimeReached Wait lifecycle", () => {
  it.effect(
    "SettleExecution schedules a normalized UTC SchedulerTimer alongside the WorkWait when Yielded on TimeReached",
    () =>
      Effect.gen(function* () {
        const upsertedWaits: WorkWait[] = [];
        const scheduledTimers: SchedulerTimer[] = [];
        const handler = makeSettleExecutionHandler({
          executions: {
            findById: () => Effect.succeed(Option.some(activeExecution)),
            settle: () => Effect.void,
          } as never,
          workWaits: {
            upsert: (wait) =>
              Effect.sync(() => {
                upsertedWaits.push(wait);
              }),
            findByWork: () => Effect.succeed(Option.none()),
            clear: () => Effect.void,
            listActive: () => Effect.succeed([]),
          },
          schedulerTimers: {
            schedule: (timer) =>
              Effect.sync(() => {
                scheduledTimers.push(timer);
              }),
          },
        });

        const settlement = {
          _tag: "Completed" as const,
          result: {
            _tag: "Yielded" as const,
            reason: "wait until cooldown instant",
            waitSpec: {
              mode: "Any" as const,
              conditions: [
                {
                  _tag: "TimeReached" as const,
                  instant: "2026-12-04T08:05:00+08:00",
                },
              ],
            },
          },
        };

        const result = yield* handler
          .execute(
            {
              commandType: "SettleExecution",
              commandId,
              projectId,
              actor: parse(Actor)("system:execution-scheduler"),
              issuedAt: "2026-12-04T00:00:00.000Z",
              payload: { executionId, settlement },
              schemaVersion: "1",
              semanticRequestFingerprint: "fp",
              authority: {
                _tag: "SettleExecutionAuthority",
                submissionOrigin: "ExecutionOrigin",
                principal,
                commandId,
                semanticRequestFingerprint: "fp",
                projectId,
                commandKind: "SettleExecution",
                executionId,
                fencingGeneration: 0,
              },
            } as never,
            {
              _tag: "ExecutionOrigin",
              principal,
              executionId,
              fencingGeneration: 0 as never,
              workerId: "w",
              workerIncarnationId: "i",
            },
          )
          .pipe(
            Effect.provideService(TransactionScope, {
              session: { id: "test" },
            } as never),
          );

        expect(result.ok).toBe(true);
        expect(upsertedWaits).toHaveLength(1);
        expect(scheduledTimers).toEqual([
          {
            timerId: `tmr_work_${work1}_0`,
            workspaceId,
            workId: work1,
            kind: "TimeReached",
            fireAt: "2026-12-04T00:05:00.000Z",
            createdAt: "2026-12-04T00:00:00.000Z",
          },
        ]);
      }),
  );

  it.effect(
    "fireDueTimers clears satisfied TimeReached rows (including orphaned waits) from work_waits, preserves future waits, and wakes owners",
    () =>
      Effect.gen(function* () {
        const waits = new Map<WorkId, WorkWait>([
          [
            work1,
            {
              workId: work1,
              waitSpec: {
                mode: "Any",
                conditions: [
                  { _tag: "TimeReached", instant: "2026-12-04T00:05:00.000Z" },
                ],
              },
              registeredAt: "2026-12-04T00:00:00.000Z",
              updatedAt: "2026-12-04T00:00:00.000Z",
            },
          ],
          [
            work2,
            {
              workId: work2,
              waitSpec: {
                mode: "Any",
                conditions: [
                  { _tag: "TimeReached", instant: "2026-12-04T00:30:00.000Z" },
                ],
              },
              registeredAt: "2026-12-04T00:00:00.000Z",
              updatedAt: "2026-12-04T00:00:00.000Z",
            },
          ],
          [
            orphanWorkId,
            {
              workId: orphanWorkId,
              waitSpec: {
                mode: "Any",
                conditions: [
                  { _tag: "TimeReached", instant: "2026-12-04T00:09:00.000Z" },
                ],
              },
              registeredAt: "2026-12-04T00:00:00.000Z",
              updatedAt: "2026-12-04T00:00:00.000Z",
            },
          ],
        ]);
        const timers = new Map<string, SchedulerTimer>([
          [
            `tmr_work_${work1}_0`,
            {
              timerId: `tmr_work_${work1}_0`,
              workspaceId,
              workId: work1,
              kind: "TimeReached",
              fireAt: "2026-12-04T00:05:00.000Z",
              createdAt: "2026-12-04T00:00:00.000Z",
            },
          ],
          [
            `tmr_work_${work2}_0`,
            {
              timerId: `tmr_work_${work2}_0`,
              workspaceId,
              workId: work2,
              kind: "TimeReached",
              fireAt: "2026-12-04T00:30:00.000Z",
              createdAt: "2026-12-04T00:00:00.000Z",
            },
          ],
        ]);
        const reevaluatedWorkspaces: WorkspaceId[] = [];
        void createProject;
        void createWorkspace;

        const layer = Layer.mergeAll(
          Layer.succeed(TransactionPort, {
            transact: (effect) => effect as never,
          }),
          Layer.succeed(Clock, {
            now: () => Effect.succeed("2026-12-04T00:10:00.000Z"),
          }),
          Layer.succeed(SchedulerTimerStore, {
            schedule: (timer) =>
              Effect.sync(() => {
                timers.set(timer.timerId, timer);
              }),
            due: (now) =>
              Effect.sync(() =>
                [...timers.values()].filter((t) => t.fireAt <= now),
              ),
            cancel: (timerId) =>
              Effect.sync(() => {
                timers.delete(timerId);
              }),
          }),
          Layer.succeed(WorkWaitStore, {
            upsert: (wait) =>
              Effect.sync(() => {
                waits.set(wait.workId, wait);
              }),
            findByWork: (id) =>
              Effect.succeed(Option.fromNullishOr(waits.get(id))),
            clear: (id) =>
              Effect.sync(() => {
                waits.delete(id);
              }),
            listActive: () => Effect.sync(() => [...waits.values()]),
          }),
          Layer.succeed(WorkRepository, {
            findById: (id: WorkId) =>
              Effect.succeed(
                id === orphanWorkId
                  ? Option.some({
                      workId: orphanWorkId,
                      workspaceId: otherWorkspaceId,
                    } as never)
                  : id === work1 || id === work2
                    ? Option.some({
                        workId: id,
                        workspaceId,
                      } as never)
                    : Option.none(),
              ),
          } as never),
          Layer.succeed(ExecutionScheduler, {
            reevaluate: (wsId) =>
              Effect.sync(() => {
                reevaluatedWorkspaces.push(wsId);
                return { _tag: "Idle" as const };
              }),
            registerWorkWait: () => Effect.void,
            clearWorkWait: () => Effect.void,
            scheduleTimer: () => Effect.void,
            dueTimers: () => Effect.succeed([]),
          }),
          Layer.succeed(ExecutionRepository, {} as never),
        );

        const fired = yield* fireDueTimers.pipe(Effect.provide(layer));

        expect(fired.map((t) => t.timerId)).toEqual([`tmr_work_${work1}_0`]);
        expect(timers.has(`tmr_work_${work1}_0`)).toBe(false);
        expect(timers.has(`tmr_work_${work2}_0`)).toBe(true);
        expect(waits.has(work1)).toBe(false);
        expect(waits.has(orphanWorkId)).toBe(false);
        expect(waits.has(work2)).toBe(true);
        expect(reevaluatedWorkspaces.sort()).toEqual(
          [workspaceId, otherWorkspaceId].sort(),
        );
      }),
  );
});
