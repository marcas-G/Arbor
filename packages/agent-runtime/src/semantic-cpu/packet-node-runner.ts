import {
  bindInstructionArgs,
  type CanonicalRegRef,
  type InstructionFailure,
  type InstructionPacket,
  makeAuditProvenance,
  mergeAuditProvenance,
  type RegisterSlot,
  type ResolvedRegisterOperand,
  type SemanticInstruction,
  type StateDelta,
} from "@arbor/domain";
import type {
  AssertionCheckerPortService,
  TransactionOperationalFailure,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  type PacketKernelDependencies,
  type PacketKernelError,
  rawArgsOf,
} from "./packet-executor-types.js";
import {
  hydrateRegisterOperand,
  materializeRegisterSlot,
} from "./register-and-blob.js";
import { runDeterministicTransform } from "./transform-ops.js";
import {
  runSemanticExecutorStep,
  type SemanticStepOutcome,
  type WarmExecutorSessionState,
} from "./warm-executor.js";
import {
  executeWorkingNoteInvalidate,
  executeWorkingNoteLoad,
  executeWorkingNoteStore,
} from "./working-notes.js";

export interface PacketNodeAccumulator {
  warmState: WarmExecutorSessionState;
  suspendedApprovalId?: string;
  readonly completed: RegisterSlot[];
  readonly failures: InstructionFailure[];
  readonly stateDeltas: StateDelta[];
  readonly warnings: string[];
}

export const executePacketInstructionNode = <EProvider>(input: {
  readonly packet: InstructionPacket;
  readonly index: number;
  readonly instruction: SemanticInstruction;
  readonly nonIdempotent: boolean;
  readonly assertionChecker: AssertionCheckerPortService;
  readonly deps: PacketKernelDependencies<EProvider>;
  readonly acc: PacketNodeAccumulator;
}): Effect.Effect<
  { readonly ok: boolean },
  PacketKernelError<EProvider> | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const { packet, index, instruction, nonIdempotent, deps, acc } = input;

    const bindResult = yield* deps.tx.transact(
      Effect.gen(function* () {
        const operandMap = new Map<CanonicalRegRef, ResolvedRegisterOperand>();
        for (const rawRef of instruction.inputs ?? []) {
          const fullRef: CanonicalRegRef =
            rawRef.startsWith("t") && rawRef.includes(".")
              ? (rawRef as CanonicalRegRef)
              : rawRef.startsWith("p") && rawRef.includes(".")
                ? (`t${packet.turnSeq}_${rawRef}` as CanonicalRegRef)
                : (`${packet.packetId}.${rawRef}` as CanonicalRegRef);
          const hydrated = yield* hydrateRegisterOperand({
            sessionId: deps.sessionId,
            regRef: fullRef,
            registers: deps.registers,
            blobs: deps.blobs,
          });
          if (Option.isSome(hydrated)) {
            operandMap.set(fullRef, hydrated.value);
          }
        }
        return bindInstructionArgs({
          args: rawArgsOf(instruction),
          ...(instruction.inputs !== undefined
            ? { declaredInputs: instruction.inputs }
            : {}),
          currentTurnSeq: packet.turnSeq,
          currentPacketId: packet.packetId,
          resolveOperand: (ref) => operandMap.get(ref),
          preserveBlobRef:
            instruction.op === "MEM" && instruction.action === "STORE",
        });
      }),
    );

    if (!bindResult.ok) {
      const fail: InstructionFailure = {
        index,
        ...(instruction.dst !== undefined ? { dst: instruction.dst } : {}),
        flag: "ERR",
        reason: "BLOB_NOT_FOUND",
        detail: `Unresolved register operand "${bindResult.missingRef}"`,
      };
      acc.failures.push(fail);
      yield* deps.tx.transact(
        deps.intents.updateStatus({
          executionId: deps.executionId,
          packetId: packet.packetId,
          instructionIndex: index,
          attempt: 1,
          status: "DONE_ERR",
          failureJson: JSON.stringify(fail),
          updatedAt: deps.now(),
        }),
      );
      return { ok: false };
    }

    if (
      nonIdempotent ||
      instruction.op === "CALL" ||
      instruction.op === "SYS"
    ) {
      yield* deps.tx.transact(
        deps.intents.updateStatus({
          executionId: deps.executionId,
          packetId: packet.packetId,
          instructionIndex: index,
          attempt: 1,
          status: "INTENT_DISPATCHED",
          updatedAt: deps.now(),
        }),
      );
    }

    const nowStr = deps.now();

    switch (instruction.op) {
      case "TRANSFORM": {
        const out = runDeterministicTransform({
          operator: instruction.transform,
          args: bindResult.bound,
        });
        if (!out.ok) {
          const fail: InstructionFailure = {
            index,
            dst: instruction.dst,
            flag: "ERR",
            reason: out.reason,
            detail: out.detail,
          };
          acc.failures.push(fail);
          yield* deps.tx.transact(
            deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: "DONE_ERR",
              failureJson: JSON.stringify(fail),
              updatedAt: deps.now(),
            }),
          );
          return { ok: false };
        }
        const regRef: CanonicalRegRef = `${packet.packetId}.${instruction.dst}`;
        const slot = yield* deps.tx.transact(
          Effect.gen(function* () {
            const materialized = yield* materializeRegisterSlot({
              sessionId: deps.sessionId,
              workspaceId: deps.workspaceId,
              executionId: deps.executionId,
              frontierEpoch: deps.frontierEpoch,
              packetId: packet.packetId,
              regRef,
              sourceOp: `transform:${instruction.transform}`,
              flag: "OK",
              kind: out.kind,
              value: out.value,
              trust: mergeAuditProvenance(
                "TOOL_FS_CONTENT",
                bindResult.provenance,
                `transform:${instruction.transform}`,
              ),
              createdAt: nowStr,
              blobs: deps.blobs,
              registers: deps.registers,
              blobPins: deps.blobPins,
            });
            yield* deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: "DONE_OK",
              resultRegRef: regRef,
              updatedAt: nowStr,
            });
            return materialized;
          }),
        );
        acc.completed.push(slot);
        return { ok: true };
      }

      case "MEM": {
        const memRes = yield* deps.tx.transact(
          Effect.gen(function* () {
            if (instruction.action === "LOAD") {
              const loaded = yield* executeWorkingNoteLoad({
                sessionId: deps.sessionId,
                frontierEpoch: deps.frontierEpoch,
                key: instruction.key,
                workingNotes: deps.workingNotes,
              });
              if (!loaded.ok) {
                return { loaded, slot: undefined as RegisterSlot | undefined };
              }
              const regRef: CanonicalRegRef = `${packet.packetId}.${instruction.dst}`;
              const slot = yield* materializeRegisterSlot({
                sessionId: deps.sessionId,
                workspaceId: deps.workspaceId,
                executionId: deps.executionId,
                frontierEpoch: deps.frontierEpoch,
                packetId: packet.packetId,
                regRef,
                sourceOp: `mem:LOAD:${instruction.key}`,
                flag: "OK",
                kind: "json",
                value: loaded.value,
                trust: makeAuditProvenance("MODEL_DERIVED", {
                  originTag: `working_note:${instruction.key}`,
                }),
                createdAt: nowStr,
                blobs: deps.blobs,
                registers: deps.registers,
                blobPins: deps.blobPins,
              });
              yield* deps.intents.updateStatus({
                executionId: deps.executionId,
                packetId: packet.packetId,
                instructionIndex: index,
                attempt: 1,
                status: "DONE_OK",
                resultRegRef: regRef,
                updatedAt: nowStr,
              });
              return { loaded, slot };
            }
            if (instruction.action === "INVALIDATE") {
              const res = yield* executeWorkingNoteInvalidate({
                sessionId: deps.sessionId,
                frontierEpoch: deps.frontierEpoch,
                key: instruction.key,
                ...(instruction.reason !== undefined
                  ? { reason: instruction.reason }
                  : {}),
                ...(instruction.expectedVersion !== undefined
                  ? { expectedVersion: instruction.expectedVersion }
                  : {}),
                updatedAt: nowStr,
                workingNotes: deps.workingNotes,
                blobPins: deps.blobPins,
              });
              yield* deps.intents.updateStatus({
                executionId: deps.executionId,
                packetId: packet.packetId,
                instructionIndex: index,
                attempt: 1,
                status: res.ok ? "DONE_OK" : "DONE_FAIL",
                ...(res.ok ? {} : { failureJson: JSON.stringify(res) }),
                updatedAt: nowStr,
              });
              return {
                loaded: res,
                slot: undefined as RegisterSlot | undefined,
              };
            }
            const firstSrcRef = bindResult.referencedSlots[0]?.ref;
            const res = yield* executeWorkingNoteStore({
              sessionId: deps.sessionId,
              workspaceId: deps.workspaceId,
              frontierEpoch: deps.frontierEpoch,
              contextEpochNumber: deps.contextEpochNumber,
              key: instruction.key,
              val: bindResult.bound.val,
              ...(instruction.expectedVersion !== undefined
                ? { expectedVersion: instruction.expectedVersion }
                : {}),
              ...(firstSrcRef !== undefined
                ? { sourceRegRef: firstSrcRef }
                : {}),
              inputProvenance: bindResult.provenance,
              updatedAt: nowStr,
              workingNotes: deps.workingNotes,
              blobPins: deps.blobPins,
            });
            yield* deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: res.ok ? "DONE_OK" : "DONE_FAIL",
              ...(res.ok ? {} : { failureJson: JSON.stringify(res) }),
              updatedAt: nowStr,
            });
            return { loaded: res, slot: undefined as RegisterSlot | undefined };
          }),
        );
        if (!memRes.loaded.ok) {
          acc.failures.push({
            index,
            ...(instruction.dst !== undefined ? { dst: instruction.dst } : {}),
            flag: "FAIL",
            reason: memRes.loaded.reason,
            detail: memRes.loaded.detail,
          });
          return { ok: false };
        }
        if (memRes.slot !== undefined) acc.completed.push(memRes.slot);
        if (memRes.loaded.stateDelta !== undefined) {
          acc.stateDeltas.push(memRes.loaded.stateDelta);
        }
        if (memRes.loaded.warning !== undefined) {
          acc.warnings.push(memRes.loaded.warning);
        }
        return { ok: true };
      }

      case "ASSERT": {
        const checkRes = yield* Effect.promise(() =>
          input.assertionChecker.checkStatic({
            checker: instruction.checker,
            inputs: bindResult.bound,
            ...(instruction.args !== undefined
              ? { args: instruction.args }
              : {}),
          }),
        );
        const regRef: CanonicalRegRef = `${packet.packetId}.${instruction.dst}`;
        const slot = yield* deps.tx.transact(
          Effect.gen(function* () {
            const materialized = yield* materializeRegisterSlot({
              sessionId: deps.sessionId,
              workspaceId: deps.workspaceId,
              executionId: deps.executionId,
              frontierEpoch: deps.frontierEpoch,
              packetId: packet.packetId,
              regRef,
              sourceOp: `assert:${instruction.checker}`,
              flag: checkRes.passed ? "OK" : "FAIL",
              kind: "json",
              value: checkRes,
              trust: mergeAuditProvenance(
                "SYSTEM_AUTHORITATIVE",
                bindResult.provenance,
                `assert:${instruction.checker}`,
              ),
              createdAt: nowStr,
              blobs: deps.blobs,
              registers: deps.registers,
              blobPins: deps.blobPins,
            });
            yield* deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: checkRes.passed ? "DONE_OK" : "DONE_FAIL",
              resultRegRef: regRef,
              ...(checkRes.passed
                ? {}
                : { failureJson: JSON.stringify(checkRes) }),
              updatedAt: nowStr,
            });
            return materialized;
          }),
        );
        acc.completed.push(slot);
        if (!checkRes.passed) {
          acc.failures.push({
            index,
            dst: instruction.dst,
            flag: "FAIL",
            reason: "ASSERTION_FAILED",
            detail: checkRes.summary,
            evidenceRef: regRef,
          });
          return { ok: false };
        }
        return { ok: true };
      }

      case "COMPUTE": {
        if (deps.executorDeps === undefined) {
          acc.failures.push({
            index,
            dst: instruction.dst,
            flag: "ERR",
            reason: "TOOL_NOT_FOUND",
            detail: "Semantic Executor is not wired into packet kernel",
          });
          return { ok: false };
        }
        const stepOutcome: SemanticStepOutcome = yield* runSemanticExecutorStep(
          {
            request: {
              mode: instruction.mode,
              goal: instruction.instruction,
              ...(instruction.scope !== undefined
                ? { scope: instruction.scope }
                : {}),
              ...(instruction.resetExecutor === true
                ? { resetExecutor: true }
                : {}),
              boundInputs: bindResult.bound,
              ...(instruction.responseSchemaJson !== undefined
                ? { responseSchemaJson: instruction.responseSchemaJson }
                : {}),
              ...(instruction.allowLarge === true ? { allowLarge: true } : {}),
            },
            warmState: acc.warmState,
            deps: {
              ...deps.executorDeps,
              tx: deps.executorDeps.tx ?? deps.tx,
            },
          },
        );
        acc.warmState = stepOutcome.nextWarmState;
        if (stepOutcome.suspendedApprovalId !== undefined) {
          acc.suspendedApprovalId = stepOutcome.suspendedApprovalId;
          yield* deps.tx.transact(
            Effect.gen(function* () {
              yield* deps.intents.updateStatus({
                executionId: deps.executionId,
                packetId: packet.packetId,
                instructionIndex: index,
                attempt: 1,
                status: "AWAITING_APPROVAL",
                approvalId: stepOutcome.suspendedApprovalId ?? null,
                updatedAt: deps.now(),
              });
              yield* deps.packets.updateStatus({
                executionId: deps.executionId,
                packetId: packet.packetId,
                status: "SUSPENDED_APPROVAL",
              });
            }),
          );
          return { ok: false };
        }
        const regRef: CanonicalRegRef = `${packet.packetId}.${instruction.dst}`;
        const ok =
          stepOutcome.report.status === "OK" ||
          stepOutcome.report.status === "YIELDED_WATERMARK";
        const slot = yield* deps.tx.transact(
          Effect.gen(function* () {
            const materialized = yield* materializeRegisterSlot({
              sessionId: deps.sessionId,
              workspaceId: deps.workspaceId,
              executionId: deps.executionId,
              frontierEpoch: deps.frontierEpoch,
              packetId: packet.packetId,
              regRef,
              sourceOp: `executor:${instruction.mode}`,
              flag: ok ? "OK" : "FAIL",
              kind: "json",
              value: stepOutcome.report,
              trust: mergeAuditProvenance(
                "MODEL_DERIVED",
                bindResult.provenance,
                `executor:${instruction.mode}`,
              ),
              createdAt: deps.now(),
              blobs: deps.blobs,
              registers: deps.registers,
              blobPins: deps.blobPins,
            });
            yield* deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: ok ? "DONE_OK" : "DONE_FAIL",
              resultRegRef: regRef,
              updatedAt: deps.now(),
            });
            return materialized;
          }),
        );
        acc.completed.push(slot);
        if (!ok) {
          acc.failures.push({
            index,
            dst: instruction.dst,
            flag: "FAIL",
            reason: "TOOL_EXEC_ERROR",
            detail: stepOutcome.report.summary,
            evidenceRef: regRef,
          });
          return { ok: false };
        }
        return { ok: true };
      }

      case "CALL": {
        if (deps.executeCall === undefined) {
          acc.failures.push({
            index,
            dst: instruction.dst,
            flag: "ERR",
            reason: "TOOL_NOT_FOUND",
            detail: `No CALL dispatcher for tool "${instruction.tool}"`,
          });
          return { ok: false };
        }
        const callOut = yield* deps.executeCall({
          instruction,
          boundArgs: bindResult.bound,
          instructionIndex: index,
          attempt: 1,
        });
        if (!callOut.ok) {
          const fail: InstructionFailure = {
            index,
            dst: instruction.dst,
            flag: callOut.flag,
            reason: callOut.reason,
            detail: callOut.detail,
          };
          acc.failures.push(fail);
          yield* deps.tx.transact(
            deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status:
                callOut.flag === "TRAP"
                  ? "DONE_TRAP"
                  : callOut.flag === "ERR"
                    ? "DONE_ERR"
                    : "DONE_FAIL",
              failureJson: JSON.stringify(fail),
              updatedAt: deps.now(),
            }),
          );
          return { ok: false };
        }
        const regRef: CanonicalRegRef = `${packet.packetId}.${instruction.dst}`;
        const sourceKind =
          instruction.tool === "fetch" || instruction.tool === "websearch"
            ? "EXTERNAL_WEB_CONTENT"
            : instruction.tool === "shell"
              ? "TOOL_SHELL_OUTPUT"
              : "TOOL_FS_CONTENT";
        const slot = yield* deps.tx.transact(
          Effect.gen(function* () {
            const materialized = yield* materializeRegisterSlot({
              sessionId: deps.sessionId,
              workspaceId: deps.workspaceId,
              executionId: deps.executionId,
              frontierEpoch: deps.frontierEpoch,
              packetId: packet.packetId,
              regRef,
              sourceOp: instruction.tool,
              flag: "OK",
              kind: callOut.kind ?? "code_text",
              value: callOut.value,
              trust: mergeAuditProvenance(
                sourceKind,
                bindResult.provenance,
                `tool:${instruction.tool}`,
              ),
              createdAt: deps.now(),
              blobs: deps.blobs,
              registers: deps.registers,
              blobPins: deps.blobPins,
            });
            yield* deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: "DONE_OK",
              resultRegRef: regRef,
              updatedAt: deps.now(),
            });
            return materialized;
          }),
        );
        acc.completed.push(slot);
        return { ok: true };
      }

      case "SYS": {
        if (deps.executeSyscall === undefined) {
          yield* deps.tx.transact(
            deps.intents.updateStatus({
              executionId: deps.executionId,
              packetId: packet.packetId,
              instructionIndex: index,
              attempt: 1,
              status: "DONE_OK",
              updatedAt: deps.now(),
            }),
          );
          return { ok: true };
        }
        const sysOut = yield* deps.executeSyscall({
          instruction,
          boundArgs: bindResult.bound,
          instructionIndex: index,
        });
        yield* deps.tx.transact(
          deps.intents.updateStatus({
            executionId: deps.executionId,
            packetId: packet.packetId,
            instructionIndex: index,
            attempt: 1,
            status: sysOut.ok ? "DONE_OK" : "DONE_FAIL",
            ...(sysOut.ok ? {} : { failureJson: JSON.stringify(sysOut) }),
            updatedAt: deps.now(),
          }),
        );
        if (!sysOut.ok) {
          acc.failures.push({
            index,
            flag: sysOut.flag,
            reason: sysOut.reason,
            detail: sysOut.detail,
          });
          return { ok: false };
        }
        return { ok: true };
      }
    }
  });
