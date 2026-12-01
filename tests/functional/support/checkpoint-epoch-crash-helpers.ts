import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Ah17Probe {
  readonly tag: "AH17_PROBE";
  readonly boundary: string;
  readonly executionId: string;
  readonly providerTurnId: string;
}

export interface ProviderRequest {
  readonly messages: ReadonlyArray<{ role?: string; content?: string }>;
  readonly tools: ReadonlyArray<{ function?: { name?: string } }>;
  readonly kind:
    | "root-work"
    | "seed-wait"
    | "context-overflow"
    | "summary"
    | "wait"
    | "text";
}

export interface Ah17Snapshot {
  readonly session: { session_id: string; context_epoch: number } | undefined;
  readonly checkpoints: Array<{
    sequence: number;
    context_epoch: number;
    source_kind: string;
    source_ref: string;
    payload_json: string;
    content_hash: string;
  }>;
  readonly providerTurns: Array<{
    provider_turn_id: string;
    execution_id: string;
    context_epoch: number;
    settled_at: string | null;
    finish_reason: string | null;
  }>;
  readonly providerAttempts: Array<{
    provider_turn_id: string;
    attempt_no: number;
    outcome: string;
    provider_error_kind: string | null;
    canonical_event_prefix_json: string;
    settled_at: string | null;
  }>;
  readonly step:
    | {
        execution_id: string;
        logical_step_no: number;
        repair_attempt: number;
        provider_turn_id: string;
        state: string;
        next_action_index: number;
        decoded_output_hash: string | null;
      }
    | undefined;
  readonly providerLinks: Array<{
    role: string;
    overflow_ordinal: number;
    provider_turn_id: string;
    predecessor_provider_turn_id: string | null;
    context_epoch: number;
    state: string;
  }>;
  readonly execution:
    | {
        execution_id: string;
        settled_at: string | null;
        settlement_kind: string | null;
      }
    | undefined;
  readonly leases: Array<{
    execution_id: string;
    generation: number;
    expires_at: string;
  }>;
  readonly workWait:
    | {
        work_id: string;
        wait_mode: string;
        conditions_json: string;
      }
    | undefined;
  readonly work:
    | {
        work_id: string;
        lifecycle: string;
      }
    | undefined;
}

export const ah17Child = resolve(
  "tests/functional/support/compaction-crash-child.mjs",
);

const sendText = (
  response: import("node:http").ServerResponse,
  text: string,
) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-ah17-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
      usage: null,
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-ah17-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
};

const sendManualWait = (response: import("node:http").ServerResponse) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-ah17-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${randomUUID().replaceAll("-", "")}`,
                type: "function",
                function: {
                  name: "wait",
                  arguments: JSON.stringify({
                    reason: "await a manual continuation after compaction",
                    waitSpec: {
                      mode: "Any",
                      conditions: [{ _tag: "Manual" }],
                    },
                  }),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
      usage: null,
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-ah17-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
};

const sendFunctionCall = (
  response: import("node:http").ServerResponse,
  name: string,
  args: Readonly<Record<string, unknown>>,
) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-ah17-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${randomUUID().replaceAll("-", "")}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
      usage: null,
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-ah17-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
};

const sendContextOverflow = (response: import("node:http").ServerResponse) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.end(
    `data: ${JSON.stringify({
      error: {
        message: "context length exceeded",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    })}\n\n`,
  );
};

export const startCompactionProvider = async (
  marker: string,
  state: { probeArmed: boolean },
): Promise<{
  readonly server: Server;
  readonly baseUrl: string;
  readonly requests: ProviderRequest[];
}> => {
  const requests: ProviderRequest[] = [];
  let contextOverflowSent = false;
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "functional-model",
              context_window: 16_384,
              max_output_tokens: 2_048,
            },
          ],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: ProviderRequest["messages"];
        tools?: ProviderRequest["tools"];
      };
      const messages = body.messages ?? [];
      const messageText = messages
        .map((message) => message.content ?? "")
        .join("\n");
      const tools = body.tools ?? [];
      const available = new Set(
        tools
          .map((tool) => tool.function?.name)
          .filter((name): name is string => name !== undefined),
      );
      if (messageText.includes("Produce a compact continuation summary")) {
        requests.push({
          messages,
          tools: body.tools ?? [],
          kind: "summary",
        });
        sendText(response, `Compacted continuation for ${marker}.`);
        return;
      }
      if (available.has("assign_work") && !available.has("claim_completion")) {
        requests.push({ messages, tools, kind: "root-work" });
        if (messageText.includes("WorkAssigned(")) {
          sendText(response, `Admitted AH17 Work ${marker}.`);
          return;
        }
        sendFunctionCall(response, "assign_work", {
          objective: `Exercise one compaction checkpoint boundary for ${marker}.`,
          why: "qualify atomic ContextEpoch/checkpoint recovery",
          constraints: [],
          completionExpectation:
            "compaction resumes the same logical Work step",
          verificationMission: {
            goal: `Verify compaction recovery for ${marker}`,
            criteria: [
              {
                criterionId: "ah17-atomic-compaction",
                requirement: "one checkpoint matches the single epoch advance",
                required: true,
              },
            ],
            riskRequirements: [],
          },
          reason: "AH17 process fixture",
        });
        return;
      }
      if (available.has("claim_completion") && !state.probeArmed) {
        requests.push({ messages, tools, kind: "seed-wait" });
        sendManualWait(response);
        return;
      }
      if (!contextOverflowSent) {
        contextOverflowSent = true;
        requests.push({
          messages,
          tools: body.tools ?? [],
          kind: "context-overflow",
        });
        sendContextOverflow(response);
        return;
      }
      if (tools.some((tool) => tool.function?.name === "wait")) {
        requests.push({ messages, tools, kind: "wait" });
        sendManualWait(response);
        return;
      }
      requests.push({ messages, tools, kind: "text" });
      sendText(
        response,
        `Completed the compaction recovery path for ${marker}.`,
      );
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("AH17 local Provider server has no TCP address");
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
  };
};

export const readAh17Snapshot = (
  databaseFile: string,
  input: {
    readonly sessionId: string;
    readonly executionId: string;
    readonly workId: string;
  },
): Ah17Snapshot => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      session: db
        .prepare(
          "SELECT session_id, context_epoch FROM sessions WHERE session_id = ?",
        )
        .get(input.sessionId) as Ah17Snapshot["session"],
      checkpoints: db
        .prepare(
          `SELECT sequence, context_epoch, source_kind, source_ref, payload_json, content_hash
             FROM session_entries
            WHERE session_id = ? AND item_type = 'CompactionCheckpoint'
            ORDER BY sequence`,
        )
        .all(input.sessionId) as Ah17Snapshot["checkpoints"],
      providerTurns: db
        .prepare(
          `SELECT provider_turn_id, execution_id, context_epoch, settled_at, finish_reason
             FROM provider_turns WHERE execution_id = ? ORDER BY provider_turn_id`,
        )
        .all(input.executionId) as Ah17Snapshot["providerTurns"],
      providerAttempts: db
        .prepare(
          `SELECT pa.provider_turn_id, pa.attempt_no, pa.outcome, pa.provider_error_kind,
                  pa.canonical_event_prefix_json, pa.settled_at
             FROM provider_attempts pa
             JOIN provider_turns pt ON pt.provider_turn_id = pa.provider_turn_id
            WHERE pt.execution_id = ? ORDER BY pa.provider_turn_id, pa.attempt_no`,
        )
        .all(input.executionId) as Ah17Snapshot["providerAttempts"],
      step: db
        .prepare(
          `SELECT execution_id, logical_step_no, repair_attempt, provider_turn_id,
                  state, next_action_index, decoded_output_hash
             FROM agent_loop_steps
            WHERE execution_id = ? ORDER BY logical_step_no, repair_attempt LIMIT 1`,
        )
        .get(input.executionId) as Ah17Snapshot["step"],
      providerLinks: db
        .prepare(
          `SELECT role, overflow_ordinal, provider_turn_id,
                  predecessor_provider_turn_id, context_epoch, state
             FROM agent_loop_step_provider_turns WHERE execution_id = ?
            ORDER BY overflow_ordinal, role`,
        )
        .all(input.executionId) as Ah17Snapshot["providerLinks"],
      execution: db
        .prepare(
          "SELECT execution_id, settled_at, settlement_kind FROM executions WHERE execution_id = ?",
        )
        .get(input.executionId) as Ah17Snapshot["execution"],
      leases: db
        .prepare(
          "SELECT execution_id, generation, expires_at FROM execution_leases WHERE execution_id = ?",
        )
        .all(input.executionId) as Ah17Snapshot["leases"],
      workWait: db
        .prepare(
          "SELECT work_id, wait_mode, conditions_json FROM work_waits WHERE work_id = ?",
        )
        .get(input.workId) as Ah17Snapshot["workWait"],
      work: db
        .prepare("SELECT work_id, lifecycle FROM works WHERE work_id = ?")
        .get(input.workId) as Ah17Snapshot["work"],
    };
  } finally {
    db.close();
  }
};

export const readExecutionIds = (databaseFile: string): string[] => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return (
      db
        .prepare("SELECT execution_id FROM executions ORDER BY execution_id")
        .all() as Array<{ execution_id: string }>
    ).map((row) => row.execution_id);
  } finally {
    db.close();
  }
};
