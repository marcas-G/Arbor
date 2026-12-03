import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  AgentExecutionStateStoreLive,
  ClockLive,
  CommandStoreLive,
  DomainEventJournalLive,
  ExecutionRepositoryLive,
  IdGeneratorLive,
  LeaseServiceLive,
  layer,
  ProjectRepositoryLive,
  ProviderTurnStoreLive,
  RecoveryAttentionFactStoreLive,
  RuntimeClockLive,
  SessionRepositoryLive,
  TransactionPortLive,
  WorkspaceRepositoryLive,
  WorkWaitStoreLive,
} from "../../../adapters/persistence-sqlite/src/index.js";
import {
  type OpenAIResponsesFetch,
  OpenAIResponsesFetchClient,
  OpenAIResponsesProviderLive,
} from "../../../adapters/provider-openai-responses/src/index.js";
import { WorkerDispatchPortLive } from "../../../adapters/worker-local/src/index.js";
import {
  CommandGateway,
  CommandGatewayLive,
  type GatewayEnvelope,
  semanticRequestFingerprint,
  type VerifiedRuntimeCommandAuthority,
} from "../../../packages/application/src/index.js";
import {
  Actor,
  CommandId,
  ContextEpochNumber,
  ExecutionId,
  type ExecutionSettlement,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkspaceId,
} from "../../../packages/domain/src/index.js";
import {
  type AdmitExecutionPayload,
  FenceStopCheckLive,
  RuntimeSafetyGateLive,
} from "../../../packages/execution-runtime/src/index.js";
import type {
  ProviderRunResult,
  ProviderRuntimeExecutionPolicy,
} from "../../../packages/ports/src/index.js";
import {
  type ExecutionDriverError,
  ExecutionDriverPort,
  ExecutionRepository,
  ProviderRuntime,
  type SandboxProviderUnavailableOutcome,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import { ProviderRuntimeLive } from "../../../packages/provider-runtime/src/index.js";
import {
  FixedSecretStoreLive,
  NoHoldWorkReadmissionGateStoreLive,
  NoPendingControlApprovalStoreLive,
  NoPendingExecutableApprovalStoreLive,
} from "../../../packages/testkit/src/index.js";
import { ExecutionLifecycleCommandRegistryTestLayer } from "../../support/command-registry-test-layers.js";
import {
  cloneFunctionalSchema46Database,
  createFunctionalFixtureDirectory,
  removeFunctionalFixtureDirectory,
} from "./schema44-bootstrap.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789c1");
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const providerTurnId = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
export const principal = parse(Principal)("runtime:p9-dense-sse");
const actor = parse(Actor)("runtime:p9-dense-sse");
const modelRef = "p9-dense-sse-local";
const outputContractRef = "plain-text-v1";
const maxDenseFrames = 24_000;
const denseBatchSize = 16;
const denseBatchDelayMs = 60;
export const renewalWaitLimitMs = 35_000;

const COMPLETED: ExecutionSettlement = {
  _tag: "Completed",
  result: {
    _tag: "InboxInputHandled",
    entryKey: "p9-dense-sse-lease-renewal",
  },
};

export interface DenseState {
  requestCount: number;
  activeResponses: number;
  framesWritten: number;
  framesConsumed: number;
  finishStream: boolean;
  frameCapReached: boolean;
  initialLease:
    | { readonly generation: number; readonly expiresAt: string }
    | undefined;
  providerResult: ProviderRunResult | undefined;
  driverError: unknown;
}

export const denseState: DenseState = {
  requestCount: 0,
  activeResponses: 0,
  framesWritten: 0,
  framesConsumed: 0,
  finishStream: false,
  frameCapReached: false,
  initialLease: undefined,
  providerResult: undefined,
  driverError: undefined,
};

export type RunningSettlementPromise = Promise<
  | ExecutionSettlement
  | {
      readonly _tag: "ApprovalRequired";
      readonly approvalId: string;
      readonly revision: number;
    }
  | {
      readonly _tag: "SandboxProviderUnavailable";
      readonly outcome: SandboxProviderUnavailableOutcome;
    }
  | { readonly _tag: "SandboxPolicyRequiredInterruption" }
  | { readonly _tag: "RecoveryBlocked" }
>;

const databaseDirectory = createFunctionalFixtureDirectory();
let databaseFile: string;
let providerServer: Server | undefined;
let running: RunningSettlementPromise | undefined;

export const prepareDenseDatabase = async () => {
  try {
    databaseFile = (await cloneFunctionalSchema46Database(databaseDirectory))
      .databaseFile;
  } catch (error) {
    removeFunctionalFixtureDirectory(databaseDirectory);
    throw error;
  }
};

export const setRunningExecution = (
  promise: RunningSettlementPromise | undefined,
) => {
  running = promise;
};

export const getRunningExecution = () => running;

export const cleanupDenseCase = async () => {
  denseState.finishStream = true;
  if (running !== undefined) {
    await running.catch(() => undefined);
    running = undefined;
  }
  if (providerServer !== undefined) {
    await new Promise<void>((resolveClose) =>
      providerServer?.close(() => resolveClose()),
    );
    providerServer = undefined;
  }
  removeFunctionalFixtureDirectory(databaseDirectory);
  denseState.requestCount = 0;
  denseState.activeResponses = 0;
  denseState.framesWritten = 0;
  denseState.framesConsumed = 0;
  denseState.frameCapReached = false;
  denseState.initialLease = undefined;
  denseState.providerResult = undefined;
  denseState.driverError = undefined;
};

const sseEvent = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export const startDenseProvider = async (): Promise<string> =>
  new Promise((resolveStart, rejectStart) => {
    providerServer = createServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      denseState.requestCount += 1;
      denseState.activeResponses += 1;
      response.on("close", () => {
        denseState.activeResponses = Math.max(
          0,
          denseState.activeResponses - 1,
        );
      });
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });

      const write = async (value: string) => {
        if (response.destroyed) return;
        if (!response.write(value)) await once(response, "drain");
      };

      void (async () => {
        await write(
          sseEvent("response.created", {
            type: "response.created",
            response: { id: "resp-p9-dense-sse" },
          }),
        );
        let localFrames = 0;
        while (!denseState.finishStream && localFrames < maxDenseFrames) {
          for (
            let index = 0;
            index < denseBatchSize &&
            localFrames < maxDenseFrames &&
            !denseState.finishStream;
            index += 1
          ) {
            await write(
              sseEvent("response.output_text.delta", {
                type: "response.output_text.delta",
                delta: ".",
              }),
            );
            localFrames += 1;
            denseState.framesWritten += 1;
          }
          if (!denseState.finishStream) {
            await new Promise((resolveDelay) =>
              setTimeout(resolveDelay, denseBatchDelayMs),
            );
          }
        }
        if (!denseState.finishStream) denseState.frameCapReached = true;
        await write(
          sseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            delta: " p9-renewal-result-retained",
          }),
        );
        await write(
          sseEvent("response.completed", {
            type: "response.completed",
            response: {
              id: "resp-p9-dense-sse",
              status: "completed",
              usage: {
                input_tokens: 8,
                output_tokens: localFrames + 3,
              },
            },
          }),
        );
        response.end();
      })().catch((error: unknown) => {
        denseState.driverError = error;
        response.destroy(
          error instanceof Error ? error : new Error(String(error)),
        );
      });
    });
    providerServer.once("error", rejectStart);
    providerServer.listen(0, "127.0.0.1", () => {
      const address = providerServer?.address();
      const port =
        typeof address === "object" && address !== null ? address.port : -1;
      if (port < 0) {
        rejectStart(new Error("P9 provider server did not acquire a port"));
        return;
      }
      resolveStart(`http://127.0.0.1:${port}/v1`);
    });
  });

const DEFAULT_POLICY: ProviderRuntimeExecutionPolicy = {
  connectTimeoutMs: 2_000,
  firstEventTimeoutMs: 5_000,
  // ProviderRuntime measures the streaming budget from the first data event;
  // the test must keep a valid turn open across the production 10s renewal.
  streamIdleTimeoutMs: 40_000,
  turnTimeoutMs: 45_000,
  maxAttempts: 1,
  retryBackoffMs: 0,
};

const manifestJson = JSON.stringify({
  providerTurnId,
  executionId,
  sessionId,
  contextEpoch: 0,
  modelRef,
  instructionFragments: [],
  contextRefs: [],
  skillRefs: [],
  toolRefs: [],
  toolRoutes: [],
  outputContractRef,
  budgetDecision: { maxOutputTokens: maxDenseFrames + 2_000 },
  compiledRequestHash: "p9-dense-sse-lease-renewal",
  controlBasis: {
    projectPolicyRevision: 0,
    workspacePolicyRevision: 0,
    responsibilityRevision: 0,
    resourceBoundaryRevision: 0,
    authorizationDigest: "p9-dense-sse-lease-renewal",
    environmentRevision: "0",
  },
});

const providerRequest = {
  modelRef,
  instructions: [],
  messages: [{ role: "user" as const, text: "P9 dense SSE lease renewal" }],
  toolDefinitions: [],
  outputContractRef,
  budget: { maxOutputTokens: maxDenseFrames + 2_000 },
  cacheHints: [],
};

export const makeApp = (
  providerBaseUrl: string,
  fetcher: OpenAIResponsesFetch,
) => {
  const base = layer({ filename: databaseFile });
  const infra = Layer.mergeAll(
    base,
    ClockLive,
    RuntimeClockLive,
    IdGeneratorLive,
  );
  const domainEventJournal = Layer.provide(DomainEventJournalLive, infra);
  const recoveryAttentionFactStore = Layer.provide(
    RecoveryAttentionFactStoreLive,
    Layer.mergeAll(infra, domainEventJournal),
  );
  const transaction = Layer.provide(TransactionPortLive, infra);
  const repository = Layer.provide(ExecutionRepositoryLive, infra);
  const gate = NoHoldWorkReadmissionGateStoreLive;
  const repos = Layer.mergeAll(
    transaction,
    Layer.provide(CommandStoreLive, infra),
    domainEventJournal,
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(WorkWaitStoreLive, infra),
    Layer.provide(AgentExecutionStateStoreLive, infra),
    repository,
    Layer.provide(LeaseServiceLive, Layer.merge(infra, repository)),
    Layer.provide(FenceStopCheckLive, Layer.merge(infra, repository)),
    Layer.merge(recoveryAttentionFactStore, gate),
  );
  const providerTurnStore = Layer.provide(ProviderTurnStoreLive, infra);
  const providerRuntime = Layer.provide(
    ProviderRuntimeLive({ systemDefault: DEFAULT_POLICY }),
    Layer.mergeAll(
      OpenAIResponsesProviderLive(
        OpenAIResponsesFetchClient({
          baseUrl: providerBaseUrl,
          model: modelRef,
          allowUnauthenticated: true,
          fetch: fetcher,
        }),
      ),
      providerTurnStore,
      transaction,
      FixedSecretStoreLive(),
      infra,
    ),
  );
  const driver = Layer.effect(
    ExecutionDriverPort,
    Effect.gen(function* () {
      const runtime = yield* ProviderRuntime;
      const tx = yield* TransactionPort;
      const executions = yield* ExecutionRepository;
      return ExecutionDriverPort.of({
        drive: ({ execution }) =>
          Effect.gen(function* () {
            const lease = yield* tx.transact(
              executions.currentLease(execution.executionId),
            );
            if (Option.isNone(lease)) {
              return yield* Effect.die(
                new Error("P9 driver has no live lease"),
              );
            }
            denseState.initialLease = {
              generation: lease.value.generation,
              expiresAt: lease.value.expiresAt,
            };
            const result = yield* runtime.runTurn({
              providerTurnId,
              executionId: execution.executionId,
              sessionId: execution.sessionId,
              contextEpoch: parse(ContextEpochNumber)(0),
              modelRef,
              outputContractRef,
              manifestJson,
              request: providerRequest,
            });
            denseState.providerResult = result;
            return COMPLETED;
          }).pipe(
            Effect.mapError(
              (cause): ExecutionDriverError => ({
                _tag: "ExecutionDriverOperationalFailure",
                stage: "DriverDependency",
                sourceTag: "p9-dense-sse-provider",
                cause,
              }),
            ),
          ),
      });
    }),
  );
  const driverLayer = Layer.provide(
    driver,
    Layer.mergeAll(infra, repos, providerRuntime),
  );
  const core = Layer.mergeAll(
    infra,
    repos,
    NoPendingControlApprovalStoreLive,
    NoPendingExecutableApprovalStoreLive,
    WorkerDispatchPortLive,
    driverLayer,
    RuntimeSafetyGateLive(),
    Layer.provide(ExecutionLifecycleCommandRegistryTestLayer, repos),
  );
  return Layer.mergeAll(core, Layer.provide(CommandGatewayLive, core));
};

export const run = <A>(
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases Effect requirements
  effect: Effect.Effect<A, any, any>,
  // biome-ignore lint/suspicious/noExplicitAny: test helper erases layer requirements
  app: Layer.Layer<any, any, any>,
): Promise<A> =>
  Effect.runPromise(
    // biome-ignore lint/suspicious/noExplicitAny: provide erases test layer requirements
    Effect.provide(effect, app) as Effect.Effect<A, any, never>,
  );

export const seed = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, resource_source_json, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        [
          projectId,
          "p9-dense-sse",
          workspaceId,
          "{}",
          0,
          "{}",
          "local",
          JSON.stringify({ _tag: "LegacyUnknown" }),
          "Open",
          0,
          "t",
          "t",
        ],
      );
      yield* sql.unsafe(
        "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
        [sessionId, "WorkspacePrimary", workspaceId, 0, "t"],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
        [
          workspaceId,
          projectId,
          "p9-dense-sse",
          "{}",
          0,
          "{}",
          0,
          "{}",
          sessionId,
          "{}",
          0,
          0,
          "Active",
          "t",
          "t",
        ],
      );
    }),
  );
});

export const admit = Effect.gen(function* () {
  const gateway = yield* CommandGateway;
  const payload: AdmitExecutionPayload = {
    _tag: "WorkspaceMain",
    executionId,
    workspaceId,
    episode: {
      _tag: "InboxEpisode",
      entryKey: "p9-dense-sse-lease-renewal",
      inputKind: "Qualification",
    },
  };
  const commandId = parse(CommandId)(
    "cmd_018f2b3c-4d5e-7abc-8def-0123456789c1",
  );
  const authority: VerifiedRuntimeCommandAuthority = {
    _tag: "AdmitExecutionAuthority",
    submissionOrigin: "System",
    principal,
    commandId,
    semanticRequestFingerprint: semanticRequestFingerprint({
      commandType: "AdmitExecution",
      projectId,
      actor,
      schemaVersion: "1",
      payload,
    }),
    projectId,
    commandKind: "AdmitExecution",
    workspaceId,
    bindingKind: "WorkspaceMain",
  };
  const envelope: GatewayEnvelope<AdmitExecutionPayload> = {
    commandType: "AdmitExecution",
    commandId,
    projectId,
    actor,
    issuedAt: new Date().toISOString(),
    payload,
  };
  yield* gateway.execute(
    envelope,
    { _tag: "System", principal, causationRef: "p9-dense-sse" },
    authority,
  );
});

export const readLease = () => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT generation, expires_at FROM execution_leases WHERE execution_id = ?",
      )
      .get(executionId) as
      | { readonly generation: number; readonly expires_at: string }
      | undefined;
  } finally {
    db.close();
  }
};

export const readProviderState = () => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      attempt: db
        .prepare(
          "SELECT outcome, settled_at, canonical_event_prefix_json FROM provider_attempts WHERE provider_turn_id = ? AND attempt_no = 0",
        )
        .get(providerTurnId) as
        | {
            readonly outcome: string;
            readonly settled_at: string | null;
            readonly canonical_event_prefix_json: string;
          }
        | undefined,
      turn: db
        .prepare(
          "SELECT settled_at, finish_reason FROM provider_turns WHERE provider_turn_id = ?",
        )
        .get(providerTurnId) as
        | {
            readonly settled_at: string | null;
            readonly finish_reason: string | null;
          }
        | undefined,
    };
  } finally {
    db.close();
  }
};

export const countPersistedTextDeltas = (
  prefix: string | undefined,
): number => {
  if (prefix === undefined) return 0;
  try {
    const parsed: unknown = JSON.parse(prefix);
    if (!Array.isArray(parsed)) return 0;
    return parsed.filter(
      (event: unknown) =>
        typeof event === "object" &&
        event !== null &&
        "_tag" in event &&
        event._tag === "TextDelta",
    ).length;
  } catch {
    return 0;
  }
};

export const waitFor = async <A>(
  read: () => A,
  accept: (value: A) => boolean,
  timeoutMs: number,
): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (accept(value)) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  return read();
};

const redactDiagnostic = (value: string): string =>
  value
    .replace(/\b(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, "$1-[REDACTED]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|password|secret|authorization)\s*[:=]\s*)([^\s,;]+)/gi,
      "$1[REDACTED]",
    );

const safeErrorSummary = (error: unknown): string => {
  if (error instanceof Error)
    return redactDiagnostic(`${error.name}: ${error.message}`);
  try {
    const serialized = JSON.stringify(error, (key, value: unknown) =>
      /secret|token|authorization|password|api.?key|credential|cookie/i.test(
        key,
      )
        ? "[REDACTED]"
        : typeof value === "string"
          ? redactDiagnostic(value)
          : value,
    );
    return redactDiagnostic((serialized ?? String(error)).slice(0, 2_000));
  } catch {
    return redactDiagnostic(String(error));
  }
};

export const failureDiagnostics = (phase: string, error: unknown) => {
  let lease: ReturnType<typeof readLease>;
  try {
    lease = readLease();
  } catch (readError) {
    lease = undefined;
    const name = readError instanceof Error ? readError.name : typeof readError;
    phase = `${phase}; lease read failed (${name})`;
  }
  let providerState: ReturnType<typeof readProviderState> | undefined;
  try {
    providerState = readProviderState();
  } catch {
    providerState = undefined;
  }
  const errorType =
    error !== null && (typeof error === "object" || typeof error === "function")
      ? ((error as { constructor?: { name?: string }; _tag?: unknown })
          .constructor?.name ?? typeof error)
      : typeof error;
  const errorTag =
    error !== null && typeof error === "object" && "_tag" in error
      ? String(error._tag)
      : undefined;
  const errorMessage = safeErrorSummary(error);
  const driverErrorType =
    denseState.driverError !== undefined &&
    denseState.driverError !== null &&
    (typeof denseState.driverError === "object" ||
      typeof denseState.driverError === "function")
      ? ((denseState.driverError as { constructor?: { name?: string } })
          .constructor?.name ?? typeof denseState.driverError)
      : denseState.driverError === undefined
        ? null
        : typeof denseState.driverError;
  const driverErrorSummary =
    denseState.driverError === undefined
      ? null
      : safeErrorSummary(denseState.driverError);
  return {
    phase,
    error: {
      type: errorType,
      ...(errorTag === undefined ? {} : { tag: errorTag }),
      summary: errorMessage,
      ownPropertyNames:
        error !== null &&
        (typeof error === "object" || typeof error === "function")
          ? Object.getOwnPropertyNames(error)
          : [],
    },
    lease: {
      executionId,
      initialGeneration: denseState.initialLease?.generation ?? null,
      currentGeneration: lease?.generation ?? null,
      currentExpiresAt: lease?.expires_at ?? null,
    },
    frames: {
      read: denseState.framesConsumed,
      written: denseState.framesWritten,
      persistedTextDeltas: countPersistedTextDeltas(
        providerState?.attempt?.canonical_event_prefix_json,
      ),
    },
    provider: {
      serverListening: providerServer?.listening ?? false,
      requests: denseState.requestCount,
      activeResponses: denseState.activeResponses,
      frameCapReached: denseState.frameCapReached,
      driverErrorType,
      driverErrorSummary,
      attemptOutcome: providerState?.attempt?.outcome ?? null,
      attemptSettled:
        providerState?.attempt?.settled_at !== null &&
        providerState?.attempt?.settled_at !== undefined,
      turnFinishReason: providerState?.turn?.finish_reason ?? null,
      turnSettled:
        providerState?.turn?.settled_at !== null &&
        providerState?.turn?.settled_at !== undefined,
      resultEventKinds:
        denseState.providerResult?.events.map((event) => event._tag) ?? [],
    },
    daemon: "not spawned; runExecution is in-process for this test",
  };
};
