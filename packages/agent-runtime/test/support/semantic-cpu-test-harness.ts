import {
  type CpuBlobPinOwnerKind,
  ExecutionId,
  parse,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type BlobStorePortService,
  type CpuBlobPinRecord,
  type CpuBlobPinStoreService,
  type CpuInstructionIntentRecord,
  type CpuIntentStoreService,
  type CpuIrqRecord,
  type CpuIrqStoreService,
  type CpuPacketRecord,
  type CpuPacketStoreService,
  type CpuRegisterRecord,
  type CpuRegisterStoreService,
  type CpuRunRecord,
  type CpuRunStoreService,
  type CpuWorkingNoteRecord,
  type CpuWorkingNotesStoreService,
  type ModelFacingToolDefinition,
  sha256Hex,
  type TransactionPortService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option, Stream } from "effect";

export const WS = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000001001");
export const SES = parse(SessionId)("ses_01960000-0000-7000-8000-000000001002");
export const EXE = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000001003",
);
export const NOW = "2026-12-16T16:30:00.000Z";

export const makeInMemoryKernelEnv = () => {
  const blobMap = new Map<string, Uint8Array>();
  const blobs: BlobStorePortService = {
    put: (bytes) =>
      Effect.sync(() => {
        const id = sha256Hex(Buffer.from(bytes).toString("utf8"));
        blobMap.set(id, bytes);
        return id;
      }),
    get: (ref) =>
      Effect.sync(() => {
        const found = blobMap.get(ref);
        if (found === undefined) throw new Error(`missing blob ${ref}`);
        return found;
      }),
    stream: (ref) => Stream.fromEffect(blobs.get(ref)),
  };

  let frontierEpoch = 0;
  let intentSeq = 0;
  const runMap = new Map<string, CpuRunRecord>();
  const packetMap = new Map<string, CpuPacketRecord>();
  const intentList: CpuInstructionIntentRecord[] = [];
  const registerMap = new Map<string, CpuRegisterRecord>();
  const noteMap = new Map<string, CpuWorkingNoteRecord>();
  const pinMap = new Map<string, CpuBlobPinRecord>();
  const irqMap = new Map<string, CpuIrqRecord>();

  const runs: CpuRunStoreService = {
    upsert: (rec) =>
      Effect.sync(() => {
        runMap.set(rec.executionId, rec);
      }),
    findByExecutionId: (id) =>
      Effect.sync(() => Option.fromNullishOr(runMap.get(id))),
    findActiveByWorkspace: (wsId) =>
      Effect.sync(() =>
        [...runMap.values()].filter((r) => r.workspaceId === wsId),
      ),
    listByStatuses: (statuses) =>
      Effect.sync(() =>
        [...runMap.values()].filter((r) => statuses.includes(r.status)),
      ),
    nextTurnSeqForSession: () => Effect.succeed(1),
    getWorkspaceFrontierEpoch: () => Effect.sync(() => frontierEpoch),
    advanceWorkspaceFrontierEpoch: () =>
      Effect.sync(() => {
        frontierEpoch += 1;
        return frontierEpoch;
      }),
  };

  const packets: CpuPacketStoreService = {
    insert: (rec) =>
      Effect.sync(() => {
        packetMap.set(`${rec.executionId}:${rec.packetId}`, rec);
      }),
    updateStatus: (inp) =>
      Effect.sync(() => {
        const key = `${inp.executionId}:${inp.packetId}`;
        const prev = packetMap.get(key);
        if (prev !== undefined) {
          packetMap.set(key, {
            ...prev,
            status: inp.status,
            ...(inp.reportJson !== undefined
              ? { reportJson: inp.reportJson }
              : {}),
            ...(inp.committedAt !== undefined
              ? { committedAt: inp.committedAt }
              : {}),
          });
        }
      }),
    find: (e, p) =>
      Effect.sync(() => Option.fromNullishOr(packetMap.get(`${e}:${p}`))),
    listOpenByExecution: (e) =>
      Effect.sync(() =>
        [...packetMap.values()].filter(
          (p) => p.executionId === e && p.status !== "REPORT_COMMITTED",
        ),
      ),
  };

  const intents: CpuIntentStoreService = {
    insert: (rec) =>
      Effect.sync(() => {
        intentSeq += 1;
        const full: CpuInstructionIntentRecord = { ...rec, seq: intentSeq };
        intentList.push(full);
        return full;
      }),
    updateStatus: (inp) =>
      Effect.sync(() => {
        const idx = intentList.findIndex(
          (i) =>
            i.executionId === inp.executionId &&
            i.packetId === inp.packetId &&
            i.instructionIndex === inp.instructionIndex &&
            i.attempt === inp.attempt,
        );
        const prev = idx >= 0 ? intentList[idx] : undefined;
        if (prev !== undefined) {
          intentList[idx] = {
            ...prev,
            status: inp.status,
            ...(inp.approvalId !== undefined
              ? { approvalId: inp.approvalId }
              : {}),
            ...(inp.resultRegRef !== undefined
              ? { resultRegRef: inp.resultRegRef }
              : {}),
            ...(inp.failureJson !== undefined
              ? { failureJson: inp.failureJson }
              : {}),
            ...(inp.resolvedByPrincipal !== undefined
              ? { resolvedByPrincipal: inp.resolvedByPrincipal }
              : {}),
            ...(inp.resolvedAt !== undefined
              ? { resolvedAt: inp.resolvedAt }
              : {}),
            updatedAt: inp.updatedAt,
          };
        }
      }),
    listByPacket: (e, p) =>
      Effect.sync(() =>
        intentList.filter((i) => i.executionId === e && i.packetId === p),
      ),
    listUnfinished: (e) =>
      Effect.sync(() =>
        intentList.filter(
          (i) =>
            (e === undefined || i.executionId === e) &&
            (i.status === "INTENT_PENDING" ||
              i.status === "AWAITING_APPROVAL" ||
              i.status === "INTENT_DISPATCHED" ||
              i.status === "OUTCOME_UNKNOWN"),
        ),
      ),
  };

  const registers: CpuRegisterStoreService = {
    insert: (rec) =>
      Effect.sync(() => {
        registerMap.set(`${rec.sessionId}:${rec.regRef}`, rec);
      }),
    find: (s, r) =>
      Effect.sync(() => Option.fromNullishOr(registerMap.get(`${s}:${r}`))),
    listActive: (s, f) =>
      Effect.sync(() =>
        [...registerMap.values()].filter(
          (r) =>
            r.sessionId === s && r.frontierEpoch === f && r.archivedAt === null,
        ),
      ),
    archiveUpToFrontier: (s, maxF, at) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of registerMap.entries()) {
          if (
            v.sessionId === s &&
            v.frontierEpoch <= maxF &&
            v.archivedAt === null
          ) {
            registerMap.set(k, { ...v, archivedAt: at });
            count += 1;
          }
        }
        return count;
      }),
  };

  const workingNotes: CpuWorkingNotesStoreService = {
    upsert: (rec) =>
      Effect.sync(() => {
        noteMap.set(
          `${rec.sessionId}:${rec.frontierEpoch}:${rec.noteKey}`,
          rec,
        );
      }),
    find: (s, f, k) =>
      Effect.sync(() => Option.fromNullishOr(noteMap.get(`${s}:${f}:${k}`))),
    listByFrontier: (s, f) =>
      Effect.sync(() =>
        [...noteMap.values()].filter(
          (n) => n.sessionId === s && n.frontierEpoch === f,
        ),
      ),
    listRecentBySession: (s, limit = 64) =>
      Effect.sync(() =>
        [...noteMap.values()]
          .filter((n) => n.sessionId === s)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit),
      ),
    archiveUpToFrontier: (s, maxF, at) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of noteMap.entries()) {
          if (
            v.sessionId === s &&
            v.frontierEpoch <= maxF &&
            v.status !== "ARCHIVED"
          ) {
            noteMap.set(k, { ...v, status: "ARCHIVED", updatedAt: at });
            count += 1;
          }
        }
        return count;
      }),
  };

  const blobPins: CpuBlobPinStoreService = {
    pin: (rec) =>
      Effect.sync(() => {
        pinMap.set(`${rec.blobId}:${rec.ownerKind}:${rec.ownerId}`, rec);
      }),
    unpinOwner: (ownerKind: CpuBlobPinOwnerKind, ownerId: string) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of pinMap.entries()) {
          if (v.ownerKind === ownerKind && v.ownerId === ownerId) {
            pinMap.delete(k);
            count += 1;
          }
        }
        return count;
      }),
    releaseByFrontier: (wsId, maxF) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of pinMap.entries()) {
          if (v.workspaceId === wsId && v.frontierEpoch <= maxF) {
            pinMap.delete(k);
            count += 1;
          }
        }
        return count;
      }),
    releaseByWorkspace: (wsId) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of pinMap.entries()) {
          if (v.workspaceId === wsId) {
            pinMap.delete(k);
            count += 1;
          }
        }
        return count;
      }),
    countPins: (blobId) =>
      Effect.sync(
        () => [...pinMap.values()].filter((p) => p.blobId === blobId).length,
      ),
    listPinnedBlobIds: () =>
      Effect.sync(() => [
        ...new Set([...pinMap.values()].map((p) => p.blobId)),
      ]),
  };

  const irqs: CpuIrqStoreService = {
    enqueueIdempotent: (rec) =>
      Effect.sync(() => {
        const dup = [...irqMap.values()].find(
          (i) =>
            i.workspaceId === rec.workspaceId && i.dedupKey === rec.dedupKey,
        );
        if (dup !== undefined) return { inserted: false, record: dup };
        irqMap.set(rec.irqId, rec);
        return { inserted: true, record: rec };
      }),
    listPending: (wsId, f) =>
      Effect.sync(() =>
        [...irqMap.values()]
          .filter(
            (i) =>
              i.workspaceId === wsId &&
              i.status === "PENDING" &&
              (f === undefined || i.originFrontierEpoch === f),
          )
          .sort((a, b) => a.priority - b.priority),
      ),
    markConsumed: (inp) =>
      Effect.sync(() => {
        const prev = irqMap.get(inp.irqId);
        if (prev !== undefined) {
          irqMap.set(inp.irqId, {
            ...prev,
            status: "CONSUMED",
            consumedAt: inp.consumedAt,
          });
        }
      }),
    cancelUpToFrontier: (wsId, maxF) =>
      Effect.sync(() => {
        let count = 0;
        for (const [k, v] of irqMap.entries()) {
          if (
            v.workspaceId === wsId &&
            v.originFrontierEpoch <= maxF &&
            v.status === "PENDING"
          ) {
            irqMap.set(k, { ...v, status: "CANCELLED" });
            count += 1;
          }
        }
        return count;
      }),
  };

  const tx: TransactionPortService = {
    transact: (eff) =>
      Effect.provideService(eff, TransactionScope, {
        _tag: "TransactionScope",
      } as never),
  };

  return {
    blobs,
    blobMap,
    runs,
    packets,
    intents,
    registers,
    workingNotes,
    blobPins,
    irqs,
    tx,
    runMap,
    packetMap,
    intentList,
    registerMap,
    noteMap,
    pinMap,
  };
};

export const sampleTools: ReadonlyArray<ModelFacingToolDefinition> = [
  {
    name: "read",
    version: "2",
    hash: "h_read",
    description: "Read file",
    schemaJson: "{}",
    capabilityMetadata: ["fs:read"],
    sideEffectSemantics: "ReadOnly",
  },
  {
    name: "edit",
    version: "1",
    hash: "h_edit",
    description: "Edit file",
    schemaJson: "{}",
    capabilityMetadata: ["fs:write"],
    sideEffectSemantics: "Idempotent",
  },
  {
    name: "shell",
    version: "3",
    hash: "h_shell",
    description: "Run shell",
    schemaJson: "{}",
    capabilityMetadata: ["shell:exec"],
    sideEffectSemantics: "NonIdempotent",
  },
  {
    name: "fetch",
    version: "1",
    hash: "h_fetch",
    description: "Fetch web",
    schemaJson: "{}",
    capabilityMetadata: ["net:read"],
    sideEffectSemantics: "ReadOnly",
  },
];
