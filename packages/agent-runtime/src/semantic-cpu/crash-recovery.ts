import {
  type CanonicalPacketId,
  type CanonicalRegRef,
  type ExecutionId,
  makeAuditProvenance,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  CpuInstructionIntentRecord,
  CpuIntentStoreService,
  CpuPacketRecord,
  CpuPacketStoreService,
  CpuRegisterStoreService,
  CpuRunRecord,
  CpuRunStoreService,
  PortableInputItem,
  SemanticCpuStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export interface StartupRecoverySweepResult {
  readonly preservedApprovals: ReadonlyArray<{
    readonly executionId: ExecutionId;
    readonly packetId: CanonicalPacketId;
    readonly instructionIndex: number;
  }>;
  readonly resumableIntents: ReadonlyArray<CpuInstructionIntentRecord>;
  readonly newlyBlockedOutcomeUnknown: ReadonlyArray<{
    readonly executionId: ExecutionId;
    readonly workspaceId: WorkspaceId;
    readonly packetId: CanonicalPacketId;
    readonly instructionIndex: number;
    readonly targetName: string;
    readonly toolInvocationId: string | null;
  }>;
  readonly interruptedIdempotentClosed: number;
}

/**
 * Phase 1 Startup Exclusive Recovery Sweep (0 LLM, idempotent across restarts):
 * - `AWAITING_APPROVAL`: preserved in-place as `SUSPENDED_APPROVAL`.
 * - `INTENT_PENDING`: queued for policy re-check & resumption (never dispatched yet).
 * - `INTENT_DISPATCHED` with `nonIdempotent === true` (all `shell@3` & outbound MCP):
 *     transitions idempotently to `OUTCOME_UNKNOWN` -> `BLOCKED_OUTCOME_UNKNOWN`
 *     (zero silent auto-replay even in Bypass; repeat restarts emit 0 duplicates).
 * - `INTENT_DISPATCHED` with `nonIdempotent === false`: closed as
 *     `DONE_INTERRUPTED_LOCAL_FS` for safe recovery.
 */
export const runSemanticCpuStartupRecovery = (input: {
  readonly now: string;
  readonly runs: CpuRunStoreService;
  readonly packets: CpuPacketStoreService;
  readonly intents: CpuIntentStoreService;
}): Effect.Effect<
  StartupRecoverySweepResult,
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const unfinished = yield* input.intents.listUnfinished();
    const preservedApprovals: Array<{
      readonly executionId: ExecutionId;
      readonly packetId: CanonicalPacketId;
      readonly instructionIndex: number;
    }> = [];
    const resumableIntents: CpuInstructionIntentRecord[] = [];
    const newlyBlockedOutcomeUnknown: Array<{
      readonly executionId: ExecutionId;
      readonly workspaceId: WorkspaceId;
      readonly packetId: CanonicalPacketId;
      readonly instructionIndex: number;
      readonly targetName: string;
      readonly toolInvocationId: string | null;
    }> = [];
    let interruptedIdempotentClosed = 0;

    for (const intent of unfinished) {
      if (intent.status === "AWAITING_APPROVAL") {
        preservedApprovals.push({
          executionId: intent.executionId,
          packetId: intent.packetId,
          instructionIndex: intent.instructionIndex,
        });
        continue;
      }
      if (intent.status === "OUTCOME_UNKNOWN") {
        // Already blocked from a previous crash sweep — strictly idempotent.
        continue;
      }
      if (intent.status === "INTENT_PENDING") {
        resumableIntents.push(intent);
        continue;
      }
      if (intent.status === "INTENT_DISPATCHED") {
        if (intent.nonIdempotent) {
          yield* input.intents.updateStatus({
            executionId: intent.executionId,
            packetId: intent.packetId,
            instructionIndex: intent.instructionIndex,
            attempt: intent.attempt,
            status: "OUTCOME_UNKNOWN",
            failureJson: JSON.stringify({
              reason: "INDETERMINATE_SIDE_EFFECT",
              detail: `Non-idempotent instruction "${intent.targetName}" was interrupted after dispatch; awaiting human ResolveOutcomeUnknownAction.`,
            }),
            updatedAt: input.now,
          });
          yield* input.packets.updateStatus({
            executionId: intent.executionId,
            packetId: intent.packetId,
            status: "BLOCKED_OUTCOME_UNKNOWN",
          });
          const runOpt = yield* input.runs.findByExecutionId(
            intent.executionId,
          );
          if (Option.isSome(runOpt)) {
            const run = runOpt.value;
            yield* input.runs.upsert({
              ...run,
              status: "BLOCKED_OUTCOME_UNKNOWN",
              suspendedPacketId: intent.packetId,
              suspendedInstrIndex: intent.instructionIndex,
              waitTargetKind: "OUTCOME_UNKNOWN",
              updatedAt: input.now,
            });
            newlyBlockedOutcomeUnknown.push({
              executionId: intent.executionId,
              workspaceId: run.workspaceId,
              packetId: intent.packetId,
              instructionIndex: intent.instructionIndex,
              targetName: intent.targetName,
              toolInvocationId: intent.toolInvocationId,
            });
          }
        } else {
          yield* input.intents.updateStatus({
            executionId: intent.executionId,
            packetId: intent.packetId,
            instructionIndex: intent.instructionIndex,
            attempt: intent.attempt,
            status: "DONE_INTERRUPTED_LOCAL_FS",
            failureJson: JSON.stringify({
              reason: "TOOL_EXEC_ERROR",
              detail: `Idempotent instruction "${intent.targetName}" interrupted during crash; safe to retry or replan.`,
            }),
            updatedAt: input.now,
          });
          interruptedIdempotentClosed += 1;
        }
      }
    }

    return {
      preservedApprovals,
      resumableIntents,
      newlyBlockedOutcomeUnknown,
      interruptedIdempotentClosed,
    };
  });

export type OutcomeUnknownHumanDisposition =
  | "MarkCompleted"
  | "Abandon"
  | "ReExecute";

export interface OutcomeUnknownResolutionResult {
  readonly disposition: OutcomeUnknownHumanDisposition;
  readonly nextAttempt?: number;
  readonly nextCallRef?: string;
  readonly pairedToolResults: ReadonlyArray<PortableInputItem>;
}

/**
 * Global Tool-Pairing Closure Invariant:
 * Synthesizes paired `ToolResult` entries for EVERY `callRef` listed in
 * `packet.toolCallRefsJson` and transitions the packet atomically to
 * `REPORT_COMMITTED`, preventing orphan tool-use HTTP 400 errors on resume.
 */
export const closeOpenPacketWithPairedResults = (input: {
  readonly packet: CpuPacketRecord;
  readonly summaryPayload: Record<string, unknown>;
  readonly committedAt: string;
  readonly packets: CpuPacketStoreService;
}): Effect.Effect<
  ReadonlyArray<PortableInputItem>,
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    let callRefs: string[] = [];
    try {
      const parsed: unknown = JSON.parse(input.packet.toolCallRefsJson);
      if (Array.isArray(parsed)) {
        callRefs = parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      callRefs = [];
    }
    const reportJson = JSON.stringify(input.summaryPayload);
    yield* input.packets.updateStatus({
      executionId: input.packet.executionId,
      packetId: input.packet.packetId,
      status: "REPORT_COMMITTED",
      reportJson,
      committedAt: input.committedAt,
    });
    return callRefs.map(
      (callRef): PortableInputItem => ({
        _tag: "ToolResult",
        callRef,
        toolName: "semantic_cpu_packet",
        status: "Failed",
        outputText: reportJson,
        observationRef: `cpu_packet:${input.packet.packetId}:${callRef}`,
        artifactRefs: [],
        truncated: false,
      }),
    );
  });

/**
 * Phase 2 Human Disposition (`ResolveOutcomeUnknownAction`):
 * - `MarkCompleted`: writes `DONE_RESOLVED_COMPLETED`, inserts deterministic
 *   `{ outputUnavailable: true }` register slot if `dst` was declared, skips
 *   subsequent barrier stages, and closes `REPORT_COMMITTED` + paired results.
 * - `Abandon`: writes `DONE_INDETERMINATE_ABANDONED`, skips subsequent stages,
 *   and closes `REPORT_COMMITTED` + paired results.
 * - `ReExecute`: closes `attempt` (`DONE_SUPERSEDED_REEXECUTE`) and creates
 *   `attempt + 1` (`INTENT_PENDING`, fresh `:a${attempt+1}` callRef).
 */
export const resolveSemanticCpuOutcomeUnknown = (input: {
  readonly run: CpuRunRecord;
  readonly packet: CpuPacketRecord;
  readonly intent: CpuInstructionIntentRecord;
  readonly disposition: OutcomeUnknownHumanDisposition;
  readonly resolvedByPrincipal: string;
  readonly declaredDst?: string;
  readonly now: string;
  readonly runs: CpuRunStoreService;
  readonly packets: CpuPacketStoreService;
  readonly intents: CpuIntentStoreService;
  readonly registers: CpuRegisterStoreService;
}): Effect.Effect<
  OutcomeUnknownResolutionResult,
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const allPacketIntents = yield* input.intents.listByPacket(
      input.packet.executionId,
      input.packet.packetId,
    );

    if (input.disposition === "ReExecute") {
      const nextAttempt = input.intent.attempt + 1;
      yield* input.intents.updateStatus({
        executionId: input.intent.executionId,
        packetId: input.intent.packetId,
        instructionIndex: input.intent.instructionIndex,
        attempt: input.intent.attempt,
        status: "DONE_SUPERSEDED_REEXECUTE",
        resolvedByPrincipal: input.resolvedByPrincipal,
        resolvedAt: input.now,
        updatedAt: input.now,
      });
      yield* input.intents.insert({
        executionId: input.intent.executionId,
        packetId: input.intent.packetId,
        instructionIndex: input.intent.instructionIndex,
        attempt: nextAttempt,
        opcode: input.intent.opcode,
        targetName: input.intent.targetName,
        effectClass: input.intent.effectClass,
        nonIdempotent: input.intent.nonIdempotent,
        argsCanonicalSha256: input.intent.argsCanonicalSha256,
        argsSummaryJson: input.intent.argsSummaryJson,
        status: "INTENT_PENDING",
        toolInvocationId: null,
        approvalId: null,
        commandId: null,
        resultRegRef: null,
        failureJson: null,
        resolvedByPrincipal: input.resolvedByPrincipal,
        resolvedAt: input.now,
        createdAt: input.now,
        updatedAt: input.now,
      });
      yield* input.packets.updateStatus({
        executionId: input.packet.executionId,
        packetId: input.packet.packetId,
        status: "EXECUTING",
      });
      yield* input.runs.upsert({
        ...input.run,
        status: "RUNNING",
        suspendedPacketId: null,
        suspendedInstrIndex: null,
        waitTargetKind: null,
        updatedAt: input.now,
      });
      return {
        disposition: "ReExecute",
        nextAttempt,
        nextCallRef: `${input.packet.providerTurnId}:i${input.intent.instructionIndex}:a${nextAttempt}`,
        pairedToolResults: [],
      };
    }

    const terminalStatus =
      input.disposition === "MarkCompleted"
        ? ("DONE_RESOLVED_COMPLETED" as const)
        : ("DONE_INDETERMINATE_ABANDONED" as const);

    let resultRegRef: CanonicalRegRef | null = null;
    if (
      input.disposition === "MarkCompleted" &&
      input.declaredDst !== undefined
    ) {
      resultRegRef = `${input.packet.packetId}.${input.declaredDst}`;
      yield* input.registers.insert({
        sessionId: input.run.sessionId,
        regRef: resultRegRef,
        frontierEpoch: input.run.frontierEpoch,
        executionId: input.run.executionId,
        packetId: input.packet.packetId,
        sourceOp: input.intent.targetName,
        flag: "OK",
        kind: "json",
        sizeBytes: 30,
        trust: makeAuditProvenance("HUMAN_COMMAND", {
          originTag: "resolve_outcome_unknown:mark_completed",
        }),
        valueMode: "INLINE",
        inlineJson: JSON.stringify({
          outputUnavailable: true,
          resolvedBy: input.resolvedByPrincipal,
        }),
        blobId: null,
        previewText: null,
        archivedAt: null,
        createdAt: input.now,
      });
    }

    yield* input.intents.updateStatus({
      executionId: input.intent.executionId,
      packetId: input.intent.packetId,
      instructionIndex: input.intent.instructionIndex,
      attempt: input.intent.attempt,
      status: terminalStatus,
      ...(resultRegRef !== null ? { resultRegRef } : {}),
      resolvedByPrincipal: input.resolvedByPrincipal,
      resolvedAt: input.now,
      updatedAt: input.now,
    });

    // Skip any pending subsequent intents in the same packet
    for (const peer of allPacketIntents) {
      if (
        peer.instructionIndex > input.intent.instructionIndex &&
        peer.status === "INTENT_PENDING"
      ) {
        yield* input.intents.updateStatus({
          executionId: peer.executionId,
          packetId: peer.packetId,
          instructionIndex: peer.instructionIndex,
          attempt: peer.attempt,
          status: "DONE_SKIPPED",
          updatedAt: input.now,
        });
      }
    }

    const pairedToolResults = yield* closeOpenPacketWithPairedResults({
      packet: input.packet,
      summaryPayload: {
        packetId: input.packet.packetId,
        disposition: input.disposition,
        targetName: input.intent.targetName,
        ...(resultRegRef !== null ? { resultRegRef } : {}),
        resolvedBy: input.resolvedByPrincipal,
      },
      committedAt: input.now,
      packets: input.packets,
    });

    yield* input.runs.upsert({
      ...input.run,
      status: "RUNNING",
      suspendedPacketId: null,
      suspendedInstrIndex: null,
      waitTargetKind: null,
      updatedAt: input.now,
    });

    return {
      disposition: input.disposition,
      pairedToolResults,
    };
  });
