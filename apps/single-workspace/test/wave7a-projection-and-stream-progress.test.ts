import {
  type Execution,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  type Work,
  WorkId,
  type WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { buildTreeView, type TreeViewDeps } from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { createConversationProgressHub } from "../src/transport/conversation-progress.js";
import {
  __resetExecutionMessageLinks,
  publishConversationProgress,
  publishConversationToolFinished,
  registerExecutionMessageLink,
} from "../src/transport/conversation-progress-bridge.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const rootWsId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c1");
const childWsId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c2");
const rootWorkId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c1");
const childWorkId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c2");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const turnId = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789c1");

describe("Wave 7A: conversation-progress callRef & tree activeExecution projection", () => {
  it("carries callRef on tool-started and out-of-order tool-finished frames", () => {
    __resetExecutionMessageLinks();
    const hub = createConversationProgressHub();
    registerExecutionMessageLink(executionId, "msg_concurrent_1");

    const received: Array<Record<string, unknown>> = [];
    const sub = hub.subscribe("msg_concurrent_1", 0, (frame) => {
      received.push(frame.event as unknown as Record<string, unknown>);
    });

    publishConversationProgress(
      executionId,
      {
        _tag: "ProviderEvent",
        providerTurnId: turnId,
        attemptNo: 0,
        event: {
          _tag: "ToolCallProposed",
          callRef: "call_read_a",
          toolName: "read",
          argumentsJson: JSON.stringify({ path: "src/a.ts" }),
        },
      },
      hub,
    );
    publishConversationProgress(
      executionId,
      {
        _tag: "ProviderEvent",
        providerTurnId: turnId,
        attemptNo: 0,
        event: {
          _tag: "ToolCallProposed",
          callRef: "call_read_b",
          toolName: "read",
          argumentsJson: JSON.stringify({ path: "src/b.ts" }),
        },
      },
      hub,
    );

    // Finish B before A
    publishConversationToolFinished(
      {
        executionId,
        providerTurnId: turnId,
        callRef: "call_read_b",
        toolName: "read",
        ok: true,
        durationMs: 12,
      },
      hub,
    );
    publishConversationToolFinished(
      {
        executionId,
        providerTurnId: turnId,
        callRef: "call_read_a",
        toolName: "read",
        ok: false,
        durationMs: 28,
      },
      hub,
    );

    sub.unsubscribe();
    hub.close();

    expect(received).toEqual([
      expect.objectContaining({
        type: "tool-started",
        callRef: "call_read_a",
        toolName: "read",
      }),
      expect.objectContaining({
        type: "tool-started",
        callRef: "call_read_b",
        toolName: "read",
      }),
      expect.objectContaining({
        type: "tool-finished",
        callRef: "call_read_b",
        toolName: "read",
        ok: true,
        durationMs: 12,
      }),
      expect.objectContaining({
        type: "tool-finished",
        callRef: "call_read_a",
        toolName: "read",
        ok: false,
        durationMs: 28,
      }),
    ]);
  });

  it("buildTreeView projects activeExecution when active and omits it when idle", async () => {
    const rootWs = {
      workspaceId: rootWsId,
      projectId,
      parentWorkspaceId: null,
      name: "Root",
      lifecycle: "Active",
      currentWorkId: rootWorkId,
    } as unknown as Workspace;
    const childWs = {
      workspaceId: childWsId,
      projectId,
      parentWorkspaceId: rootWsId,
      name: "Child",
      lifecycle: "Active",
      currentWorkId: childWorkId,
    } as unknown as Workspace;
    const rootWork = {
      workId: rootWorkId,
      workspaceId: rootWsId,
      objective: "Coordinate child execution",
      lifecycle: "Open",
      revision: 1 as WorkRevision,
    } as unknown as Work;
    const childWork = {
      workId: childWorkId,
      workspaceId: childWsId,
      objective: "Waiting idle task",
      lifecycle: "Open",
      revision: 2 as WorkRevision,
    } as unknown as Work;
    const activeExecution = {
      executionId,
      workspaceId: rootWsId,
      sessionId,
      admittedAt: "2026-12-09T12:00:00.000Z",
    } as unknown as Execution;

    const treeDeps: TreeViewDeps = {
      listWorkspacesByProject: () => Effect.succeed([rootWs, childWs]),
      findWork: () => Effect.succeed(Option.none()),
      listWorksByWorkspace: (wsId) =>
        Effect.succeed(wsId === rootWsId ? [rootWork] : [childWork]),
      findActiveMainExecution: (wsId) =>
        Effect.succeed(
          wsId === rootWsId ? Option.some(activeExecution) : Option.none(),
        ),
      listActiveWaits: () => Effect.succeed([]),
      listOpenVerifications: () => Effect.succeed([]),
      classify: (wsId) =>
        Effect.succeed(
          wsId === rootWsId
            ? { current: Option.some(rootWorkId), runnable: [rootWorkId] }
            : { current: Option.some(childWorkId), runnable: [] },
        ),
      readAttentionRows: () => Effect.succeed([]),
      listUsageTurns: () => Effect.succeed([]),
    };

    const tree = await Effect.runPromise(
      buildTreeView({ projectId }, treeDeps),
    );
    expect(tree.currentWork?.activeExecution).toEqual({
      executionId,
      admittedAt: "2026-12-09T12:00:00.000Z",
    });
    expect(tree.children[0]?.currentWork).toEqual({
      workId: childWorkId,
      objective: "Waiting idle task",
      status: "Open",
      revision: 2,
    });
    expect(
      Object.hasOwn(tree.children[0]?.currentWork ?? {}, "activeExecution"),
    ).toBe(false);
  });
});
