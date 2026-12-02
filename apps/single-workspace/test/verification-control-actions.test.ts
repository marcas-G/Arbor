import {
  ControlActionAuthorizer,
  makeControlToolRegistry,
  selectInitialAgentLoopStepCursor,
} from "@arbor/agent-runtime";
import {
  CommandHandlerRegistry,
  makeConcludeVerificationHandler,
} from "@arbor/application";
import { CommandId, parse } from "@arbor/domain";
import {
  AgentLoopStepStoreLive,
  layer as sqliteLayer,
  TransactionPortLive,
} from "@arbor/persistence-sqlite";
import {
  AgentLoopStepStore,
  Clock,
  CommandStore,
  ControlApprovalStore,
  InboxProjectionStore,
  PermissionGrantRepository,
  sha256Hex,
  TransactionPort,
  TransactionScope,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { executeAgentLoopActions } from "../../../packages/agent-runtime/src/agent-loop-actions.js";
import { ControlActionAuthorizerLive } from "../src/runtime/control-action-authorizer.js";
import {
  conclusionAction,
  context,
  evidenceAction,
  evidenceId,
  execution,
  executionId,
  input,
  makeVerificationReplayFixture,
  previousVerificationTurnId,
  principal,
  projectId,
  sessionId,
  setup,
  toolInvocationId,
  verification,
  verificationId,
  verificationTurnId,
  workspaceId,
} from "./verification-control-actions-support.js";

describe("verification control actions", () => {
  it("decodes a registered v1 ConcludeVerification receipt and validates canonical replay before settling", async () => {
    const state = setup({ priorConclusionReceipt: "committed" });
    const handler = state.handlers.find(
      (candidate) => candidate.action === "ConcludeVerification",
    );
    const result = await Effect.runPromise(
      handler?.handle(input(conclusionAction, 2, 1)) as Effect.Effect<unknown>,
    );
    expect(result).toMatchObject({
      _tag: "Settle",
      settlement: {
        _tag: "Completed",
        result: {
          _tag: "VerificationConcluded",
          verificationId,
          verdict: "Pass",
        },
      },
    });
    expect(state.priorConclusionValidatorCalls()).toBe(1);
    expect(state.submitted).toHaveLength(0);
  });

  it("validates a canonical v2 ConcludeVerification receipt on the prior-generation replay path", async () => {
    const commandId = parse(CommandId)(
      "cmd_00000000-0000-7000-8000-000000000002",
    );
    const criteriaResults = [
      {
        criterionId: "focused-test",
        requirement: "focused test passes",
        required: true,
        verdict: "Pass" as const,
        evidenceRefs: [evidenceId],
      },
    ];
    const concluded = {
      ...verification,
      snapshotStatus: "Available" as const,
      criteriaResults,
      evidenceRefs: [evidenceId],
      summaryRef: "blob:summary",
      state: { status: "Concluded" as const, verdict: "Pass" as const },
    };
    const result = {
      verificationId,
      state: "Concluded" as const,
      verdict: "Pass" as const,
      summaryRef: "blob:summary",
      missionSnapshot: verification.missionSnapshot,
      criteriaResults,
      snapshotStatus: "Available" as const,
      conclusionReason: null,
      wakeSignals: [],
      channel1Release: {
        workId: verification.workId,
        targetWorkRevision: verification.targetWorkRevision,
      },
    };
    const payload = {
      verificationId,
      verdict: "Pass" as const,
      criteriaResults,
      summaryRef: "blob:summary",
    };
    const event = {
      sequence: 1,
      projectId,
      eventType: "VerificationConcluded",
      eventVersion: 2,
      occurredAt: "2026-10-02T00:00:01.000Z",
      aggregateRef: verificationId,
      actor: principal,
      causedByCommandId: commandId,
      payload: {
        verificationId,
        workId: verification.workId,
        targetWorkRevision: verification.targetWorkRevision,
        verdict: "Pass",
        conclusionReason: null,
        evidenceRefs: [evidenceId],
        summaryRef: "blob:summary",
        missionSnapshot: verification.missionSnapshot,
        criteriaResults,
        snapshotStatus: "Available",
      },
    };
    const handler = makeConcludeVerificationHandler({
      verifications: {
        findById: () => Effect.succeed(Option.some(concluded as never)),
        concludeIfOpen: () => Effect.die("replay must not execute"),
      } as never,
      evidence: {
        listByVerification: () =>
          Effect.succeed([
            { evidenceId, criterionId: "focused-test" } as never,
          ]),
      } as never,
      works: {
        findById: () => Effect.succeed(Option.some({ workspaceId } as never)),
      } as never,
      journal: {
        lastSequence: () => Effect.succeed(1),
        readAfter: () => Effect.succeed([event] as never),
      } as never,
    });
    const receipt = {
      commandId,
      projectId,
      schemaVersion: "2",
      resolution: { _tag: "Committed", result },
    };
    const envelope = {
      commandId,
      projectId,
      actor: principal,
      payload,
      issuedAt: "2026-10-02T00:00:01.000Z",
    };

    const replay = handler.validateReceiptReplay;
    expect(replay).toBeDefined();
    if (replay === undefined) throw new Error("replay validator missing");
    await expect(
      Effect.runPromise(
        Effect.provideService(
          replay(
            receipt as never,
            payload as never,
            envelope as never,
            context,
          ),
          TransactionScope,
          { session: { id: "replay-test" } },
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["non-fencing rejection", { priorConclusionReceipt: "rejected" as const }],
    [
      "fingerprint mismatch",
      {
        priorConclusionReceipt: "committed" as const,
        priorConclusionFingerprintMismatch: true,
      },
    ],
    [
      "canonical row/event mismatch",
      {
        priorConclusionReceipt: "committed" as const,
        priorConclusionCanonicalMismatch: true,
      },
    ],
    [
      "malformed prior result",
      {
        priorConclusionReceipt: "committed" as const,
        priorConclusionMalformedResult: true,
      },
    ],
  ])(
    "does not replay or replace a prior ConcludeVerification with %s",
    async (_label, options) => {
      const state = setup(options);
      const handler = state.handlers.find(
        (candidate) => candidate.action === "ConcludeVerification",
      );
      const exit = await Effect.runPromise(
        Effect.exit(
          handler?.handle(input(conclusionAction, 2, 1)) as Effect.Effect<
            unknown,
            unknown
          >,
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect(state.submitted).toHaveLength(0);
    },
  );

  it("converges a committed prior-generation Evidence receipt through its registered validator", async () => {
    const state = setup({ priorEvidenceReceipt: "committed" });
    const handler = state.handlers.find(
      (candidate) => candidate.action === "RecordVerificationEvidence",
    );
    const result = await Effect.runPromise(
      handler?.handle(input(evidenceAction, 1, 1)) as Effect.Effect<unknown>,
    );
    expect(result).toMatchObject({ _tag: "Observation" });
    expect(state.priorValidatorCalls()).toBe(1);
    expect(state.submitted).toHaveLength(0);
  });

  it("returns from gen1 Evidence replay with a real SQLite transaction and the registered validator", async () => {
    const replayFixture = makeVerificationReplayFixture();
    const app = Layer.provideMerge(
      TransactionPortLive,
      sqliteLayer({ filename: ":memory:" }),
    );
    const program = Effect.gen(function* () {
      yield* replayFixture.createReplayTables;
      yield* replayFixture.seedReplayRows;
      const registry = yield* CommandHandlerRegistry;
      const tx = yield* TransactionPort;
      const state = setup({
        priorEvidenceReceipt: "committed",
        tx,
        commandHandlerRegistry: registry,
      });
      const handler = state.handlers.find(
        (candidate) => candidate.action === "RecordVerificationEvidence",
      );
      const result = yield* handler?.handle(
        input(evidenceAction, 1, 1),
      ) as Effect.Effect<unknown>;
      return { result, submitted: state.submitted };
    }).pipe(Effect.provide(replayFixture.registryLayer));
    const observed = await Effect.runPromise(Effect.provide(program, app));
    expect(observed.result).toMatchObject({ _tag: "Observation" });
    expect(observed.submitted).toHaveLength(0);
  });

  it("resumes step 1 Pending Control through the real SQLite store, registry, authorizer, and receipt validator", async () => {
    const replayFixture = makeVerificationReplayFixture();
    const invocationArgumentsJson = JSON.stringify({
      criterionId: "focused-test",
      sourceCallRef: "tool-call-1",
    });
    const commandRegistryLayer = replayFixture.registryLayer;
    const sqlite = sqliteLayer({ filename: ":memory:" });
    const txLayer = Layer.provide(TransactionPortLive, sqlite);
    const clockLayer = Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-10-02T00:00:00.000Z"),
    });
    const stepStoreLayer = Layer.provide(
      AgentLoopStepStoreLive,
      Layer.merge(sqlite, clockLayer),
    );
    const workspaceLayer = Layer.succeed(WorkspaceRepository, {
      findById: () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* sql.unsafe("SELECT 1");
          return Option.some({ workspacePolicy: {} } as never);
        }),
    } as never);
    const authorizerDependencies = Layer.mergeAll(
      clockLayer,
      commandRegistryLayer,
      Layer.succeed(ControlApprovalStore, {} as never),
      Layer.succeed(CommandStore, {} as never),
      Layer.succeed(InboxProjectionStore, {} as never),
      Layer.succeed(PermissionGrantRepository, {} as never),
      txLayer,
      workspaceLayer,
    );
    const authorizerLayer = Layer.provideMerge(
      ControlActionAuthorizerLive,
      authorizerDependencies,
    );
    const app = Layer.mergeAll(
      sqlite,
      txLayer,
      clockLayer,
      stepStoreLayer,
      commandRegistryLayer,
      authorizerLayer,
    );
    const basis = {
      projectPolicyRevision: 0,
      workspacePolicyRevision: 0,
      responsibilityRevision: 0,
      resourceBoundaryRevision: 0,
      authorizationDigest: "authz",
      environmentRevision: "env0",
    };
    const program = Effect.gen(function* () {
      const sql = yield* SqlClient;
      const tx = yield* TransactionPort;
      const loopSteps = yield* AgentLoopStepStore;
      const authorizer = yield* ControlActionAuthorizer;
      yield* replayFixture.createReplayTables;
      yield* sql.unsafe(
        "CREATE TABLE executions (execution_id TEXT PRIMARY KEY, settled_at TEXT)",
      );
      yield* sql.unsafe(
        "CREATE TABLE execution_leases (execution_id TEXT PRIMARY KEY, worker_id TEXT, worker_incarnation_id TEXT, generation INTEGER, expires_at TEXT)",
      );
      yield* sql.unsafe(
        "CREATE TABLE agent_loop_steps (execution_id TEXT, logical_step_no INTEGER, repair_attempt INTEGER, provider_turn_id TEXT, predecessor_logical_step_no INTEGER, predecessor_repair_attempt INTEGER, manifest_id TEXT, state TEXT, decoder_version TEXT, provider_failure_json TEXT, repair_disposition_json TEXT, successor_json TEXT, next_step_reason TEXT, decoded_output_hash TEXT, model_output_session_sequence INTEGER, next_action_index INTEGER, settlement_json TEXT, migration_provenance_json TEXT, revision INTEGER, updated_at TEXT, PRIMARY KEY(execution_id, logical_step_no, repair_attempt))",
      );
      yield* sql.unsafe(
        "CREATE TABLE agent_loop_step_actions (execution_id TEXT, logical_step_no INTEGER, repair_attempt INTEGER, action_index INTEGER, logical_action_id TEXT, call_ref TEXT, route_kind TEXT, action_kind TEXT, input_hash TEXT, state TEXT, result_ref TEXT, settlement_ref TEXT, disposition_json TEXT, observation_source_ref TEXT, revision INTEGER, updated_at TEXT, PRIMARY KEY(execution_id, logical_step_no, repair_attempt, action_index))",
      );
      yield* sql.unsafe(
        "CREATE TABLE session_observations (source_ref TEXT PRIMARY KEY, payload_json TEXT NOT NULL)",
      );
      yield* replayFixture.seedReplayRows;
      yield* sql.unsafe(
        "INSERT INTO executions (execution_id, settled_at) VALUES (?, NULL)",
        [executionId],
      );
      yield* sql.unsafe(
        "INSERT INTO execution_leases (execution_id, worker_id, worker_incarnation_id, generation, expires_at) VALUES (?, 'worker-gen1', 'inc-gen1', 1, '2026-10-03T00:00:00.000Z')",
        [executionId],
      );
      yield* sql.unsafe(
        `INSERT INTO agent_loop_steps (execution_id, logical_step_no, repair_attempt, provider_turn_id, predecessor_logical_step_no, predecessor_repair_attempt, manifest_id, state, successor_json, next_action_index, revision, updated_at) VALUES (?, 0, 0, '${previousVerificationTurnId}', NULL, NULL, NULL, 'NextStepReady', ?, 1, 1, '2026-10-02T00:00:00.000Z')`,
        [
          executionId,
          JSON.stringify({
            executionId,
            logicalStepNo: 1,
            repairAttempt: 0,
            providerTurnId: verificationTurnId,
          }),
        ],
      );
      yield* sql.unsafe(
        `INSERT INTO agent_loop_steps (execution_id, logical_step_no, repair_attempt, provider_turn_id, predecessor_logical_step_no, predecessor_repair_attempt, manifest_id, state, next_action_index, revision, updated_at) VALUES (?, 1, 0, '${verificationTurnId}', 0, 0, NULL, 'ActionsInProgress', 1, 0, '2026-10-02T00:00:00.000Z')`,
        [executionId],
      );
      yield* sql.unsafe(
        "INSERT INTO agent_loop_step_actions (execution_id, logical_step_no, repair_attempt, action_index, logical_action_id, call_ref, route_kind, action_kind, input_hash, state, result_ref, observation_source_ref, revision, updated_at) VALUES (?, 1, 0, 0, 'lac-read-applied', 'read-call', 'Executable', 'shell', ?, 'Applied', 'result-read', 'observation-read', 1, '2026-10-02T00:00:00.000Z')",
        [executionId, sha256Hex("{}")],
      );
      const replayLogicalActionId = `lac_${sha256Hex(
        JSON.stringify({
          executionId,
          providerTurnId: verificationTurnId,
          callRef: "control-1",
          routeKind: "Control",
          actionKind: "record_verification_evidence",
        }),
      )}`;
      yield* sql.unsafe(
        "INSERT INTO agent_loop_step_actions (execution_id, logical_step_no, repair_attempt, action_index, logical_action_id, call_ref, route_kind, action_kind, input_hash, state, revision, updated_at) VALUES (?, 1, 0, 1, ?, 'control-1', 'Control', 'record_verification_evidence', ?, 'Pending', 0, '2026-10-02T00:00:00.000Z')",
        [
          executionId,
          replayLogicalActionId,
          sha256Hex(invocationArgumentsJson),
        ],
      );
      const steps = yield* tx.transact(loopSteps.listByExecution(executionId));
      const cursor = selectInitialAgentLoopStepCursor(steps);
      expect(cursor).toEqual({ logicalStepNo: 1, repairAttempt: 0 });
      const current = yield* tx.transact(loopSteps.findCurrent(executionId));
      const handlerState = setup({
        priorEvidenceReceipt: "committed",
        tx,
        commandHandlerRegistry: yield* CommandHandlerRegistry,
        invocationArgumentsJson,
        invocationToolName: "record_verification_evidence",
      });
      const controlRegistry = makeControlToolRegistry(handlerState.handlers);
      const evidenceDefinition = controlRegistry
        .definitions()
        .find(
          (definition) => definition.name === "record_verification_evidence",
        );
      if (evidenceDefinition === undefined) {
        throw new Error(
          "record_verification_evidence control is missing from the actual registry",
        );
      }
      const executionForAction = {
        ...execution,
        binding: { _tag: "WorkspaceExecution", workspaceId },
      } as never;
      const contextForAction = {
        ...context,
        fencingGeneration: 1,
        workerId: "worker-gen1",
        workerIncarnationId: "inc-gen1",
      } as never;
      const outcome = yield* executeAgentLoopActions({
        input: { execution: executionForAction, context: contextForAction },
        preparedTurn: {
          manifest: {
            providerTurnId: verificationTurnId,
            executionId,
            sessionId,
            contextEpoch: 0,
            controlBasis: basis,
          },
          toolRoutes: [
            { name: "shell", route: "Executable" },
            {
              name: evidenceDefinition.name,
              route: "Control",
              stableId: evidenceDefinition.stableId,
              version: evidenceDefinition.version,
              hash: evidenceDefinition.hash,
            },
          ],
        } as never,
        decodedOutput: {
          text: "",
          finishReason: "ToolCalls",
          toolInvocations: [
            {
              providerTurnId: verificationTurnId,
              outputPosition: 0,
              callRef: "read-call",
              toolName: "shell",
              argumentsJson: "{}",
            },
            {
              providerTurnId: verificationTurnId,
              outputPosition: 1,
              callRef: "control-1",
              toolName: "record_verification_evidence",
              argumentsJson: invocationArgumentsJson,
            },
          ],
        } as never,
        turn: 1,
        ...(Option.isSome(current) ? { currentLoopStep: current.value } : {}),
        loopSteps,
        loopStepFence: {
          executionId,
          workerId: "worker-gen1",
          workerIncarnationId: "inc-gen1",
          fencingGeneration: 1,
        },
        tx,
        sessions: {
          listEntries: () =>
            Effect.succeed([
              {
                sessionId,
                sequence: 1,
                entryKind: "Observation",
                payload: {
                  _tag: "ToolResult",
                  callRef: "tool-call-1",
                  invocationId: toolInvocationId,
                  observationRef: "observation:1",
                  status: "Succeeded",
                },
                createdAt: replayFixture.replayRecordedAt,
              },
            ]),
          supportsTypedTimeline: () => Effect.succeed(false),
          appendEntryIdempotent: (
            _sessionId: string,
            source: { readonly ref: string },
            entry: { readonly payload: unknown },
          ) =>
            Effect.gen(function* () {
              const client = yield* SqlClient;
              yield* client.unsafe(
                "INSERT OR IGNORE INTO session_observations (source_ref, payload_json) VALUES (?, ?)",
                [source.ref, JSON.stringify(entry.payload)],
              );
            }),
        } as never,
        controlRegistry,
        controlAuthorizer: authorizer,
        currentControlBasis: () => Effect.succeed(basis as never),
        admit: () => Effect.succeed("Continue"),
        failure: (cause: unknown) => cause as never,
        now: () => Effect.succeed(replayFixture.replayRecordedAt),
      } as never);
      const actions = yield* tx.transact(
        loopSteps.listActions({
          executionId,
          logicalStepNo: 1,
          repairAttempt: 0,
        }),
      );
      const updatedStep = yield* tx.transact(
        loopSteps.findCurrent(executionId),
      );
      const observations = yield* sql.unsafe<{ payload_json: string }>(
        "SELECT payload_json FROM session_observations",
      );
      return { outcome, actions, updatedStep, observations };
    }).pipe(Effect.provide(commandRegistryLayer));
    const observed = await Effect.runPromise(Effect.provide(program, app));
    expect(observed.outcome).toMatchObject({ _tag: "Completed" });
    expect(observed.actions[1]).toMatchObject({
      actionKind: "record_verification_evidence",
      state: "Applied",
      revision: 1,
    });
    expect(observed.updatedStep).toMatchObject({
      _tag: "Some",
      value: { state: "ActionsInProgress", nextActionIndex: 2, revision: 1 },
    });
    expect(observed.observations).toHaveLength(1);
    expect(observed.observations[0]?.payload_json).toContain(
      "VerificationEvidenceRecorded",
    );
  });
});
