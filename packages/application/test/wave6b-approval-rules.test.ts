import {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeResolveControlApprovalHandler,
  makeResolveExecutableApprovalHandler,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789e1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789e1");
const humanPrincipal = parse(Principal)("user:wave6b");

describe("Wave 6B approval persistence for prefix shell, MCP tools, and assign_work", () => {
  it("persists shell Prefix pattern and MCP tool name rules via ResolveExecutableApproval", async () => {
    const savedRules: WorkspacePermissionRule[] = [];
    const approvals = new Map<string, Record<string, unknown>>([
      [
        "eap_prefix",
        {
          approvalId: "eap_prefix",
          projectId,
          workspaceId,
          executionId,
          invocationId: "inv_prefix" as never,
          toolName: "shell",
          toolVersion: "3",
          argumentsJson: JSON.stringify({
            command: "git push origin feature/wave6b",
          }),
          actionDigest: "digest_1",
          targetResourceSpaceIds: [`ws:${workspaceId}`],
          requestedCapabilities: ["shell:exec"],
          sideEffectSemantics: "Reconcilable" as const,
          controlBasisDigest: "cb_1",
          state: "Pending" as const,
          revision: 0,
          requestedAt: "2026-12-09T00:00:00.000Z",
          expiresAt: "2026-12-09T01:00:00.000Z",
          decidedAt: null,
          decidedBy: null,
          decisionReason: null,
          consumedAt: null,
          consumedBy: null,
        },
      ],
      [
        "eap_mcp",
        {
          approvalId: "eap_mcp",
          projectId,
          workspaceId,
          executionId,
          invocationId: "inv_mcp" as never,
          toolName: "mcp__github__create_issue",
          toolVersion: "1",
          argumentsJson: JSON.stringify({ title: "bug" }),
          actionDigest: "digest_2",
          targetResourceSpaceIds: [`ws:${workspaceId}`],
          requestedCapabilities: ["mcp:write"],
          sideEffectSemantics: "Reconcilable" as const,
          controlBasisDigest: "cb_2",
          state: "Pending" as const,
          revision: 0,
          requestedAt: "2026-12-09T00:00:00.000Z",
          expiresAt: "2026-12-09T01:00:00.000Z",
          decidedAt: null,
          decidedBy: null,
          decisionReason: null,
          consumedAt: null,
          consumedBy: null,
        },
      ],
    ]);

    const handler = makeResolveExecutableApprovalHandler({
      approvals: {
        findById: (id) =>
          Effect.succeed(Option.fromNullishOr(approvals.get(id) as never)),
        decide: (input) => {
          const cur = approvals.get(input.approvalId);
          if (cur === undefined) return Effect.succeed(Option.none());
          const updated = {
            ...cur,
            state: "Approved" as const,
            revision: 1,
            decidedAt: input.decidedAt,
            decidedBy: input.decidedBy,
          };
          approvals.set(input.approvalId, updated);
          return Effect.succeed(Option.some(updated as never));
        },
      },
      executions: {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId,
              projectId,
              workspaceId,
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId,
                episode: { _tag: "WorkEpisode", workId, targetWorkRevision: 0 },
              },
              sessionId: "ses_1",
              admittedAt: "2026-12-09T00:00:00.000Z",
              stopRequestedAt: null,
              state: { status: "Active", settlement: null },
            } as never),
          ),
      },
      now: () => Effect.succeed("2026-12-09T00:01:00.000Z"),
      workspacePermissions: {
        putRule: (rule) => {
          savedRules.push(rule);
          return Effect.succeed(rule);
        },
      },
    });

    const cmd1 = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a1");
    await Effect.runPromise(
      handler.execute(
        {
          commandType: "ResolveExecutableApproval",
          commandId: cmd1,
          projectId,
          actor: "user:wave6b" as never,
          issuedAt: "2026-12-09T00:01:00.000Z",
          payload: {
            approvalId: "eap_prefix",
            expectedRevision: 0,
            decision: "Approve",
            reason: null,
            rememberForWorkspace: true,
            rememberPatternMode: "Prefix",
          },
        },
        { _tag: "External", principal: humanPrincipal },
        {} as never,
      ) as never,
    );

    const cmd2 = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a2");
    await Effect.runPromise(
      handler.execute(
        {
          commandType: "ResolveExecutableApproval",
          commandId: cmd2,
          projectId,
          actor: "user:wave6b" as never,
          issuedAt: "2026-12-09T00:01:00.000Z",
          payload: {
            approvalId: "eap_mcp",
            expectedRevision: 0,
            decision: "Approve",
            reason: null,
            rememberForWorkspace: true,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        {} as never,
      ) as never,
    );

    expect(savedRules).toHaveLength(2);
    expect(savedRules[0]).toMatchObject({
      toolName: "shell",
      commandPattern: "git push *",
    });
    expect(savedRules[1]).toMatchObject({
      toolName: "mcp__github__create_issue",
      commandPattern: null,
    });
  });

  it("persists core.control.assign-work Workspace rule when ResolveControlApproval enables rememberForWorkspace", async () => {
    const savedRules: WorkspacePermissionRule[] = [];
    const handler = makeResolveControlApprovalHandler({
      approvals: {
        findById: () =>
          Effect.succeed(
            Option.some({
              approvalId: "cap_aw_1",
              projectId,
              workspaceId,
              executionId,
              stableActionId: "core.control.assign-work",
              actionDigest: "ad_1",
              argumentsJson: "{}",
              targetRef: workspaceId,
              controlBasisDigest: "cb_1",
              state: "Pending",
              revision: 0,
              requestedAt: "2026-12-09T00:00:00.000Z",
              expiresAt: "2026-12-09T01:00:00.000Z",
              decidedAt: null,
              decidedBy: null,
              decisionReason: null,
              consumedAt: null,
            } as never),
          ),
        decide: () =>
          Effect.succeed(
            Option.some({
              approvalId: "cap_aw_1",
              projectId,
              workspaceId,
              executionId,
              stableActionId: "core.control.assign-work",
              actionDigest: "ad_1",
              argumentsJson: "{}",
              targetRef: workspaceId,
              controlBasisDigest: "cb_1",
              state: "Approved",
              revision: 1,
              requestedAt: "2026-12-09T00:00:00.000Z",
              expiresAt: "2026-12-09T01:00:00.000Z",
              decidedAt: "2026-12-09T00:01:00.000Z",
              decidedBy: "user:wave6b",
              decisionReason: null,
              consumedAt: null,
            } as never),
          ),
      },
      inbox: {
        markConsumed: () => Effect.void,
      },
      workspacePermissions: {
        putRule: (rule) => {
          savedRules.push(rule);
          return Effect.succeed(rule);
        },
      },
    });

    const cmd = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a3");
    const outcome = (await Effect.runPromise(
      handler.execute(
        {
          commandType: "ResolveControlApproval",
          commandId: cmd,
          projectId,
          actor: "user:wave6b" as never,
          issuedAt: "2026-12-09T00:01:00.000Z",
          payload: {
            approvalId: "cap_aw_1",
            expectedRevision: 0,
            decision: "Approve",
            reason: null,
            rememberForWorkspace: true,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        {} as never,
      ) as never,
    )) as { ok: boolean; value: { events: Array<{ eventType: string }> } };

    expect(outcome.ok).toBe(true);
    expect(outcome.value.events.map((e) => e.eventType)).toEqual([
      "ControlApprovalResolved",
      "WorkspacePermissionRuleRecorded",
    ]);
    expect(savedRules).toHaveLength(1);
    expect(savedRules[0]).toMatchObject({
      toolName: "core.control.assign-work",
      commandPattern: workspaceId,
      workspaceId,
    });
  });
});
