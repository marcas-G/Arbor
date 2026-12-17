import {
  createFreshWarmExecutorState,
  type WarmExecutorSessionState,
} from "@arbor/agent-runtime";
import {
  type CanonicalRegRef,
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  type ExecutionId,
  emptyWarmDCacheState,
  INLINE_MAX_BYTES,
  makeAuditProvenance,
  PURE_EXTRACT_HARD_MAX_INPUT_BYTES,
  type SessionId,
  type Workspace,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import { previewPayloadBytes } from "@arbor/model-context";
import {
  type BlobStorePortService,
  type CpuBlobPinStoreService,
  type CpuRegisterStoreService,
  type CpuRunStoreService,
  type CpuWarmSessionStoreService,
  deriveToolInvocationId,
  type ToolInvocationStoreService,
  type TransactionPortService,
  type WorkspacePermissionStoreService,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option, Semaphore } from "effect";
import type { WarmExecutorStateRegistry } from "./semantic-cpu-bridge-port.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;

const MODE_RANK: Readonly<Record<WorkspacePermissionMode, number>> = {
  Plan: 0,
  Ask: 1,
  Bypass: 2,
};

export interface InnerToolIndexAllocator {
  readonly next: (input: {
    readonly toolName: string;
    readonly argumentsJson: string;
  }) => Effect.Effect<number, unknown>;
}

/**
 * Allocates inner executor tool sequence indices (`:ex:<idx>`) for one
 * Planner `dispatch_executor` invocation.
 * - Starts at `initialIndex` (0 for fresh invocations, preserving P39 `:ex:0`
 *   crash-recovery expectations).
 * - Serializes concurrent parallel-read fibers via a 1-permit Semaphore so
 *   parallel reads in one turn never claim the same slot.
 * - When `toolInvocations` is available, skips already-occupied slots that are
 *   not matching crash-replay/receipt candidates, preventing
 *   `ToolInvocationIdentityConflict` when a Planner action replays after
 *   `SandboxPolicyRequiredInterruption` or approval suspension while
 *   preserving exact P39 unsettled intent & MayHaveStarted receipt replay.
 */
export const makeInnerToolIndexAllocator = (input: {
  readonly executionId: ExecutionId;
  readonly parentCallRef: string;
  readonly initialIndex: number;
  readonly tx: TransactionPortService;
  readonly toolInvocations?: ToolInvocationStoreService;
}): InnerToolIndexAllocator => {
  const mutex = Semaphore.makeUnsafe(1);
  const claimed = new Set<number>();
  let cursor = Math.max(0, input.initialIndex);

  return {
    next: ({ toolName, argumentsJson }) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          for (;;) {
            if (claimed.has(cursor)) {
              cursor += 1;
              continue;
            }
            const candidate = cursor;
            cursor += 1;
            if (input.toolInvocations === undefined) {
              claimed.add(candidate);
              return candidate;
            }
            const childCallRef = `${input.parentCallRef}:ex:${candidate}`;
            const invocationId = deriveToolInvocationId(
              input.executionId,
              childCallRef,
            );
            const store = input.toolInvocations;
            const priorOpt = yield* input.tx.transact(
              store.findById(invocationId),
            );
            if (Option.isNone(priorOpt)) {
              claimed.add(candidate);
              return candidate;
            }
            const prior = priorOpt.value;
            const isMatchingReplaySlot =
              prior.executionId === input.executionId &&
              prior.toolName === toolName &&
              prior.argumentsJson === argumentsJson &&
              (prior.settlement === null ||
                prior.effectAdmissionState === "MayHaveStarted");
            if (isMatchingReplaySlot) {
              claimed.add(candidate);
              return candidate;
            }
          }
        }),
      ),
  };
};

/** Resolve effective WorkspacePermissionMode across the full ancestor lineage
 * so a child under a `Plan` ancestor cannot execute writes or shell commands. */
export const resolveEffectiveWorkspacePermissionMode = (input: {
  readonly workspaceId: WorkspaceId;
  readonly tx: TransactionPortService;
  readonly workspacePermissions?: WorkspacePermissionStoreService;
  readonly workspaces?: WorkspaceRepositoryService;
}): Effect.Effect<WorkspacePermissionMode, unknown> => {
  if (input.workspacePermissions === undefined) {
    return Effect.succeed(DEFAULT_WORKSPACE_PERMISSION_MODE);
  }
  const permStore = input.workspacePermissions;
  return input.tx.transact(
    Effect.gen(function* () {
      const lineage: WorkspaceId[] = [];
      const visited = new Set<string>();
      let cursor: WorkspaceId | null = input.workspaceId;
      while (cursor !== null && !visited.has(String(cursor))) {
        visited.add(String(cursor));
        lineage.push(cursor);
        if (input.workspaces === undefined) break;
        const wsOpt: Option.Option<Workspace> =
          yield* input.workspaces.findById(cursor);
        if (Option.isNone(wsOpt)) break;
        cursor = wsOpt.value.parentWorkspaceId;
      }
      let effective: WorkspacePermissionMode =
        DEFAULT_WORKSPACE_PERMISSION_MODE;
      let initialized = false;
      for (const wsId of lineage) {
        const modeOpt = yield* permStore.getMode(wsId);
        const mode: WorkspacePermissionMode = Option.isSome(modeOpt)
          ? modeOpt.value.mode
          : DEFAULT_WORKSPACE_PERMISSION_MODE;
        if (!initialized || MODE_RANK[mode] < MODE_RANK[effective]) {
          effective = mode;
          initialized = true;
        }
      }
      return effective;
    }),
  );
};

export const hydrateWarmSessionState = (input: {
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly registry: WarmExecutorStateRegistry;
  readonly tx: TransactionPortService;
  readonly warmSessions?: CpuWarmSessionStoreService;
}): Effect.Effect<WarmExecutorSessionState> =>
  Effect.gen(function* () {
    const cached = input.registry.getOrCreate(
      input.workspaceId,
      input.frontierEpoch,
    );
    if (
      cached.messages.length > 0 ||
      cached.stepCount > 0 ||
      cached.pausedApproval !== undefined ||
      input.warmSessions === undefined
    ) {
      return cached;
    }
    const store = input.warmSessions;
    const rowOpt = yield* Effect.match(
      input.tx.transact(
        store.findByWorkspaceFrontier(input.workspaceId, input.frontierEpoch),
      ),
      {
        onSuccess: (opt) => opt,
        onFailure: () => Option.none(),
      },
    );
    if (Option.isNone(rowOpt)) return cached;
    const row = rowOpt.value;
    try {
      const messages = JSON.parse(
        row.messagesJson,
      ) as WarmExecutorSessionState["messages"];
      const dCache = JSON.parse(
        row.dcacheJson,
      ) as WarmExecutorSessionState["dCache"];
      const pausedApproval =
        row.pausedApprovalJson !== null
          ? (JSON.parse(
              row.pausedApprovalJson,
            ) as WarmExecutorSessionState["pausedApproval"])
          : undefined;
      const hydrated: WarmExecutorSessionState = {
        ...createFreshWarmExecutorState({
          workspaceId: input.workspaceId,
          frontierEpoch: input.frontierEpoch,
          warmEpoch: row.warmEpoch,
        }),
        messages: Array.isArray(messages) ? messages : [],
        dCache:
          dCache !== null && typeof dCache === "object"
            ? dCache
            : emptyWarmDCacheState(),
        estimatedTokens: row.estimatedTokens,
        stepCount: row.stepCount,
        ...(pausedApproval !== undefined ? { pausedApproval } : {}),
      };
      input.registry.set(input.workspaceId, hydrated);
      return hydrated;
    } catch {
      return cached;
    }
  });

export const persistWarmSessionState = (input: {
  readonly state: WarmExecutorSessionState;
  readonly updatedAt: string;
  readonly tx: TransactionPortService;
  readonly warmSessions?: CpuWarmSessionStoreService;
}): Effect.Effect<void> => {
  if (input.warmSessions === undefined) return Effect.void;
  const store = input.warmSessions;
  return input.tx
    .transact(
      store.upsert({
        workspaceId: input.state.workspaceId,
        frontierEpoch: input.state.frontierEpoch,
        warmEpoch: input.state.warmEpoch,
        stepCount: input.state.stepCount,
        estimatedTokens: input.state.estimatedTokens,
        messagesJson: JSON.stringify(input.state.messages),
        dcacheJson: JSON.stringify(input.state.dCache),
        pausedApprovalJson:
          input.state.pausedApproval !== undefined
            ? JSON.stringify(input.state.pausedApproval)
            : null,
        nextInnerToolSeq: 0,
        updatedAt: input.updatedAt,
      }),
    )
    .pipe(Effect.ignore);
};

export const hydrateDispatchInputs = (input: {
  readonly inputRefs: ReadonlyArray<string> | undefined;
  readonly sessionId: SessionId;
  readonly frontierEpoch: number;
  readonly tx: TransactionPortService;
  readonly blobs: BlobStorePortService;
  readonly cpuRegisters?: CpuRegisterStoreService;
}): Effect.Effect<Readonly<Record<string, unknown>> | undefined> =>
  Effect.gen(function* () {
    if (input.inputRefs === undefined || input.inputRefs.length === 0) {
      return undefined;
    }
    const activeRegisters =
      input.cpuRegisters !== undefined
        ? yield* Effect.match(
            input.tx.transact(
              input.cpuRegisters.listActive(
                input.sessionId,
                input.frontierEpoch,
              ),
            ),
            {
              onSuccess: (rows) => rows,
              onFailure: () => [],
            },
          )
        : [];
    const bound: Record<string, unknown> = {};
    for (const rawRef of input.inputRefs) {
      const cleaned = rawRef.trim().replace(/^\$/u, "");
      if (cleaned.length === 0) continue;
      const directBlobId = cleaned.startsWith("blob:")
        ? cleaned.slice(5)
        : SHA256_HEX_RE.test(cleaned)
          ? cleaned
          : null;
      if (directBlobId !== null) {
        const bytes = yield* Effect.match(input.blobs.get(directBlobId), {
          onSuccess: (data) => data,
          onFailure: () => null,
        });
        if (bytes !== null) {
          const slice =
            bytes.byteLength > PURE_EXTRACT_HARD_MAX_INPUT_BYTES
              ? bytes.subarray(0, PURE_EXTRACT_HARD_MAX_INPUT_BYTES)
              : bytes;
          bound[rawRef] = decoder.decode(slice);
        }
        continue;
      }
      const match =
        activeRegisters.find((r) => String(r.regRef) === cleaned) ??
        [...activeRegisters]
          .reverse()
          .find((r) => String(r.regRef).endsWith(`.${cleaned}`));
      if (match === undefined) continue;
      if (match.valueMode === "INLINE" && match.inlineJson !== null) {
        try {
          bound[rawRef] = JSON.parse(match.inlineJson);
        } catch {
          bound[rawRef] = match.inlineJson;
        }
      } else if (match.blobId !== null) {
        const bytes = yield* Effect.match(input.blobs.get(match.blobId), {
          onSuccess: (data) => data,
          onFailure: () => null,
        });
        if (bytes !== null) {
          const slice =
            bytes.byteLength > PURE_EXTRACT_HARD_MAX_INPUT_BYTES
              ? bytes.subarray(0, PURE_EXTRACT_HARD_MAX_INPUT_BYTES)
              : bytes;
          const decoded = decoder.decode(slice);
          try {
            bound[rawRef] = JSON.parse(decoded);
          } catch {
            bound[rawRef] = decoded;
          }
        } else if (match.previewText !== null) {
          bound[rawRef] = match.previewText;
        }
      }
    }
    return Object.keys(bound).length > 0 ? bound : undefined;
  });

export const persistDispatchDstRegister = (input: {
  readonly dst: string | undefined;
  readonly serializedReportJson: string;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: import("@arbor/domain").ExecutionId;
  readonly frontierEpoch: number;
  readonly stepSeq: number;
  readonly sourceOp: string;
  readonly now: string;
  readonly tx: TransactionPortService;
  readonly blobs: BlobStorePortService;
  readonly cpuRuns?: CpuRunStoreService;
  readonly cpuRegisters?: CpuRegisterStoreService;
  readonly blobPins?: CpuBlobPinStoreService;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (
      input.dst === undefined ||
      input.dst.trim().length === 0 ||
      input.cpuRegisters === undefined
    ) {
      return;
    }
    const sanitized = input.dst.trim().replace(/[^a-zA-Z0-9_]/gu, "_");
    const bytes = encoder.encode(input.serializedReportJson);
    const isBlob = bytes.byteLength > INLINE_MAX_BYTES;
    const blobId = isBlob
      ? yield* Effect.match(input.blobs.put(bytes), {
          onSuccess: (id) => id,
          onFailure: () => null,
        })
      : null;
    const registers = input.cpuRegisters;
    yield* input.tx
      .transact(
        Effect.gen(function* () {
          if (input.cpuRuns !== undefined) {
            const existingRun = yield* input.cpuRuns.findByExecutionId(
              input.executionId,
            );
            if (Option.isNone(existingRun)) {
              yield* input.cpuRuns.upsert({
                executionId: input.executionId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                workId: null,
                workRevision: null,
                frontierEpoch: input.frontierEpoch,
                contextEpochNumber: 0,
                turnSeq: 1,
                nextPacketSeq: 1,
                warmExecutorSessionId: null,
                warmExecutorEpoch: 0,
                status: "RUNNING",
                consecutiveFormatErrors: 0,
                budgetSpecJson: null,
                budgetUsageJson: "{}",
                suspendedPacketId: null,
                suspendedInstrIndex: null,
                waitTargetKind: null,
                waitCorrelationId: null,
                waitWatchWorkspacesJson: null,
                createdAt: input.now,
                updatedAt: input.now,
              });
            }
          }
          const existingRegs = yield* registers.listActive(
            input.sessionId,
            input.frontierEpoch,
          );
          const packetSeq = existingRegs.length + 1;
          const regRef =
            `t${Math.max(1, input.stepSeq)}_p${packetSeq}.${sanitized}` as CanonicalRegRef;
          yield* registers.insert({
            sessionId: input.sessionId,
            regRef,
            frontierEpoch: input.frontierEpoch,
            executionId: input.executionId,
            packetId: `t${Math.max(1, input.stepSeq)}_p${packetSeq}`,
            sourceOp: input.sourceOp,
            flag: "OK",
            kind: "json",
            sizeBytes: bytes.byteLength,
            trust: makeAuditProvenance("MODEL_DERIVED"),
            valueMode: blobId !== null ? "BLOB_REF" : "INLINE",
            inlineJson: blobId === null ? input.serializedReportJson : null,
            blobId,
            previewText:
              blobId !== null
                ? previewPayloadBytes({ kind: "json", bytes })
                : null,
            archivedAt: null,
            createdAt: input.now,
          });
          if (blobId !== null && input.blobPins !== undefined) {
            yield* input.blobPins.pin({
              blobId,
              ownerKind: "REGISTER_SLOT",
              ownerId: `${input.sessionId}:${regRef}`,
              workspaceId: input.workspaceId,
              frontierEpoch: input.frontierEpoch,
              trust: {
                trustLevel: "UNTRUSTED_DATA",
                externalTainted: false,
              },
              createdAt: input.now,
            });
          }
        }),
      )
      .pipe(Effect.ignore);
  });
