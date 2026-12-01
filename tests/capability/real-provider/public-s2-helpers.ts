import { DatabaseSync } from "node:sqlite";
import { waitForPublic } from "../../functional/support/public-client.js";
import type {
  makeDeadlinePublicClient,
  ProviderCapture,
} from "./public-real-journey-support.js";

export const redact = (text: string): string =>
  text
    .replace(/bearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/gu, "[REDACTED]")
    .replace(
      /((?:api[_-]?key|secret|credential|token)["']?\s*[:=]\s*["']?)[^"'\s,;]+/giu,
      "$1[REDACTED]",
    )
    .slice(0, 8_000);

export const waitForExactWorkApproval = async (
  client: ReturnType<typeof makeDeadlinePublicClient>,
  project: { readonly rootWorkspaceId: string; readonly projectId: string },
  marker: string,
  deadlineAt: number,
) => {
  let last: unknown;
  while (Date.now() < deadlineAt) {
    const [inbox, transcript] = await Promise.all([
      client.view<{
        unconsumed: Array<{ entryKey: string; kind: string; summary: string }>;
      }>("inbox-view", { workspaceId: project.rootWorkspaceId }),
      client.view<{
        entries: Array<{
          kind: string;
          body?: string;
          messageId?: string;
          responseStatus?: { state: string; revision: number };
        }>;
      }>("transcript", {
        workspaceId: project.rootWorkspaceId,
        limit: 20,
        conversationOnly: true,
      }),
    ]);
    const entry = inbox.unconsumed.find(
      (candidate) =>
        candidate.kind === "Governance" &&
        candidate.summary.includes(marker) &&
        /^cap:cap_[^:]+:\d+$/u.test(candidate.entryKey),
    );
    const exact =
      entry === undefined
        ? null
        : /^cap:(cap_[^:]+):(\d+)$/u.exec(entry.entryKey);
    if (exact !== null)
      return { approvalId: exact[1] as string, revision: Number(exact[2]) };
    const human = [...transcript.entries]
      .reverse()
      .find(
        (entry) =>
          entry.kind === "HumanConversationTurn" &&
          entry.body?.includes(marker),
      );
    const response = transcript.entries.find(
      (entry) =>
        entry.kind === "AssistantConversationTurn" &&
        entry.messageId === human?.messageId,
    );
    last = {
      status: human?.responseStatus ?? null,
      response: response?.body ?? null,
      inbox: inbox.unconsumed,
    };
    if (
      ["Answered", "NeedsAttention", "Cancelled"].includes(
        human?.responseStatus?.state ?? "",
      )
    ) {
      throw new Error(
        `REAL public S2 terminal Root turn without exact Work approval; public=${JSON.stringify(last)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(
    `REAL NOT QUALIFIED: exact Work approval not observed; public=${JSON.stringify(last)}`,
  );
};

export const waitForWork = async (
  client: ReturnType<typeof makeDeadlinePublicClient>,
  workspaceId: string,
  marker: string,
  deadlineAt: number,
) =>
  waitForPublic(
    () =>
      client.view<{
        workId?: string;
        objective?: string;
        status: string;
        revision: number;
        activeExecution?: { executionId: string; admittedAt: string };
      } | null>("current-work", { workspaceId }),
    (work) =>
      work?.workId !== undefined && work.objective?.includes(marker) === true,
    Math.max(1, deadlineAt - Date.now()),
  );

export const readInvocationFacts = (
  databaseFile: string,
  executionId: string,
): Array<{
  invocation_id: string;
  tool_name: string;
  settlement_kind: string | null;
}> => {
  const database = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return database
      .prepare(
        "SELECT invocation_id, tool_name, settlement_kind FROM tool_invocations WHERE execution_id = ? ORDER BY invocation_id",
      )
      .all(executionId) as Array<{
      invocation_id: string;
      tool_name: string;
      settlement_kind: string | null;
    }>;
  } finally {
    database.close();
  }
};

export interface ExecutionStopSnapshot {
  readonly executionId: string;
  readonly stop_requested_at: string | null;
  readonly settlement_kind: string | null;
  readonly settlement_json: string | null;
  readonly settled_at: string | null;
  readonly providerTurnCount: number;
}

export const readExecutionStopSnapshot = (
  databaseFile: string,
  executionId: string,
): ExecutionStopSnapshot => {
  const database = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const execution = database
      .prepare(
        "SELECT execution_id, stop_requested_at, settlement_kind, settlement_json, settled_at FROM executions WHERE execution_id = ?",
      )
      .get(executionId) as
      | Omit<ExecutionStopSnapshot, "providerTurnCount">
      | undefined;
    if (execution === undefined) {
      throw new Error("read-only stop oracle found no exact Execution");
    }
    const providerTurns = database
      .prepare(
        "SELECT COUNT(*) AS count FROM provider_turns WHERE execution_id = ?",
      )
      .get(executionId) as { count: number };
    return { ...execution, providerTurnCount: providerTurns.count };
  } finally {
    database.close();
  }
};

export const readCriticalSteerSnapshot = (
  databaseFile: string,
  workId: string,
  executionId: string,
) => {
  const database = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    database.exec("BEGIN");
    const work = database
      .prepare("SELECT lifecycle, revision FROM works WHERE work_id = ?")
      .get(workId) as { lifecycle: string; revision: number } | undefined;
    const revisions = database
      .prepare(
        `SELECT work_revision, contract_json, record_kind, source_command_id
           FROM work_contract_revisions WHERE work_id = ? ORDER BY work_revision`,
      )
      .all(workId) as Array<{
      work_revision: number;
      contract_json: string;
      record_kind: string;
      source_command_id: string | null;
    }>;
    const events = database
      .prepare(
        `SELECT event_type, caused_by_command_id, payload_json
           FROM domain_events ORDER BY sequence`,
      )
      .all() as Array<{
      event_type: string;
      caused_by_command_id: string | null;
      payload_json: string;
    }>;
    const execution = database
      .prepare(
        `SELECT execution_id, stop_requested_at, settlement_kind, settlement_json,
                settled_at FROM executions WHERE execution_id = ?`,
      )
      .get(executionId) as
      | {
          execution_id: string;
          stop_requested_at: string | null;
          settlement_kind: string | null;
          settlement_json: string | null;
          settled_at: string | null;
        }
      | undefined;
    const providerTurns = database
      .prepare(
        "SELECT COUNT(*) AS count FROM provider_turns WHERE execution_id = ?",
      )
      .get(executionId) as { count: number };
    const toolInvocations = database
      .prepare(
        "SELECT invocation_id, tool_name, settlement_kind FROM tool_invocations WHERE execution_id = ? ORDER BY invocation_id",
      )
      .all(executionId) as Array<{
      invocation_id: string;
      tool_name: string;
      settlement_kind: string | null;
    }>;
    if (work === undefined || execution === undefined)
      throw new Error(
        "Critical Steer oracle could not find exact Work/Execution",
      );
    return {
      work,
      revisions,
      events,
      execution,
      providerTurnCount: providerTurns.count,
      toolInvocations,
    };
  } finally {
    database.exec("ROLLBACK");
    database.close();
  }
};

export const heldResponseContainsActionCall = (
  capture: ProviderCapture,
): boolean => {
  if (capture.responseBodyBase64 === undefined) return false;
  const response = Buffer.from(capture.responseBodyBase64, "base64").toString(
    "utf8",
  );
  return /"(?:tool_calls|function_call)"\s*:/u.test(response);
};

export const capturedSystemPrompt = (capture: ProviderCapture): string => {
  const messages = capture.request?.messages;
  if (!Array.isArray(messages)) return "";
  return messages
    .filter(
      (message): message is Record<string, unknown> =>
        typeof message === "object" && message !== null,
    )
    .filter(
      (message) => message.role === "system" || message.role === "developer",
    )
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content ?? ""),
    )
    .join("\n");
};

export const approveExactPatchIfPending = async (input: {
  readonly client: ReturnType<typeof makeDeadlinePublicClient>;
  readonly project: {
    readonly projectId: string;
    readonly rootWorkspaceId: string;
  };
  readonly workId: string;
  readonly marker: string;
  readonly deadlineAt: number;
}): Promise<void> => {
  const inbox = await input.client.view<{
    unconsumed: Array<{
      entryKey: string;
      kind: string;
      target?: {
        kind: string;
        approvalId: string;
        revision: number;
        executionId: string;
        toolName: string;
        targetResourceSpaceIds: ReadonlyArray<string>;
        capabilities: ReadonlyArray<string>;
      };
    }>;
  }>("inbox-view", { workspaceId: input.project.rootWorkspaceId });
  const approvals = inbox.unconsumed.filter(
    (entry) =>
      entry.kind === "Governance" && /^eap:.+:\d+$/u.test(entry.entryKey),
  );
  if (approvals.length > 1) {
    throw new Error(
      `REAL NOT QUALIFIED: multiple executable approvals for ${input.marker}`,
    );
  }
  const entry = approvals[0];
  if (entry === undefined) return;
  const match = /^eap:(.+):(\d+)$/u.exec(entry.entryKey);
  const target = entry.target;
  const active = await input.client.view<{
    workId?: string;
    activeExecution?: { executionId: string };
  } | null>("current-work", { workspaceId: input.project.rootWorkspaceId });
  if (
    match === null ||
    target?.kind !== "ExecutableApproval" ||
    target.approvalId !== match[1] ||
    target.revision !== Number(match[2]) ||
    target.executionId !== active?.activeExecution?.executionId ||
    target.toolName !== "patch" ||
    target.capabilities.length !== 1 ||
    target.capabilities[0] !== "fs:write" ||
    target.targetResourceSpaceIds.length !== 1 ||
    target.targetResourceSpaceIds[0] !== "filesystem" ||
    active?.workId !== input.workId ||
    Date.now() >= input.deadlineAt
  ) {
    throw new Error(
      `REAL NOT QUALIFIED: executable approval was not exact fs:write patch scope for ${input.marker}`,
    );
  }
  await input.client.command(
    input.project.projectId,
    "ResolveExecutableApproval",
    {
      approvalId: target.approvalId,
      expectedRevision: target.revision,
      decision: "Approve",
      reason: `approve exact bounded fs:write patch ${input.marker}`,
    },
  );
};
