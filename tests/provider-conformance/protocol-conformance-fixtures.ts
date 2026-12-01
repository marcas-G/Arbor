import { Effect, Layer, Stream } from "effect";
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
  PortableModelRequestV2,
  ProtocolAdapter,
  ProviderExecutionContext,
  ProviderFailure,
  ProviderPortEvent,
} from "../../packages/ports/dist/index.js";
import {
  ProviderPort,
  ProviderRuntime,
} from "../../packages/ports/dist/index.js";
import { ProviderRuntimeLive } from "../../packages/provider-runtime/dist/index.js";
import { FixedSecretStoreLive } from "../../packages/testkit/src/index.js";
import type {
  FetchDouble,
  FetchRequestCapture,
  FetchSignalLike,
} from "./protocol-wire-harnesses.js";

export const VALID_FP = `p16fp_${"a".repeat(64)}`;

export const makeConformanceRequest = (): PortableModelRequest => ({
  modelRef: "model-conformance",
  instructions: [{ slotId: "sys", authorityRole: "System", text: "sys" }],
  messages: [{ role: "user", text: "conformance" }],
  toolDefinitions: [],
  outputContractRef: "completion-claim-v1",
  budget: { maxOutputTokens: 64 },
  cacheHints: [],
});

export const makeConformanceContext = (
  overrides: Partial<ProviderExecutionContext> = {},
): ProviderExecutionContext => ({
  providerTurnId: parse(ProviderTurnId)(
    "ptn_018f2b3c-4d5e-7abc-8def-0123456789c0",
  ),
  attemptNo: 0,
  cancellationSignal: new AbortController().signal,
  turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
  ...overrides,
});

export const collectWith = (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
  context: ProviderExecutionContext,
  request: PortableModelRequest = makeConformanceRequest(),
): Effect.Effect<ReadonlyArray<ProviderPortEvent>, ProviderFailure, never> =>
  Effect.gen(function* () {
    const service = yield* ProviderPort;
    const collected = yield* Stream.runCollect(
      service.runTurn({ request, context }),
    );
    return Array.from(collected);
  }).pipe(Effect.provide(adapter.layerFor(binding)));

export const collect = async (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
  context: ProviderExecutionContext = makeConformanceContext(),
  request: PortableModelRequest = makeConformanceRequest(),
): Promise<ProviderPortEvent[]> => [
  ...(await Effect.runPromise(collectWith(adapter, binding, context, request))),
];

export const collectFailure = async (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
  context: ProviderExecutionContext = makeConformanceContext(),
  request: PortableModelRequest = makeConformanceRequest(),
): Promise<ProviderFailure> =>
  Effect.runPromise(
    Effect.flip(collectWith(adapter, binding, context, request)),
  );

export const canonicalOf = (events: ReadonlyArray<ProviderPortEvent>) =>
  events
    .filter(
      (event): event is Extract<ProviderPortEvent, { _tag: "Canonical" }> =>
        event._tag === "Canonical",
    )
    .map((event) => event.event);

export const textOf = (events: ReadonlyArray<CanonicalProviderEvent>) =>
  events
    .filter(
      (
        event,
      ): event is Extract<CanonicalProviderEvent, { _tag: "TextDelta" }> =>
        event._tag === "TextDelta",
    )
    .map((event) => event.text)
    .join("");

export interface FetchDoubleInit {
  readonly status?: number;
  readonly chunkSize?: number;
  readonly hang?: boolean;
  readonly errorBody?: unknown;
  readonly onRequest?: (captured: FetchRequestCapture) => void;
}

export const fetchOf = (
  body: string,
  init: FetchDoubleInit = {},
): FetchDouble => {
  const status = init.status ?? 200;
  const chunkSize = init.chunkSize ?? Number.POSITIVE_INFINITY;
  const errorPayload = init.errorBody ?? { error: { message: "err" } };
  return (url, request) =>
    new Promise((resolve, reject) => {
      init.onRequest?.({
        url: typeof url === "string" ? url : String(url),
        headers: request.headers ?? {},
        body: request.body ?? "",
        signal: request.signal,
      });
      const signal = request.signal as FetchSignalLike | undefined;
      const onAbort = () => reject(new TypeError("fetch aborted"));
      signal?.addEventListener("abort", onAbort);
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      if (init.hang === true) return;
      if (status >= 400) {
        resolve({
          ok: false,
          status,
          body: null,
          json: () => Promise.resolve(errorPayload),
          text: () => Promise.resolve(JSON.stringify(errorPayload)),
        });
        return;
      }
      const bytes = new TextEncoder().encode(body);
      const parts: Uint8Array[] = [];
      for (let index = 0; index < bytes.length; index += chunkSize) {
        parts.push(bytes.slice(index, index + chunkSize));
      }
      let position = 0;
      resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((resume) => setTimeout(resume, 0));
              const part = parts[position++];
              if (part === undefined) controller.close();
              else controller.enqueue(part);
            },
          }),
          { status },
        ),
      );
    });
};

export const fakeBinding = (
  events: ReadonlyArray<CanonicalProviderEvent>,
): AdapterDeploymentBinding => ({
  transportOverride: { turns: [events], events },
});

export const SEED_IDS = {
  projectId: "prj_018f2b3c-4d5e-7abc-8def-0123456789c2",
  workspaceId: "ws_018f2b3c-4d5e-7abc-8def-0123456789c2",
  sessionId: "ses_018f2b3c-4d5e-7abc-8def-0123456789c1",
  executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
};

const seedForeignKeys = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [
          SEED_IDS.projectId,
          "conformance",
          SEED_IDS.workspaceId,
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
        [SEED_IDS.sessionId, "WorkspacePrimary", SEED_IDS.workspaceId, 0, "t"],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
        [
          SEED_IDS.workspaceId,
          SEED_IDS.projectId,
          "w",
          "{}",
          0,
          "{}",
          0,
          "{}",
          SEED_IDS.sessionId,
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
          SEED_IDS.executionId,
          SEED_IDS.projectId,
          "workspace",
          SEED_IDS.workspaceId,
          "coordination",
          SEED_IDS.sessionId,
          "t",
        ],
      );
    }),
  );
});

export const runA9PersistenceTurn = async (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
): Promise<{
  readonly events: number;
  readonly turns: number;
  readonly attempts: number;
}> => {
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
  const app = Layer.mergeAll(
    infra,
    Layer.provide(ProviderRuntimeLive(), runtimeDeps),
    Layer.provide(ProviderTurnStoreLive, infra),
  );
  const program = Effect.gen(function* () {
    yield* runMigrations(P16_MIGRATIONS);
    yield* seedForeignKeys;
    const runtimeService = yield* ProviderRuntime;
    const result = yield* runtimeService.runTurn({
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789c1",
      ),
      executionId: parse(ExecutionId)(SEED_IDS.executionId),
      sessionId: parse(SessionId)(SEED_IDS.sessionId),
      contextEpoch: parse(ContextEpochNumber)(0),
      modelRef: "model-conformance",
      outputContractRef: "completion-claim-v1",
      manifestJson: JSON.stringify({
        providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789c1",
        executionId: SEED_IDS.executionId,
        sessionId: SEED_IDS.sessionId,
        contextEpoch: 0,
        modelRef: "model-conformance",
        outputContractRef: "completion-claim-v1",
        compiledRequestHash: "conformance",
        providerRef: adapter.adapterId,
      }),
      request: makeConformanceRequest(),
    });
    const sql = yield* SqlClient;
    const turns = yield* sql.unsafe<{ count: number }>(
      "SELECT COUNT(*) AS count FROM provider_turns WHERE settled_at IS NOT NULL",
    );
    const attempts = yield* sql.unsafe<{ count: number }>(
      "SELECT COUNT(*) AS count FROM provider_attempts",
    );
    return {
      events: result.events.length,
      turns: Number(turns[0]?.count ?? 0),
      attempts: Number(attempts[0]?.count ?? 0),
    };
  });
  return Effect.runPromise(program.pipe(Effect.provide(app)));
};

export const OPENAI_REASONING_SSE = `${[
  { choices: [{ delta: { reasoning: "think-1" } }] },
  { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
  {
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      completion_tokens_details: { reasoning_tokens: 3 },
    },
  },
]
  .map((item) => `data: ${JSON.stringify(item)}\n\n`)
  .join("")}data: [DONE]\n\n`;

export const RESPONSES_REASONING_TOOL_SSE = [
  { event: "response.created", data: { type: "response.created" } },
  {
    event: "response.output_item.done",
    data: {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "reasoning",
        id: "rs_conf_1",
        encrypted_content: "enc_conf",
        summary: [{ type: "summary_text", text: "plan" }],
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
        call_id: "call_r1",
        name: "read",
        arguments: '{"path":"a.ts"}',
      },
    },
  },
  {
    event: "response.completed",
    data: { type: "response.completed", response: {} },
  },
]
  .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
  .join("");

export const RESPONSES_INCOMPLETE_SSE = [
  { event: "response.created", data: { type: "response.created" } },
  {
    event: "response.incomplete",
    data: {
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    },
  },
]
  .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
  .join("");

export const ANTHROPIC_THINKING_CACHE_SSE = [
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        usage: {
          input_tokens: 30,
          cache_creation_input_tokens: 12,
          cache_read_input_tokens: 8,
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
      delta: { type: "thinking_delta", thinking: "deep" },
    },
  },
  {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "sig_ant" },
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
      content_block: { type: "redacted_thinking", data: "redacted_1" },
    },
  },
  {
    event: "content_block_stop",
    data: { type: "content_block_stop", index: 1 },
  },
  {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index: 2,
      content_block: { type: "text", text: "" },
    },
  },
  {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index: 2,
      delta: { type: "text_delta", text: "ans" },
    },
  },
  {
    event: "content_block_stop",
    data: { type: "content_block_stop", index: 2 },
  },
  {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 9 },
    },
  },
  { event: "message_stop", data: { type: "message_stop" } },
]
  .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
  .join("");

export const GEMINI_THINKING_MAX_TOKENS_SSE = `data: ${JSON.stringify({
  candidates: [
    {
      content: {
        role: "model",
        parts: [
          { thought: true, text: "gem-think", thoughtSignature: "sig_g1" },
          { text: "partial" },
        ],
      },
      finishReason: "MAX_TOKENS",
    },
  ],
  usageMetadata: {
    promptTokenCount: 20,
    candidatesTokenCount: 10,
    thoughtsTokenCount: 6,
    cachedContentTokenCount: 4,
  },
})}\n\n`;

export const makeResponsesReplayRequest = (
  providerTurnId: ProviderTurnId,
  reasoningPayload: string,
): PortableModelRequestV2 => ({
  requestVersion: 2,
  operationKind: "Inference",
  modelRef: "gpt-5",
  instructions: [],
  inputItems: [
    { _tag: "Message", role: "user", text: "read a.ts" },
    { _tag: "Message", role: "assistant", text: "" },
    {
      _tag: "ReasoningAttachment",
      providerTurnId,
      modelRef: "gpt-5",
      protocolFamily: "openai-responses",
      bindingFingerprint: VALID_FP,
      opaquePayload: reasoningPayload,
    },
    {
      _tag: "ToolCall",
      callRef: "call_r1",
      toolName: "read",
      argumentsJson: '{"path":"a.ts"}',
    },
    {
      _tag: "ToolResult",
      callRef: "call_r1",
      toolName: "read",
      status: "Succeeded",
      outputText: "ok",
      observationRef: "obs-1",
      artifactRefs: [],
      truncated: false,
    },
  ],
  toolDefinitions: [],
  outputContractRef: "completion-claim-v1",
  budget: { maxOutputTokens: 64 },
  cacheHints: [],
});
