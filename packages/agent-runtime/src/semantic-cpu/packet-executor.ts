import {
  type CanonicalRegRef,
  decodePacketStages,
  type ExecutionReport,
  type InstructionFailure,
  type InstructionPacket,
  type StatusFlag,
  validatePacket,
} from "@arbor/domain";
import type { TransactionOperationalFailure } from "@arbor/ports";
import { Effect } from "effect";
import { makeBuiltinAssertionChecker } from "./assert-runner.js";
import {
  canonicalArgsHash,
  type PacketKernelDependencies,
  type PacketKernelError,
  type PacketKernelOutcome,
  rawArgsOf,
  targetNameOf,
} from "./packet-executor-types.js";
import {
  executePacketInstructionNode,
  type PacketNodeAccumulator,
} from "./packet-node-runner.js";
import type { WarmExecutorSessionState } from "./warm-executor-types.js";

export * from "./packet-executor-types.js";

/**
 * Deterministic Ring-0 OS Kernel Packet Executor:
 * 1. Validates packet statically (`validatePacket`).
 * 2. Decodes into `PARALLEL_DAG` (read-only concurrent) and Full Fence `BARRIER` stages.
 * 3. Persists `cpu_packets(EXECUTING)` + `cpu_instruction_intents(INTENT_PENDING)` in one ACID tx.
 * 4. Executes stages honoring WAL-before-dispatch, 4 KiB `.blobs` offloading, D26 binding,
 *    and Clean Commit / Dirty-Step Pipeline Flush inside WarmMain Executor.
 * 5. Atomically commits `cpu_packets(REPORT_COMMITTED)` (unless suspended on approval).
 */
export const executeSemanticCpuPacket = <EProvider>(input: {
  readonly packet: InstructionPacket;
  readonly toolCallRefs: ReadonlyArray<string>;
  readonly warmState: WarmExecutorSessionState;
  readonly deps: PacketKernelDependencies<EProvider>;
}): Effect.Effect<
  PacketKernelOutcome,
  PacketKernelError<EProvider> | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const { packet, deps } = input;
    const assertionChecker =
      deps.assertionChecker ?? makeBuiltinAssertionChecker();
    const activeRecords = yield* deps.tx.transact(
      deps.registers.listActive(deps.sessionId, deps.frontierEpoch),
    );
    const knownRegs = new Set<CanonicalRegRef>(
      activeRecords.map((rec) => rec.regRef),
    );

    const validation = validatePacket(packet, {
      knownRegs,
      permissionMode: deps.permissionMode,
      isWorkEpisode: deps.isWorkEpisode,
      isRootWorkspace: deps.isRootWorkspace,
      ...(deps.toolEffectLookup !== undefined
        ? { toolEffectLookup: deps.toolEffectLookup }
        : {}),
    });

    if (!validation.ok) {
      const failures: InstructionFailure[] = validation.errors.map((err) => ({
        index: err.index ?? 0,
        flag: "ERR",
        reason:
          err.code === "PLAN_MODE_MUTATION_FORBIDDEN"
            ? "POLICY_DENIED"
            : "TRANSFORM_ERROR",
        detail: `${err.code}: ${err.message}`,
      }));
      return {
        report: {
          packetId: packet.packetId,
          packetFlag: "ERR",
          completed: [],
          failures,
          skippedIndices: [],
          stateDeltas: [],
        },
        nextWarmState: input.warmState,
      };
    }

    const decodePlan = decodePacketStages(packet, deps.toolEffectLookup);
    const createdAt = deps.now();

    yield* deps.tx.transact(
      Effect.gen(function* () {
        yield* deps.packets.insert({
          executionId: deps.executionId,
          packetId: packet.packetId,
          packetSeq: packet.packetSeq,
          providerTurnId: deps.providerTurnId,
          toolCallRefsJson: JSON.stringify(input.toolCallRefs),
          packetJson: JSON.stringify(packet),
          decodePlanJson: JSON.stringify(decodePlan),
          status: "EXECUTING",
          reportJson: null,
          createdAt,
          committedAt: null,
        });

        for (const stage of decodePlan.stages) {
          const nodes = stage.kind === "BARRIER" ? [stage.node] : stage.nodes;
          for (const node of nodes) {
            const rawArgs = rawArgsOf(node.instruction);
            yield* deps.intents.insert({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: node.index,
              attempt: 1,
              opcode: node.instruction.op,
              targetName: targetNameOf(node.instruction),
              effectClass: node.effect.effectClass,
              nonIdempotent: node.effect.nonIdempotent,
              argsCanonicalSha256: canonicalArgsHash(rawArgs),
              argsSummaryJson: JSON.stringify(rawArgs).slice(0, 512),
              status: "INTENT_PENDING",
              toolInvocationId: null,
              approvalId: null,
              commandId: null,
              resultRegRef: null,
              failureJson: null,
              resolvedByPrincipal: null,
              resolvedAt: null,
              createdAt,
              updatedAt: createdAt,
            });
          }
        }
      }),
    );

    const acc: PacketNodeAccumulator = {
      warmState: input.warmState,
      completed: [],
      failures: [],
      stateDeltas: [],
      warnings: [],
    };
    const skippedIndices: number[] = [];
    let haltedOnFailure = false;

    for (const stage of decodePlan.stages) {
      if (haltedOnFailure || acc.suspendedApprovalId !== undefined) {
        const toSkip = stage.kind === "BARRIER" ? [stage.node] : stage.nodes;
        for (const node of toSkip) {
          skippedIndices.push(node.index);
          yield* deps.tx.transact(
            deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: node.index,
              attempt: 1,
              status: "DONE_SKIPPED",
              updatedAt: deps.now(),
            }),
          );
        }
        continue;
      }

      if (stage.kind === "BARRIER") {
        const res = yield* executePacketInstructionNode({
          packet,
          index: stage.node.index,
          instruction: stage.node.instruction,
          nonIdempotent: stage.node.effect.nonIdempotent,
          assertionChecker,
          deps,
          acc,
        });
        if (!res.ok) haltedOnFailure = true;
      } else {
        const remaining = new Map(stage.nodes.map((n) => [n.index, n]));
        const done = new Set<number>();
        while (remaining.size > 0) {
          const ready = [...remaining.values()].filter((node) =>
            node.localDeps.every((dep) => done.has(dep)),
          );
          if (ready.length === 0) break;
          const waveResults = yield* Effect.all(
            ready.map((node) =>
              executePacketInstructionNode({
                packet,
                index: node.index,
                instruction: node.instruction,
                nonIdempotent: node.effect.nonIdempotent,
                assertionChecker,
                deps,
                acc,
              }),
            ),
            { concurrency: "unbounded" },
          );
          for (const node of ready) {
            done.add(node.index);
            remaining.delete(node.index);
          }
          if (waveResults.some((r) => !r.ok)) {
            haltedOnFailure = true;
            for (const leftover of remaining.values()) {
              skippedIndices.push(leftover.index);
              yield* deps.tx.transact(
                deps.intents.updateStatus({
                  executionId: deps.executionId,
                  packetId: packet.packetId,
                  instructionIndex: leftover.index,
                  attempt: 1,
                  status: "DONE_SKIPPED",
                  updatedAt: deps.now(),
                }),
              );
            }
            break;
          }
        }
      }
    }

    const packetFlag: StatusFlag =
      acc.failures.length === 0
        ? "OK"
        : acc.failures.some((f) => f.flag === "TRAP")
          ? "TRAP"
          : acc.failures.some((f) => f.flag === "ERR")
            ? "ERR"
            : "FAIL";

    const report: ExecutionReport = {
      packetId: packet.packetId,
      packetFlag,
      completed: acc.completed,
      failures: acc.failures,
      skippedIndices,
      stateDeltas: acc.stateDeltas,
      ...(acc.warnings.length > 0 ? { warnings: acc.warnings } : {}),
    };

    if (acc.suspendedApprovalId === undefined) {
      yield* deps.tx.transact(
        deps.packets.updateStatus({
          executionId: deps.executionId,
          packetId: packet.packetId,
          status: "REPORT_COMMITTED",
          reportJson: JSON.stringify(report),
          committedAt: deps.now(),
        }),
      );
    }

    return {
      report,
      nextWarmState: acc.warmState,
      ...(acc.suspendedApprovalId !== undefined
        ? { suspendedApprovalId: acc.suspendedApprovalId }
        : {}),
    };
  });
