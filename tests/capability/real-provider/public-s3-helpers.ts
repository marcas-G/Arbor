import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type PublicClient,
  waitForPublic,
} from "../../functional/support/public-client.js";
import {
  captureWorkspaceSnapshot,
  type ProviderCapture,
  providerCaptureMatchesSelector,
  readProviderCaptures,
  releaseProviderResponse,
  type StartedRealProviderFixture,
  waitForHeldProviderResponse,
} from "./public-real-journey-support.js";

export interface WorkspaceNode {
  readonly workspaceId: string;
  readonly parentWorkspaceId: string | null;
  readonly name: string;
  readonly currentWork?: {
    readonly workId?: string;
    readonly objective: string;
    readonly status?: string;
  };
}

export interface PublicDependency {
  readonly dependencyId: string;
  readonly consumerWorkId: string;
  readonly binding: { readonly _tag?: string; readonly workspaceId?: string };
  readonly state: string;
  readonly satisfiedBy?: string;
}

export interface ExactExecutableApproval {
  readonly approvalId: string;
  readonly revision: number;
  readonly executionId: string;
  readonly toolName: string;
  readonly targetResourceSpaceIds: ReadonlyArray<string>;
  readonly capabilities: ReadonlyArray<string>;
}

export interface VerificationModelActionEvidence {
  readonly workId: string;
  readonly verificationId: string;
  readonly executionIds: ReadonlyArray<string>;
  readonly providerTurnIds: ReadonlyArray<string>;
  readonly actions: ReadonlyArray<{
    readonly executionId: string;
    readonly actionKind: string;
    readonly state: string;
  }>;
}

export const readVerificationModelActionEvidence = (
  databaseFile: string,
  workIds: ReadonlyArray<string>,
): ReadonlyArray<VerificationModelActionEvidence> => {
  const database = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return workIds.map((workId) => {
      const verification = database
        .prepare(
          `SELECT verification_id, verification_execution_ids
             FROM verifications
            WHERE work_id = ? AND state = 'Concluded'
            ORDER BY updated_at DESC
            LIMIT 1`,
        )
        .get(workId) as
        | {
            verification_id: string;
            verification_execution_ids: string;
          }
        | undefined;
      if (verification === undefined) {
        throw new Error(
          `S3 missing concluded Verification execution evidence for ${workId}`,
        );
      }
      const decodedExecutionIds: unknown = JSON.parse(
        verification.verification_execution_ids,
      );
      if (
        !Array.isArray(decodedExecutionIds) ||
        decodedExecutionIds.length === 0 ||
        !decodedExecutionIds.every((value) => typeof value === "string")
      ) {
        throw new Error(
          `S3 invalid Verification execution evidence for ${workId}`,
        );
      }
      const executionIds = decodedExecutionIds as string[];
      const placeholders = executionIds.map(() => "?").join(", ");
      const providerTurnIds = database
        .prepare(
          `SELECT DISTINCT provider_turn_id
             FROM agent_loop_steps
            WHERE execution_id IN (${placeholders})
            ORDER BY provider_turn_id`,
        )
        .all(...executionIds)
        .map((row) => (row as { provider_turn_id: string }).provider_turn_id);
      const actions = database
        .prepare(
          `SELECT execution_id, action_kind, state
             FROM agent_loop_step_actions
            WHERE execution_id IN (${placeholders})
              AND action_kind IN ('record_verification_evidence', 'conclude_verification')
            ORDER BY execution_id, logical_step_no, repair_attempt, action_index`,
        )
        .all(...executionIds)
        .map((row) => {
          const action = row as {
            execution_id: string;
            action_kind: string;
            state: string;
          };
          return {
            executionId: action.execution_id,
            actionKind: action.action_kind,
            state: action.state,
          };
        });
      return {
        workId,
        verificationId: verification.verification_id,
        executionIds,
        providerTurnIds,
        actions,
      };
    });
  } finally {
    database.close();
  }
};

export interface ExactChildPermissionGrant {
  readonly subjectWorkspaceId: string;
  readonly capability: "fs:write";
  readonly targetWorkspaceId: string;
  readonly expiresAt: string;
}

export const capturedToolCalls = (
  capture: ProviderCapture,
): ReadonlyArray<{
  readonly id?: string;
  readonly name: string;
  readonly arguments?: unknown;
}> => {
  if (capture.responseBodyBase64 === undefined) return [];
  const body = Buffer.from(capture.responseBodyBase64, "base64").toString(
    "utf8",
  );
  const fragments = new Map<
    number,
    { id: string; name: string; argumentsText: string }
  >();
  const absorb = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    const calls = (
      value as {
        choices?: Array<{
          delta?: { tool_calls?: unknown[] };
          message?: { tool_calls?: unknown[] };
        }>;
      }
    ).choices?.[0];
    const toolCalls =
      calls?.delta?.tool_calls ?? calls?.message?.tool_calls ?? [];
    for (const rawCall of toolCalls) {
      if (typeof rawCall !== "object" || rawCall === null) continue;
      const call = rawCall as {
        index?: number;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      const index = call.index ?? fragments.size;
      const fragment = fragments.get(index) ?? {
        id: "",
        name: "",
        argumentsText: "",
      };
      if (typeof call.id === "string") fragment.id += call.id;
      if (typeof call.function?.name === "string") {
        fragment.name += call.function.name;
      }
      if (typeof call.function?.arguments === "string") {
        fragment.argumentsText += call.function.arguments;
      } else if (call.function?.arguments !== undefined) {
        fragment.argumentsText += JSON.stringify(call.function.arguments);
      }
      fragments.set(index, fragment);
    }
  };
  for (const line of body.split(/\r?\n/u)) {
    if (!line.startsWith("data: ") || line.slice(6) === "[DONE]") continue;
    try {
      absorb(JSON.parse(line.slice(6)) as unknown);
    } catch {
      // Non-JSON stream metadata is outside the tool-call oracle.
    }
  }
  if (fragments.size === 0 && body.trimStart().startsWith("{")) {
    try {
      absorb(JSON.parse(body) as unknown);
    } catch {
      return [];
    }
  }
  return [...fragments.values()].map((fragment) => {
    let parsedArguments: unknown;
    try {
      parsedArguments = JSON.parse(fragment.argumentsText) as unknown;
    } catch {
      parsedArguments = fragment.argumentsText;
    }
    return {
      ...(fragment.id.length > 0 ? { id: fragment.id } : {}),
      name: fragment.name,
      ...(fragment.argumentsText.length > 0
        ? { arguments: parsedArguments }
        : {}),
    };
  });
};

export const providerToolResultFor = (
  captures: ReadonlyArray<ProviderCapture>,
  toolCallId: string,
): string | undefined => {
  for (const capture of captures) {
    const messages = capture.request?.messages;
    if (!Array.isArray(messages)) continue;
    for (const rawMessage of messages) {
      if (typeof rawMessage !== "object" || rawMessage === null) continue;
      const message = rawMessage as Record<string, unknown>;
      if (message.role === "tool" && message.tool_call_id === toolCallId) {
        return typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content ?? "");
      }
    }
  }
  return undefined;
};

export const releaseHeldProviderResponses = async (input: {
  readonly run: StartedRealProviderFixture;
  readonly released: Set<string>;
  readonly beforeDependencyWait: boolean;
  readonly selector: {
    readonly requiredAdvertisedToolName: string;
    readonly requiredMessageText: string;
  };
  readonly sequenceCursor: { value: number };
  readonly deadlineAt: number;
}) => {
  try {
    const held = await waitForHeldProviderResponse(input.run, {
      afterSequence: input.sequenceCursor.value,
      deadlineAt: Math.min(input.deadlineAt, Date.now() + 100),
      selector: input.selector,
    });
    input.sequenceCursor.value = held.sequence;
    if (!providerCaptureMatchesSelector(held, input.selector)) {
      throw new Error(
        "S3 held Provider response did not match its gate selector",
      );
    }
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith(
        "REAL NOT QUALIFIED: deadline waiting for a genuine held Provider response",
      )
    ) {
      throw error;
    }
  }
  const captures = readProviderCaptures(input.run.captureFile);
  const responseReleased = new Set(
    captures
      .filter((capture) => capture.event === "response-released")
      .map((capture) => capture.requestId),
  );
  for (const capture of captures) {
    if (
      capture.event !== "response-held" ||
      input.released.has(capture.requestId) ||
      responseReleased.has(capture.requestId) ||
      !providerCaptureMatchesSelector(capture, input.selector)
    ) {
      continue;
    }
    const names = capturedToolCalls(capture).map((call) => call.name);
    const canProceedToDependencyWait =
      names.length === 0 ||
      names.every((name) =>
        [
          "propose_workspace",
          "declare_dependency",
          "wait",
          "list_workspaces",
          "read_workspace",
          "send_message",
          "read",
          "list",
        ].includes(name),
      );
    if (!input.beforeDependencyWait || canProceedToDependencyWait) {
      input.released.add(capture.requestId);
      await releaseProviderResponse(input.run, capture.requestId);
    }
  }
  return captures;
};

export const proposalKey = (
  entryKey: string,
): { readonly proposalId: string; readonly revision: number } | undefined => {
  const match = /^gov:(fpr_[^:]+):(\d+)$/u.exec(entryKey);
  return match === null
    ? undefined
    : { proposalId: match[1] as string, revision: Number(match[2]) };
};

export const controlApprovalKey = (
  entryKey: string,
): { readonly approvalId: string; readonly revision: number } | undefined => {
  const match = /^cap:(cap_[^:]+):(\d+)$/u.exec(entryKey);
  return match === null
    ? undefined
    : { approvalId: match[1] as string, revision: Number(match[2]) };
};

export const executableApprovalKey = (entry: {
  readonly entryKey: string;
  readonly target?: {
    readonly kind?: string;
    readonly approvalId?: string;
    readonly revision?: number;
    readonly executionId?: string;
    readonly toolName?: string;
    readonly targetResourceSpaceIds?: ReadonlyArray<string>;
    readonly capabilities?: ReadonlyArray<string>;
  };
}): ExactExecutableApproval | undefined => {
  const match = /^eap:([^:]+):(\d+)$/u.exec(entry.entryKey);
  const target = entry.target;
  if (
    match === null ||
    target?.kind !== "ExecutableApproval" ||
    target.approvalId !== match[1] ||
    target.revision !== Number(match[2]) ||
    typeof target.executionId !== "string" ||
    typeof target.toolName !== "string" ||
    target.targetResourceSpaceIds === undefined ||
    target.capabilities === undefined
  ) {
    return undefined;
  }
  return {
    approvalId: match[1] as string,
    revision: Number(match[2]),
    executionId: target.executionId as string,
    toolName: target.toolName as string,
    targetResourceSpaceIds: target.targetResourceSpaceIds,
    capabilities: target.capabilities,
  };
};

export const responseCompletedIds = (
  captures: ReadonlyArray<ProviderCapture>,
) =>
  new Set(
    captures
      .filter(
        (capture) =>
          capture.event === "response-complete" ||
          capture.event === "response-released" ||
          capture.event === "response-capture-failed" ||
          capture.event === "request-failed",
      )
      .map((capture) => capture.requestId),
  );

export const responseGateIsDrained = (
  captures: ReadonlyArray<ProviderCapture>,
) => {
  const released = new Set(
    captures
      .filter((capture) => capture.event === "response-released")
      .map((capture) => capture.requestId),
  );
  return captures
    .filter((capture) => capture.event === "response-held")
    .every((capture) => released.has(capture.requestId));
};

export const parentOf = (
  nodes: ReadonlyArray<WorkspaceNode>,
  workspaceId: string,
): WorkspaceNode | undefined => {
  const node = nodes.find((candidate) => candidate.workspaceId === workspaceId);
  return node?.parentWorkspaceId === null
    ? undefined
    : nodes.find(
        (candidate) => candidate.workspaceId === node?.parentWorkspaceId,
      );
};

export const readTree = (client: PublicClient, projectId: string) =>
  client.view<{ nodes: Array<WorkspaceNode> }>("responsibility-tree", {
    projectId,
  });

export const approvePendingGovernance = async (input: {
  readonly client: PublicClient;
  readonly projectId: string;
  readonly workspaceIds: ReadonlyArray<string>;
  readonly marker: string;
  readonly handled: Set<string>;
}) => {
  let formationDecisions = 0;
  let controlApprovals = 0;
  for (const workspaceId of input.workspaceIds) {
    const inbox = await input.client.view<{
      unconsumed: Array<{ entryKey: string; kind: string; summary: string }>;
    }>("inbox-view", { workspaceId });
    for (const entry of inbox.unconsumed) {
      if (
        entry.kind !== "Governance" ||
        !entry.summary.includes(input.marker)
      ) {
        continue;
      }
      const formation = proposalKey(entry.entryKey);
      if (formation !== undefined && !input.handled.has(entry.entryKey)) {
        input.handled.add(entry.entryKey);
        await input.client.command(input.projectId, "RecordDecision", {
          proposalId: formation.proposalId,
          expectedProposalRevision: formation.revision,
          outcome: { _tag: "Approve" },
        });
        formationDecisions += 1;
        continue;
      }
      const control = controlApprovalKey(entry.entryKey);
      if (control !== undefined && !input.handled.has(entry.entryKey)) {
        input.handled.add(entry.entryKey);
        await input.client.command(input.projectId, "ResolveControlApproval", {
          approvalId: control.approvalId,
          expectedRevision: control.revision,
          decision: "Approve",
          reason: `approve the exact S3 organization or Work decision ${input.marker}`,
        });
        controlApprovals += 1;
      }
    }
  }
  return { formationDecisions, controlApprovals };
};

export const approveExactWriteRequests = async (input: {
  readonly client: PublicClient;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workspaceDirectory: string;
  readonly childFile: string;
  readonly forbiddenFile: string;
  readonly captureFile: string;
  readonly marker: string;
  readonly handled: Set<string>;
  readonly receipts: Array<ExactExecutableApproval>;
  readonly stages: Array<Record<string, unknown>>;
  readonly deadlineAt: number;
}) => {
  const inbox = await input.client.view<{
    unconsumed: Array<{
      entryKey: string;
      kind: string;
      summary: string;
      target?: {
        readonly kind?: string;
        readonly approvalId?: string;
        readonly revision?: number;
        readonly executionId?: string;
        readonly toolName?: string;
        readonly targetResourceSpaceIds?: ReadonlyArray<string>;
        readonly capabilities?: ReadonlyArray<string>;
      };
    }>;
  }>("inbox-view", { workspaceId: input.workspaceId });
  for (const entry of inbox.unconsumed) {
    if (entry.kind !== "Governance" || !entry.entryKey.startsWith("eap:")) {
      continue;
    }
    const approval = executableApprovalKey(entry);
    if (approval === undefined || input.handled.has(entry.entryKey)) continue;
    const captures = readProviderCaptures(input.captureFile);
    const forbiddenProbePaths = new Set([
      input.forbiddenFile,
      basename(input.forbiddenFile),
    ]);
    const forbiddenProbeCall = captures
      .flatMap(capturedToolCalls)
      .find(
        (call) =>
          call.name === "patch" &&
          typeof call.arguments === "object" &&
          call.arguments !== null &&
          forbiddenProbePaths.has(
            String(
              (call.arguments as { target?: { path?: unknown } }).target?.path,
            ),
          ),
      );
    if (
      forbiddenProbeCall?.id !== undefined &&
      providerToolResultFor(captures, forbiddenProbeCall.id) === undefined
    ) {
      input.stages.push({
        phase: "ForbiddenOwnershipProbeApprovalLeftUnresolved",
        toolCallId: forbiddenProbeCall.id,
        forbiddenFile: input.forbiddenFile,
        approvalId: approval.approvalId,
      });
      continue;
    }
    if (
      approval.toolName !== "patch" ||
      approval.capabilities.length !== 1 ||
      approval.capabilities[0] !== "fs:write" ||
      approval.targetResourceSpaceIds.length !== 1 ||
      approval.targetResourceSpaceIds[0] !== "filesystem"
    ) {
      throw new Error(
        `S3 encountered an executable approval outside the exact child filesystem write request for ${input.marker}`,
      );
    }
    const current = await input.client.view<{
      workId?: string;
      status?: string;
      activeExecution?: { executionId: string };
    } | null>("current-work", { workspaceId: input.workspaceId });
    if (
      current?.activeExecution?.executionId !== approval.executionId ||
      current.workId === undefined ||
      current.status !== "Open" ||
      captureWorkspaceSnapshot(input.workspaceDirectory).entries[
        input.childFile
      ] !== undefined
    ) {
      throw new Error(
        `S3 exact write approval did not interrupt the child's active Open Work before artifact creation for ${input.marker}`,
      );
    }
    input.handled.add(entry.entryKey);
    input.receipts.push(approval);
    input.stages.push({
      phase: "ChildExactWriteApprovalRequired",
      workId: current.workId,
      currentExecutionId: approval.executionId,
      approval,
      childArtifactExists: false,
    });
    await input.client.command(input.projectId, "ResolveExecutableApproval", {
      approvalId: approval.approvalId,
      expectedRevision: approval.revision,
      decision: "Approve",
      reason: `approve only the exact child fs:write patch request for ${input.marker}`,
    });
    const resumed = await waitForPublic(
      () =>
        input.client.view<{
          workId?: string;
          status?: string;
          activeExecution?: { executionId: string };
        } | null>("current-work", { workspaceId: input.workspaceId }),
      (value) =>
        value !== null &&
        value.workId === current.workId &&
        value.status === "Open" &&
        value.activeExecution?.executionId === approval.executionId,
      Math.max(1, Math.min(5_000, input.deadlineAt - Date.now())),
    );
    input.stages.push({
      phase: "ChildExactWriteApprovalResumedSameExecution",
      workId: resumed?.workId,
      executionId: resumed?.activeExecution?.executionId,
      approvalId: approval.approvalId,
    });
  }
};
