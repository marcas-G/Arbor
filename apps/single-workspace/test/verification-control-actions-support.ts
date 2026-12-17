import type { AgentActionHandlerInput } from "@arbor/agent-runtime";
import type {
  CommandGatewayService,
  CommandHandlerRegistryService,
  GatewayEnvelope,
} from "@arbor/application";
import {
  CommandHandlerRegistryLive,
  makeRecordVerificationEvidenceHandler,
  newUuid7,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  CommandId,
  EvidenceId,
  ExecutionId,
  type LeaseGeneration,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  SessionId,
  startVerification,
  ToolInvocationId,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import type {
  BlobStorePortService,
  ClockService,
  CommandStoreService,
  FormationProposalStoreService,
  MessageStoreService,
  SessionRepositoryService,
  ToolInvocationSettlement,
  ToolInvocationStoreService,
  TransactionPortService,
  VerificationRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeSingleWorkspaceControlActionHandlers } from "../src/runtime/control-actions.js";

export const executionId = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000001",
);
export const verificationTurnId = providerTurnInferenceId(executionId, 1);
export const previousVerificationTurnId = providerTurnInferenceId(
  executionId,
  0,
);
export const workspaceId = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000001",
);
export const projectId = parse(ProjectId)(
  "prj_00000000-0000-7000-8000-000000000001",
);
export const sessionId = parse(SessionId)(
  "ses_00000000-0000-7000-8000-000000000001",
);
export const verificationId = parse(VerificationId)(
  "ver_00000000-0000-7000-8000-000000000001",
);
export const toolInvocationId = parse(ToolInvocationId)(
  "tin_00000000-0000-7000-8000-000000000001",
);
export const evidenceId = parse(EvidenceId)(
  "evd_00000000-0000-7000-8000-000000000001",
);
export const principal = parse(Principal)("agent:verifier");

export const verification = startVerification({
  verificationId,
  workId: parse(WorkId)("wrk_00000000-0000-7000-8000-000000000001"),
  targetWorkRevision: parse(WorkRevision)(1),
  missionSnapshot: {
    goal: "verify",
    criteria: [
      {
        criterionId: "focused-test",
        requirement: "focused test passes",
        required: true,
      },
    ],
    riskRequirements: [],
  },
  verificationExecutionIds: [executionId],
});

export const execution = {
  executionId,
  projectId,
  workspaceId,
  sessionId,
  binding: {
    _tag: "ExecutionBoundAgentBinding" as const,
    parentExecutionId: null,
    mission: "verification-execution-v1",
  },
  admittedAt: "t",
  stopRequestedAt: null,
  state: { status: "Active" as const, settlement: null },
};

export const context = {
  _tag: "ExecutionOrigin" as const,
  principal,
  executionId,
  fencingGeneration: 0 as LeaseGeneration,
};

export const setup = (
  options: {
    readonly rejectConclusion?: boolean;
    readonly corruptBlobRead?: boolean;
    readonly toolStatus?:
      | "Succeeded"
      | "Failed"
      | "Interrupted"
      | "OutcomeUnknown";
    readonly toolSettlement?: ToolInvocationSettlement;
    readonly priorEvidenceReceipt?: "fencing" | "rejected" | "committed";
    readonly priorEvidenceFingerprintMismatch?: boolean;
    readonly priorEvidenceValidatorMissing?: boolean;
    readonly priorEvidenceCanonicalMismatch?: boolean;
    readonly priorConclusionReceipt?: "fencing" | "rejected" | "committed";
    readonly priorConclusionFingerprintMismatch?: boolean;
    readonly priorConclusionCanonicalMismatch?: boolean;
    readonly priorConclusionMalformedResult?: boolean;
    readonly tx?: TransactionPortService;
    readonly commandHandlerRegistry?: CommandHandlerRegistryService;
    readonly invocationArgumentsJson?: string;
    readonly invocationToolName?: string;
  } = {},
) => {
  const submitted: Array<GatewayEnvelope<unknown>> = [];
  let blob = new Uint8Array();
  let waitClears = 0;
  let waitPresent = true;
  let priorValidatorCalls = 0;
  let priorConclusionValidatorCalls = 0;
  const priorEvidenceCommandId = parse(CommandId)(
    `cmd_${newUuid7("record-verification-evidence", `${verificationTurnId}:1`)}`,
  );
  const priorEvidenceId = parse(EvidenceId)(
    `evd_${newUuid7("verification-evidence", `${verificationTurnId}:1`)}`,
  );
  const priorEvidencePayload = {
    verificationId,
    evidence: {
      evidenceId: priorEvidenceId,
      criterionId: "focused-test",
      kind: "ToolObservation" as const,
      toolInvocationId,
      observationRef: "observation:1",
      callRef: "tool-call-1",
      recordedAt: "2026-10-02T00:00:00.000Z",
    },
  };
  const priorEvidenceFingerprint = semanticRequestFingerprint({
    commandType: "RecordVerificationEvidence",
    projectId,
    actor: principal,
    schemaVersion: "1",
    payload: priorEvidencePayload,
  });
  const priorConclusionCommandId = parse(CommandId)(
    `cmd_${newUuid7("conclude-verification", `${verificationTurnId}:2`)}`,
  );
  const priorConclusionPayload = {
    verificationId,
    verdict: "Pass" as const,
    criteriaResults: [
      {
        criterionId: "focused-test",
        requirement: "focused test passes",
        required: true,
        verdict: "Pass" as const,
        evidenceRefs: [evidenceId],
      },
    ],
    summaryRef: "blob:summary",
  };
  const priorConclusionFingerprint = semanticRequestFingerprint({
    commandType: "ConcludeVerification",
    projectId,
    actor: principal,
    schemaVersion: "1",
    payload: priorConclusionPayload,
  });
  const gateway: CommandGatewayService = {
    execute: (envelope) => {
      submitted.push(envelope);
      if (
        options.rejectConclusion === true &&
        envelope.commandType === "ConcludeVerification"
      ) {
        return Effect.succeed({
          resolution: {
            _tag: "TerminalRejected",
            error: { _tag: "AuthorityDenied", reason: "test rejection" },
          },
        } as never);
      }
      return Effect.succeed({
        resolution: {
          _tag: "Committed",
          result:
            envelope.commandType === "RecordVerificationEvidence"
              ? { verificationId, evidenceId, state: "Recorded" }
              : {
                  verificationId,
                  state: "Concluded",
                  verdict: "Pass",
                  summaryRef: "blob:summary",
                  wakeSignals: [],
                  channel1Release: {
                    workId: verification.workId,
                    targetWorkRevision: verification.targetWorkRevision,
                  },
                },
        },
      } as never);
    },
  };
  const blobs: BlobStorePortService = {
    put: (bytes) =>
      Effect.sync(() => {
        blob = bytes.slice();
        return "blob:summary";
      }),
    get: () =>
      Effect.succeed(
        options.corruptBlobRead === true ? new Uint8Array([0]) : blob,
      ),
    stream: () => Stream.empty,
  };
  const tx = {
    transact: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
  } as TransactionPortService;
  const dependencies = {
    gateway,
    commandReceipts: {
      findResolution: (commandId) => {
        const isEvidence = commandId === priorEvidenceCommandId;
        const isConclusion = commandId === priorConclusionCommandId;
        if (
          (isEvidence && options.priorEvidenceReceipt === undefined) ||
          (isConclusion && options.priorConclusionReceipt === undefined) ||
          (!isEvidence && !isConclusion)
        ) {
          return Effect.succeed(Option.none());
        }
        const priorReceiptKind = isEvidence
          ? options.priorEvidenceReceipt
          : options.priorConclusionReceipt;
        if (priorReceiptKind === undefined)
          return Effect.succeed(Option.none());
        return Effect.succeed(
          Option.some({
            commandId,
            projectId,
            semanticRequestFingerprint:
              (isEvidence &&
                options.priorEvidenceFingerprintMismatch === true) ||
              (isConclusion &&
                options.priorConclusionFingerprintMismatch === true)
                ? "bad-fingerprint"
                : isEvidence
                  ? priorEvidenceFingerprint
                  : priorConclusionFingerprint,
            schemaVersion: "1",
            fingerprintAlgorithmVersion: 1,
            resolution:
              priorReceiptKind === "committed"
                ? "Committed"
                : "TerminalRejected",
            resultJson:
              priorReceiptKind !== "committed"
                ? null
                : isEvidence
                  ? JSON.stringify({
                      verificationId,
                      evidenceId: priorEvidenceId,
                      state: "Recorded",
                    })
                  : options.priorConclusionMalformedResult === true
                    ? JSON.stringify({ unexpected: true })
                    : JSON.stringify({
                        verificationId,
                        state: "Concluded",
                        verdict: "Pass",
                        summaryRef: "blob:summary",
                        wakeSignals: [],
                        channel1Release: {
                          workId: verification.workId,
                          targetWorkRevision: verification.targetWorkRevision,
                        },
                      }),
            terminalErrorJson:
              priorReceiptKind === "fencing"
                ? JSON.stringify({ _tag: "FencingRejected" })
                : priorReceiptKind === "rejected"
                  ? JSON.stringify({
                      _tag: "AuthorityDenied",
                      reason: "denied",
                    })
                  : null,
            createdAt: "2026-10-02T00:00:00.000Z",
            settledAt: "2026-10-02T00:00:01.000Z",
          } as never),
        );
      },
    } as Pick<CommandStoreService, "findResolution">,
    commandHandlerRegistry:
      options.commandHandlerRegistry ??
      ({
        lookup: (commandType: string) =>
          commandType === "RecordVerificationEvidence" &&
          options.priorEvidenceReceipt !== undefined
            ? Option.some({
                commandType,
                schemaVersion: "1",
                ...(options.priorEvidenceValidatorMissing === true
                  ? {}
                  : {
                      validateReceiptReplay: () => {
                        priorValidatorCalls += 1;
                        return options.priorEvidenceCanonicalMismatch === true
                          ? Effect.fail({
                              _tag: "PersistenceCorruption",
                            } as never)
                          : Effect.void;
                      },
                    }),
              } as never)
            : commandType === "ConcludeVerification" &&
                options.priorConclusionReceipt !== undefined
              ? Option.some({
                  commandType,
                  schemaVersion: "2",
                  priorReceiptSchemaVersions: ["1"],
                  validateReceiptReplay: () => {
                    priorConclusionValidatorCalls += 1;
                    return options.priorConclusionCanonicalMismatch === true
                      ? Effect.fail({ _tag: "PersistenceCorruption" } as never)
                      : Effect.void;
                  },
                } as never)
              : Option.none(),
      } as CommandHandlerRegistryService),
    blobs,
    clock: {
      now: () => Effect.succeed("2026-10-02T00:00:00.000Z"),
    } as ClockService,
    tx: options.tx ?? tx,
    verifications: {
      findByExecutionId: () => Effect.succeed(Option.some(verification)),
    } as unknown as VerificationRepositoryService,
    sessions: {
      listEntries: () =>
        Effect.succeed([
          {
            sessionId,
            sequence: 1,
            entryKind: "Observation" as const,
            payload: {
              _tag: "ToolResult",
              callRef: "tool-call-1",
              invocationId: toolInvocationId,
              observationRef: "observation:1",
              status: options.toolStatus ?? "Succeeded",
            },
            createdAt: "t",
          },
        ]),
    } as unknown as SessionRepositoryService,
    toolInvocations: {
      findById: () =>
        Effect.succeed(
          Option.some({
            invocationId: toolInvocationId,
            executionId,
            workspaceId,
            toolName: "shell",
            toolVersion: "1",
            sideEffectSemantics: "ReadOnly",
            argumentsJson: "{}",
            resolvedRegions: [],
            approvalId: null,
            intentAt: "t",
            settledAt: "t2",
            settlement: options.toolSettlement ?? { _tag: "Success" },
            resultRef: null,
          }),
        ),
    } as unknown as ToolInvocationStoreService,
    loopSteps: {
      findCurrent: () =>
        Effect.succeed(
          Option.some({
            identity: { executionId, logicalStepNo: 0, repairAttempt: 0 },
            providerTurnId: verificationTurnId,
            state: "ActionsInProgress",
          }),
        ),
      listActions: () =>
        Effect.succeed([
          {
            actionIndex: 1,
            state: "Pending",
            routeKind: "Control",
            callRef: "control-1",
            actionKind:
              options.invocationToolName ??
              "arbor_record_verification_evidence",
            inputHash: sha256Hex(options.invocationArgumentsJson ?? "{}"),
            updatedAt: "2026-10-02T00:00:00.000Z",
          },
        ]),
    } as never,
    messages: {} as MessageStoreService,
    workspaces: {} as WorkspaceRepositoryService,
    works: {} as WorkRepositoryService,
    proposals: {} as FormationProposalStoreService,
    inbox: { admitUpsert: () => Effect.void },
    waits: {
      findByWork: () =>
        Effect.succeed(
          waitPresent && verification.workId !== null
            ? Option.some({
                workId: verification.workId,
                waitSpec: {
                  mode: "Any" as const,
                  conditions: [
                    {
                      _tag: "VerificationChanged" as const,
                      workId: verification.workId,
                      targetWorkRevision:
                        verification.targetWorkRevision as never,
                    },
                  ],
                },
                registeredAt: "t",
                updatedAt: "t",
              })
            : Option.none(),
        ),
      clear: () =>
        Effect.sync(() => {
          waitClears += 1;
          waitPresent = false;
        }),
      upsert: () => Effect.void,
    },
  };
  return {
    submitted,
    readBlob: () => new TextDecoder().decode(blob),
    priorValidatorCalls: () => priorValidatorCalls,
    priorConclusionValidatorCalls: () => priorConclusionValidatorCalls,
    waitClears: () => waitClears,
    handlers: makeSingleWorkspaceControlActionHandlers(dependencies),
  };
};

export const input = (
  action: AgentActionHandlerInput["action"],
  outputPosition: number,
  generation: number = 0,
): AgentActionHandlerInput => ({
  action,
  invocation: {
    providerTurnId: verificationTurnId,
    outputPosition,
    callRef: `control-${outputPosition}`,
    toolName:
      action._tag === "RecordVerificationEvidence"
        ? "arbor_record_verification_evidence"
        : "arbor_conclude_verification",
    argumentsJson: "{}",
  },
  execution,
  context: { ...context, fencingGeneration: generation as LeaseGeneration },
});

export const makeVerificationReplayFixture = () => {
  const occurrence = `${verificationTurnId}:1`;
  const replayEvidenceId = parse(EvidenceId)(
    `evd_${newUuid7("verification-evidence", occurrence)}`,
  );
  const replayRecordedAt = "2026-10-02T00:00:00.000Z";
  const verificationRows = {
    findById: (id: VerificationId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const rows = yield* sql.unsafe<{ verification_id: string }>(
          "SELECT verification_id FROM p8_replay_verifications WHERE verification_id = ?",
          [id],
        );
        return rows.length === 1 ? Option.some(verification) : Option.none();
      }),
  };
  const evidenceRows = {
    append: () => Effect.void,
    listByVerification: (id: VerificationId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const rows = yield* sql.unsafe<{ evidence_id: string }>(
          "SELECT evidence_id FROM p8_replay_evidence WHERE verification_id = ?",
          [id],
        );
        return rows.map(() => ({
          evidenceId: replayEvidenceId,
          verificationId: id,
          criterionId: "focused-test",
          kind: "ToolObservation" as const,
          artifactRef: null,
          observedEnvironmentRevision: null,
          recordedByExecutionId: executionId,
          recordedAt: replayRecordedAt,
          toolInvocationId,
          observationRef: "observation:1",
          callRef: "tool-call-1",
        }));
      }),
  };
  const registeredHandler = makeRecordVerificationEvidenceHandler({
    verifications: verificationRows as never,
    evidence: evidenceRows as never,
  });
  const registryLayer = CommandHandlerRegistryLive([
    registeredHandler as never,
  ]);
  const createReplayTables = Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "CREATE TABLE p8_replay_verifications (verification_id TEXT PRIMARY KEY)",
    );
    yield* sql.unsafe(
      "CREATE TABLE p8_replay_evidence (evidence_id TEXT PRIMARY KEY, verification_id TEXT NOT NULL)",
    );
  });
  const seedReplayRows = Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO p8_replay_verifications (verification_id) VALUES (?)",
      [verificationId],
    );
    yield* sql.unsafe(
      "INSERT INTO p8_replay_evidence (evidence_id, verification_id) VALUES (?, ?)",
      [replayEvidenceId, verificationId],
    );
  });
  return {
    replayEvidenceId,
    replayRecordedAt,
    registeredHandler,
    registryLayer,
    createReplayTables,
    seedReplayRows,
  };
};

export const evidenceAction = {
  _tag: "RecordVerificationEvidence" as const,
  criterionId: "focused-test",
  sourceCallRef: "tool-call-1",
};

export const conclusionAction = {
  _tag: "ConcludeVerification" as const,
  verdict: "Pass" as const,
  criteriaResults: [
    {
      criterionId: "focused-test",
      requirement: "focused test passes",
      required: true,
      verdict: "Pass" as const,
      evidenceRefs: [evidenceId],
    },
  ],
  summary: "Focused verification passed.",
};
