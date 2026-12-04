import {
  ExecutionId,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import type { TransactionPortService } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { verificationWaitEligibilityHandler } from "../src/runtime/control-actions/verification.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789d1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const otherWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789d2",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789d1");
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789d1");
const turnId = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const principal = parse(Principal)("system:agent");

const execution = {
  executionId,
  projectId,
  workspaceId,
  binding: workspaceEpisodeExecution(workspaceId, {
    _tag: "WorkEpisode",
    workId,
    targetWorkRevision: parse(WorkRevision)(0),
  }),
  sessionId,
  admittedAt: "2026-12-04T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active" as const, settlement: null },
};

const tx: TransactionPortService = {
  transact: (effect) => effect as never,
};

describe("verificationWaitEligibilityHandler InboxAdvanced sequence binding", () => {
  it("binds omitted observedSequence from inbox.currentSequence(execution.workspaceId)", async () => {
    const handler = verificationWaitEligibilityHandler({
      works: { findById: () => Effect.succeed(Option.none()) } as never,
      workspaces: { findById: () => Effect.succeed(Option.none()) } as never,
      verifications: { listByWork: () => Effect.succeed([]) } as never,
      inbox: {
        currentSequence: (ws: WorkspaceId) =>
          Effect.succeed(ws === workspaceId ? 14 : 99),
      },
      tx,
      blockedWaitEnabled: true,
    } as never);

    const outcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "Wait",
          disposition: "Yielded",
          reason: "wait for peer reply",
          waitSpec: {
            mode: "Any",
            conditions: [
              {
                _tag: "InboxAdvanced",
                workspaceId,
              } as never,
            ],
          },
        },
        invocation: {
          callRef: "call_1",
          toolName: "wait",
          argumentsJson: "{}",
          outputPosition: 0,
          providerTurnId: turnId,
        },
        execution,
        context: {
          _tag: "System",
          principal,
          causationRef: "test",
        },
      }),
    );

    expect(outcome).toEqual({
      _tag: "Settle",
      settlement: {
        _tag: "Completed",
        result: {
          _tag: "Yielded",
          reason: "wait for peer reply",
          waitSpec: {
            mode: "Any",
            conditions: [
              {
                _tag: "InboxAdvanced",
                workspaceId,
                observedSequence: 14,
              },
            ],
          },
        },
      },
    });
  });

  it("rejects omitted observedSequence targeting another Workspace", async () => {
    const handler = verificationWaitEligibilityHandler({
      works: { findById: () => Effect.succeed(Option.none()) } as never,
      workspaces: { findById: () => Effect.succeed(Option.none()) } as never,
      verifications: { listByWork: () => Effect.succeed([]) } as never,
      inbox: {
        currentSequence: () => Effect.succeed(14),
      },
      tx,
      blockedWaitEnabled: true,
    } as never);

    const exit = await Effect.runPromise(
      Effect.exit(
        handler.handle({
          action: {
            _tag: "Wait",
            disposition: "Yielded",
            reason: "wait on foreign inbox",
            waitSpec: {
              mode: "Any",
              conditions: [
                {
                  _tag: "InboxAdvanced",
                  workspaceId: otherWorkspaceId,
                } as never,
              ],
            },
          },
          invocation: {
            callRef: "call_2",
            toolName: "wait",
            argumentsJson: "{}",
            outputPosition: 0,
            providerTurnId: turnId,
          },
          execution,
          context: {
            _tag: "System",
            principal,
            causationRef: "test",
          },
        }),
      ),
    );

    expect(exit._tag).toBe("Failure");
  });
});
