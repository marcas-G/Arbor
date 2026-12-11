import type {
  ProjectId,
  ResponsibilityRevision,
  WorkId,
  WorkspaceId,
  WorkspaceIsolationRoot,
} from "@arbor/domain";
import { Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AttentionRow,
  type ConversationToolCallTrace,
  type ConversationTurnTrace,
  type HumanConversationSenderKind,
  type InlineToolEventSummary,
  type ProjectDirectoryItem,
  type ToolProposalDetails,
  type TranscriptEntry,
  type TreeViewNode,
  type WorkspaceDetailRes,
  WorkspaceVerifyResSchema,
} from "../src/index.js";

const UUID = "00000000-0000-7000-8000-000000000001";
const PROJECT_ID = `prj_${UUID}` as ProjectId;
const WORKSPACE_ID = `ws_${UUID}` as WorkspaceId;
const WORK_ID = `wrk_${UUID}` as WorkId;

describe("Wave 2 additive API contracts", () => {
  it("supports TreeViewNode.responsibilitySummary and WorkspaceDetailRes dual-axis / isolation fields", () => {
    const node: TreeViewNode = {
      workspaceId: WORKSPACE_ID,
      parentWorkspaceId: null,
      name: "backend",
      status: "idle",
      responsibilitySummary: "Own backend projections and API contracts.",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    };
    expect(node.responsibilitySummary).toBe(
      "Own backend projections and API contracts.",
    );

    const isolationRoot: WorkspaceIsolationRoot = {
      _tag: "IsolatedGitWorktree",
      worktreePath: "/tmp/arbor/workspaces/ws_1/tree",
      branchName: "arbor/ws_1",
      baseCommitSha: "a".repeat(40),
    };
    const detail: WorkspaceDetailRes = {
      responsibility: {
        purpose: "Own backend views",
        ownedResponsibilities: ["projections"],
        obligations: [],
        includes: ["packages/projection-runtime/**"],
        excludes: ["apps/web/**"],
        interfaces: [],
      },
      boundary: {
        basisResponsibilityRevision: 1 as ResponsibilityRevision,
        addresses: [],
      },
      isolationRoot,
      responsibilityScope: {
        allowedWriteGlobs: ["packages/projection-runtime/**"],
      },
      permissionMode: "Ask",
      permissionCeiling: "Bypass",
      pendingWorks: [],
      dependencies: [],
      inboxUnconsumed: [],
      auditTimeline: [],
    };

    expect(detail.isolationRoot?._tag).toBe("IsolatedGitWorktree");
    expect(detail.responsibilityScope?.allowedWriteGlobs).toEqual([
      "packages/projection-runtime/**",
    ]);
    expect(detail.permissionMode).toBe("Ask");
    expect(detail.permissionCeiling).toBe("Bypass");
  });

  it("supports enriched tool traces, proposalDetails, chronological steps, and HumanConversationTurn senderKind values", () => {
    const proposalDetails: ToolProposalDetails = {
      proposalId: `fpr_${UUID}`,
      proposalState: "Pending",
      childWorkspaceId: WORKSPACE_ID,
      workspaceName: "api-worker",
      purpose: "Maintain API handlers",
      ownedResponsibilities: ["v1 routes"],
      includes: ["apps/single-workspace/src/transport/**"],
      excludes: ["docs/design/**"],
      rationale: "Separate API route lifecycle",
      initialPrompt: "Inspect v1 routes and report status",
    };

    const toolCall: ConversationToolCallTrace = {
      callId: "call_1",
      toolName: "propose_workspace",
      status: "done",
      durationMs: 42,
      filePath: "src/index.ts",
      exitCode: null,
      resultPreview: `ProposalRecorded(fpr_${UUID})`,
      proposalDetails,
    };

    const inlineSummary: InlineToolEventSummary = {
      ...toolCall,
      exitCode: 0,
    };

    const trace: ConversationTurnTrace = {
      hasReasoning: true,
      reasoningText: "Plan first, then call tool.",
      toolCalls: [toolCall],
      steps: [
        { kind: "thinking", text: "Plan first." },
        { kind: "tool", toolIndex: 0 },
      ],
    };

    const senderKinds: ReadonlyArray<HumanConversationSenderKind> = [
      "Human",
      "ParentWorkspace",
      "human",
      "parent_workspace",
      "child_report",
      "system",
    ];
    const turns: ReadonlyArray<TranscriptEntry> = senderKinds.map(
      (senderKind, idx) => ({
        kind: "HumanConversationTurn",
        messageId: `msg_${idx}`,
        body: `Message ${idx}`,
        occurredAt: "2026-12-11T00:00:00.000Z",
        senderKind,
        ...(senderKind === "child_report" ? { senderLabel: "api-worker" } : {}),
      }),
    );

    expect(inlineSummary.proposalDetails?.workspaceName).toBe("api-worker");
    expect(trace.steps).toHaveLength(2);
    expect(turns).toHaveLength(6);
  });

  it("validates WorkspaceVerifyRes optional summaryCode/mode, ProjectDirectoryItem, and AttentionRow.blockerId", () => {
    const validAgent = Schema.decodeUnknownExit(WorkspaceVerifyResSchema)({
      workspaceId: WORKSPACE_ID,
      status: "Pass",
      command: "pnpm vitest run",
      exitCode: 0,
      summary: "All tests passed",
      summaryCode: "verify.pass",
      mode: "agent",
      output: "ok",
      changedPaths: ["src/a.ts"],
      checkedAt: "2026-12-11T00:00:00.000Z",
    });
    expect(Exit.isSuccess(validAgent)).toBe(true);
    if (Exit.isSuccess(validAgent)) {
      expect(validAgent.value.summaryCode).toBe("verify.pass");
      expect(validAgent.value.mode).toBe("agent");
    }

    const validCommand = Schema.decodeUnknownExit(WorkspaceVerifyResSchema)({
      workspaceId: WORKSPACE_ID,
      status: "Fail",
      command: "pnpm test",
      exitCode: 1,
      summary: "Tests failed",
      mode: "command",
      output: "fail",
      changedPaths: [],
      checkedAt: "2026-12-11T00:00:00.000Z",
    });
    expect(Exit.isSuccess(validCommand)).toBe(true);

    const invalidMode = Schema.decodeUnknownExit(WorkspaceVerifyResSchema)({
      workspaceId: WORKSPACE_ID,
      status: "Pass",
      command: null,
      exitCode: null,
      summary: "ok",
      mode: "shell",
      output: "",
      changedPaths: [],
      checkedAt: null,
    });
    expect(Exit.isFailure(invalidMode)).toBe(true);

    const projectItem: ProjectDirectoryItem = {
      projectId: PROJECT_ID,
      name: "Arbor",
      lifecycle: "Open",
      rootWorkspaceId: WORKSPACE_ID,
      revision: 1,
      updatedAt: "2026-12-11T00:00:00.000Z",
      resourceSource: { _tag: "ConversationOnly" },
      lastActivityAt: "2026-12-11T00:05:00.000Z",
      activeWorkspaceCount: 3,
      pendingAttentionCount: 2,
    };
    expect(projectItem.activeWorkspaceCount).toBe(3);
    expect(projectItem.pendingAttentionCount).toBe(2);

    const row: AttentionRow = {
      source: "RecoveryEscalation",
      severity: "ActionRequired",
      targetWorkspaceId: WORKSPACE_ID,
      dedupKey: "b".repeat(64),
      summaryRef: "Blocked work",
      occurredAt: "2026-12-11T00:05:00.000Z",
      safeDiagnostic: "Resource denied [ResourceAdmissionDenied]",
      failureCode: "ResourceAdmissionDenied",
      workId: WORK_ID,
      blockerId: "b".repeat(64),
      availableActions: ["DismissBlocker"],
    };
    expect(row.blockerId).toBe("b".repeat(64));
    expect(row.availableActions).toEqual(["DismissBlocker"]);
  });
});
