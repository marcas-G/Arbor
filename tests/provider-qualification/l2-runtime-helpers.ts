import { Effect, type Exit, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  ClockLive,
  IdGeneratorLive,
  P16_MIGRATIONS,
  ProviderTurnStoreLive,
  RuntimeClockLive,
  runMigrations,
  layer as sqliteLayer,
  TransactionPortLive,
} from "../../adapters/persistence-sqlite/src/index.js";
import { providerAnthropicAdapter } from "../../adapters/provider-anthropic/src/index.js";
import { providerGeminiAdapter } from "../../adapters/provider-gemini/src/index.js";
import { providerOpenaiAdapter } from "../../adapters/provider-openai/src/index.js";
import { providerOpenaiResponsesAdapter } from "../../adapters/provider-openai-responses/src/index.js";
import {
  ContextEpochNumber,
  ExecutionId,
  ProviderTurnId,
  parse,
  SessionId,
} from "../../packages/domain/dist/index.js";
import type {
  AdapterDeploymentBinding,
  CanonicalProviderEvent,
  PortableModelRequest,
  ProtocolAdapter,
  ProviderExecutionPolicyOverrides,
  ProviderReasoningConfig,
  ProviderRunResult,
} from "../../packages/ports/dist/index.js";
import { ProviderRuntime } from "../../packages/ports/dist/index.js";
import { ProviderRuntimeLive } from "../../packages/provider-runtime/dist/index.js";
import { FixedSecretStoreLive } from "../../packages/testkit/src/index.js";

export const L2_SEED_IDS = {
  projectId: "prj_018f2b3c-4d5e-7abc-8def-0123456789e3",
  workspaceId: "ws_018f2b3c-4d5e-7abc-8def-0123456789e3",
  sessionId: "ses_018f2b3c-4d5e-7abc-8def-0123456789e2",
  executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e2",
};

export const L2_TURN_1_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789e2",
);
export const L2_TURN_2_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789e3",
);
export const L2_FINGERPRINT = `p16fp_${"e".repeat(64)}`;

export const seedL2ForeignKeys = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [
          L2_SEED_IDS.projectId,
          "l2",
          L2_SEED_IDS.workspaceId,
          "{}",
          0,
          "{}",
          "local",
          "Open",
          0,
          "t",
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
        [
          L2_SEED_IDS.sessionId,
          "WorkspacePrimary",
          L2_SEED_IDS.workspaceId,
          0,
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
        [
          L2_SEED_IDS.workspaceId,
          L2_SEED_IDS.projectId,
          "w",
          "{}",
          0,
          "{}",
          0,
          "{}",
          L2_SEED_IDS.sessionId,
          "{}",
          0,
          0,
          "Active",
          "t",
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, focus_kind, focus_work_id, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?,?,?,?,NULL,NULL,NULL,?,?,NULL,NULL,NULL,NULL)",
        [
          L2_SEED_IDS.executionId,
          L2_SEED_IDS.projectId,
          "workspace",
          L2_SEED_IDS.workspaceId,
          "coordination",
          L2_SEED_IDS.sessionId,
          "t",
        ],
      );
    }),
  );
});

export interface TurnRow {
  readonly provider_turn_id: string;
  readonly settled_at: string | null;
  readonly finish_reason: string | null;
  readonly usage_json: string | null;
}

export interface AttemptRow {
  readonly attempt_no: number;
  readonly outcome: string;
  readonly provider_error_kind: string | null;
  readonly retry_decision: string | null;
}

export interface L2RunOutcome {
  readonly exit: Exit.Exit<ProviderRunResult, unknown>;
  readonly turns: ReadonlyArray<TurnRow>;
  readonly attempts: ReadonlyArray<AttemptRow>;
}

export const makeL2App = (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
  runtimeConfig: Parameters<typeof ProviderRuntimeLive>[0] = {},
) => {
  const base = sqliteLayer({ filename: ":memory:" });
  const infra = Layer.mergeAll(
    base,
    ClockLive,
    RuntimeClockLive,
    IdGeneratorLive,
  );
  const runtimeDeps = Layer.mergeAll(
    adapter.layerFor(binding),
    Layer.provide(ProviderTurnStoreLive, infra),
    Layer.provide(TransactionPortLive, infra),
    FixedSecretStoreLive(),
    infra,
  );
  return Layer.mergeAll(
    infra,
    Layer.provide(ProviderRuntimeLive(runtimeConfig), runtimeDeps),
    Layer.provide(ProviderTurnStoreLive, infra),
  );
};

export const runL2Turn = async (options: {
  readonly adapter: ProtocolAdapter;
  readonly binding: AdapterDeploymentBinding;
  readonly request: PortableModelRequest;
  readonly providerTurnId?: ProviderTurnId;
  readonly cancellationSignal?: AbortSignal;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly runtimeConfig?: Parameters<typeof ProviderRuntimeLive>[0];
}): Promise<L2RunOutcome> => {
  const turnId = options.providerTurnId ?? L2_TURN_1_ID;
  const app = makeL2App(
    options.adapter,
    options.binding,
    options.runtimeConfig,
  );
  const program = Effect.gen(function* () {
    yield* runMigrations(P16_MIGRATIONS);
    yield* seedL2ForeignKeys;
    const runtime = yield* ProviderRuntime;
    const exit = yield* Effect.exit(
      runtime.runTurn({
        providerTurnId: turnId,
        executionId: parse(ExecutionId)(L2_SEED_IDS.executionId),
        sessionId: parse(SessionId)(L2_SEED_IDS.sessionId),
        contextEpoch: parse(ContextEpochNumber)(0),
        modelRef: options.request.modelRef,
        outputContractRef: options.request.outputContractRef,
        manifestJson: JSON.stringify({
          providerTurnId: turnId,
          executionId: L2_SEED_IDS.executionId,
          sessionId: L2_SEED_IDS.sessionId,
          contextEpoch: 0,
          modelRef: options.request.modelRef,
          outputContractRef: options.request.outputContractRef,
          compiledRequestHash: "l2-qualification",
          providerRef: options.adapter.adapterId,
        }),
        request: options.request,
        ...(options.cancellationSignal !== undefined
          ? { cancellationSignal: options.cancellationSignal }
          : {}),
        ...(options.executionPolicyOverrides !== undefined
          ? { executionPolicyOverrides: options.executionPolicyOverrides }
          : {}),
      }),
    );
    const sql = yield* SqlClient;
    const turns = yield* sql.unsafe<TurnRow>(
      "SELECT provider_turn_id, settled_at, finish_reason, usage_json FROM provider_turns WHERE provider_turn_id = ?",
      [turnId],
    );
    const attempts = yield* sql.unsafe<AttemptRow>(
      "SELECT attempt_no, outcome, provider_error_kind, retry_decision FROM provider_attempts WHERE provider_turn_id = ? ORDER BY attempt_no ASC",
      [turnId],
    );
    return { exit, turns, attempts };
  });
  return Effect.runPromise(program.pipe(Effect.provide(app)));
};

export const sseResponse = (raw: string) => ({
  ok: true,
  status: 200,
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    },
  }),
});

export const hangingAbortFetch =
  (onRequestStarted?: () => void) =>
  (_url: unknown, init: { readonly signal?: unknown }) =>
    new Promise<ReturnType<typeof sseResponse>>((_resolve, reject) => {
      onRequestStarted?.();
      const sig = init.signal as
        | {
            addEventListener: (t: string, f: () => void) => void;
            aborted: boolean;
          }
        | undefined;
      const fail = () => reject(new TypeError("fetch aborted"));
      sig?.addEventListener("abort", fail);
      if (sig?.aborted === true) fail();
    });

export const toolCallOf = (
  events: ReadonlyArray<CanonicalProviderEvent>,
): Extract<CanonicalProviderEvent, { _tag: "ToolCallProposed" }> => {
  const found = events.find(
    (e): e is Extract<CanonicalProviderEvent, { _tag: "ToolCallProposed" }> =>
      e._tag === "ToolCallProposed",
  );
  if (found === undefined) {
    throw new Error("expected ToolCallProposed in turn events");
  }
  return found;
};

export interface NativeL2Spec {
  readonly adapterId: string;
  readonly adapter: ProtocolAdapter;
  readonly endpoint: string;
  readonly wireModelName: string;
  readonly reasoning: ProviderReasoningConfig;
  readonly turn1Sse: string;
  readonly turn2Sse: string;
  readonly malformedSse: string;
  readonly expectedUsage: Record<string, number | null>;
  readonly verifyReplayBody: (body: Record<string, unknown>) => boolean;
}

const sseNamed = (
  frames: ReadonlyArray<{ readonly event: string; readonly data: unknown }>,
): string =>
  frames
    .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
    .join("");

export const NATIVE_L2_SPECS: ReadonlyArray<NativeL2Spec> = [
  {
    adapterId: "provider-openai",
    adapter: providerOpenaiAdapter,
    endpoint: "http://127.0.0.1:9101/v1",
    wireModelName: "gpt-4o",
    reasoning: { dialect: "openai", effort: "medium" },
    turn1Sse: `${[
      {
        choices: [
          {
            delta: {
              reasoning: "check-file",
              tool_calls: [
                {
                  index: 0,
                  id: "call_oa_1",
                  function: { name: "read", arguments: '{"path":"a.ts"}' },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ finish_reason: "tool_calls" }] },
      {
        usage: {
          prompt_tokens: 40,
          completion_tokens: 18,
          prompt_cache_hit_tokens: 12,
          completion_tokens_details: { reasoning_tokens: 6 },
        },
      },
    ]
      .map((c) => `data: ${JSON.stringify(c)}\n\n`)
      .join("")}data: [DONE]\n\n`,
    turn2Sse: `${[
      { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
      { usage: { prompt_tokens: 60, completion_tokens: 8 } },
    ]
      .map((c) => `data: ${JSON.stringify(c)}\n\n`)
      .join("")}data: [DONE]\n\n`,
    malformedSse: `${[
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "bad",
                  function: { name: "read", arguments: '{"x":' },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ finish_reason: "tool_calls" }] },
    ]
      .map((c) => `data: ${JSON.stringify(c)}\n\n`)
      .join("")}data: [DONE]\n\n`,
    expectedUsage: {
      inputTokens: 40,
      outputTokens: 18,
      reasoningTokens: 6,
      cacheReadTokens: 12,
      cacheWriteTokens: null,
    },
    verifyReplayBody: (body) => {
      const messages = body.messages as Array<Record<string, unknown>>;
      return messages[1]?.reasoning_content === "check-file";
    },
  },
  {
    adapterId: "provider-openai-responses",
    adapter: providerOpenaiResponsesAdapter,
    endpoint: "http://127.0.0.1:9102/v1",
    wireModelName: "gpt-5",
    reasoning: { dialect: "openai", effort: "high" },
    turn1Sse: sseNamed([
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_item.done",
        data: {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_l2_1",
            encrypted_content: "enc_l2",
            summary: [],
          },
        },
      },
      {
        event: "response.output_item.done",
        data: {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_1",
            call_id: "call_resp_1",
            name: "read",
            arguments: '{"path":"a.ts"}',
          },
        },
      },
      {
        event: "response.completed",
        data: {
          type: "response.completed",
          response: {
            usage: {
              input_tokens: 45,
              output_tokens: 19,
              input_tokens_details: { cached_tokens: 10 },
              output_tokens_details: { reasoning_tokens: 11 },
            },
          },
        },
      },
    ]),
    turn2Sse: sseNamed([
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_text.delta",
        data: {
          type: "response.output_text.delta",
          output_index: 0,
          delta: "done",
        },
      },
      {
        event: "response.completed",
        data: {
          type: "response.completed",
          response: { usage: { input_tokens: 70, output_tokens: 6 } },
        },
      },
    ]),
    malformedSse: sseNamed([
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_item.done",
        data: {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "reasoning", id: "rs_bad", summary: [] },
        },
      },
    ]),
    expectedUsage: {
      inputTokens: 45,
      outputTokens: 19,
      reasoningTokens: 11,
      cacheReadTokens: 10,
      cacheWriteTokens: null,
    },
    verifyReplayBody: (body) => {
      const input = body.input as Array<Record<string, unknown>>;
      return (
        input[1]?.type === "reasoning" &&
        input[1]?.encrypted_content === "enc_l2"
      );
    },
  },
  {
    adapterId: "provider-anthropic",
    adapter: providerAnthropicAdapter,
    endpoint: "http://127.0.0.1:9103",
    wireModelName: "claude-sonnet-4-5",
    reasoning: {
      dialect: "anthropic" as never,
      effort: "medium",
      enabled: true,
    },
    turn1Sse: sseNamed([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 80,
              cache_read_input_tokens: 15,
              cache_creation_input_tokens: 25,
            },
          },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "ant-step" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig_l2" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "toolu_l2_1",
            name: "read",
            input: {},
          },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 1 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 22 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]),
    turn2Sse: sseNamed([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: 90 } },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "done" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 5 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]),
    malformedSse: sseNamed([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "unsigned" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
    ]),
    expectedUsage: {
      inputTokens: 80,
      outputTokens: 22,
      reasoningTokens: null,
      cacheReadTokens: 15,
      cacheWriteTokens: 25,
    },
    verifyReplayBody: (body) => {
      const messages = body.messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      return (
        messages[1]?.content[0]?.type === "thinking" &&
        messages[1]?.content[0]?.signature === "sig_l2"
      );
    },
  },
  {
    adapterId: "provider-gemini",
    adapter: providerGeminiAdapter,
    endpoint: "http://127.0.0.1:9104/v1beta",
    wireModelName: "gemini-2.5-pro",
    reasoning: { dialect: "gemini" as never, effort: "medium" },
    turn1Sse: `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                thought: true,
                text: "gem-step",
                thoughtSignature: "sig_gem_t",
              },
              {
                functionCall: {
                  id: "call_gem_1",
                  name: "read",
                  args: { path: "a.ts" },
                },
                thoughtSignature: "sig_gem_c",
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 30,
        thoughtsTokenCount: 14,
        cachedContentTokenCount: 50,
      },
    })}\n\n`,
    turn2Sse: `data: ${JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "done" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 8 },
    })}\n\n`,
    malformedSse: `data: ${JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: [] },
          finishReason: "MALFORMED_FUNCTION_CALL",
        },
      ],
    })}\n\n`,
    expectedUsage: {
      inputTokens: 100,
      outputTokens: 30,
      reasoningTokens: 14,
      cacheReadTokens: 50,
      cacheWriteTokens: null,
    },
    verifyReplayBody: (body) => {
      const contents = body.contents as Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
      }>;
      return (
        contents[1]?.parts[0]?.thought === true &&
        contents[1]?.parts[1]?.thoughtSignature === "sig_gem_c"
      );
    },
  },
];
