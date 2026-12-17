import {
  type AuditProvenance,
  type CanonicalPacketId,
  type CanonicalRegRef,
  EXECUTOR_REPORT_MAX_BYTES,
  type ExecutionId,
  type ExecutorHandoffReport,
  INLINE_MAX_BYTES,
  type RegisterSlot,
  type ResolvedRegisterOperand,
  type SessionId,
  type StatusFlag,
  type WorkspaceId,
} from "@arbor/domain";
import { previewPayloadBytes } from "@arbor/model-context";
import type {
  BlobStoreError,
  BlobStorePortService,
  CpuBlobPinStoreService,
  CpuRegisterRecord,
  CpuRegisterStoreService,
  DeterministicPreviewer,
  SemanticCpuStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export type RegisterMaterializationError =
  | SemanticCpuStoreError
  | BlobStoreError;

const serializePayload = (
  value: unknown,
): { readonly text: string; readonly bytes: Uint8Array } => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { text, bytes: encoder.encode(text) };
};

/**
 * Materializes a register slot with strict 4 KiB `.blobs` offloading:
 * - `<= 4096` UTF-8 bytes -> stored INLINE in `cpu_registers`
 * - `> 4096` UTF-8 bytes  -> written to `BlobStorePort`, summarized with one of
 *   the 5 pure deterministic `Previewer`s (`<= 400` chars), inserted into
 *   `cpu_registers(BLOB_REF)`, and transactionally pinned in `cpu_blob_pins`.
 */
export const materializeRegisterSlot = (input: {
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId;
  readonly frontierEpoch: number;
  readonly packetId: CanonicalPacketId | null;
  readonly regRef: CanonicalRegRef;
  readonly sourceOp: string;
  readonly flag: StatusFlag;
  readonly kind: string;
  readonly value: unknown;
  readonly trust: AuditProvenance;
  readonly createdAt: string;
  readonly blobs: BlobStorePortService;
  readonly registers: CpuRegisterStoreService;
  readonly blobPins: CpuBlobPinStoreService;
  readonly extraPreviewers?: ReadonlyArray<DeterministicPreviewer>;
}): Effect.Effect<
  RegisterSlot,
  RegisterMaterializationError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const { bytes } = serializePayload(input.value);
    const sizeBytes = bytes.byteLength;

    if (sizeBytes <= INLINE_MAX_BYTES) {
      const inlineJson = JSON.stringify(input.value);
      const record: CpuRegisterRecord = {
        sessionId: input.sessionId,
        regRef: input.regRef,
        frontierEpoch: input.frontierEpoch,
        executionId: input.executionId,
        packetId: input.packetId,
        sourceOp: input.sourceOp,
        flag: input.flag,
        kind: input.kind,
        sizeBytes,
        trust: input.trust,
        valueMode: "INLINE",
        inlineJson,
        blobId: null,
        previewText: null,
        archivedAt: null,
        createdAt: input.createdAt,
      };
      yield* input.registers.insert(record);
      return {
        ref: input.regRef,
        sourceOp: input.sourceOp,
        flag: input.flag,
        meta: {
          kind: input.kind,
          sizeBytes,
          ...input.trust,
        },
        value: { mode: "INLINE", data: input.value },
      } satisfies RegisterSlot;
    }

    const blobId = yield* input.blobs.put(bytes);
    const preview = previewPayloadBytes({
      kind: input.kind,
      bytes,
      ...(input.extraPreviewers !== undefined
        ? { extraPreviewers: input.extraPreviewers }
        : {}),
    });
    const record: CpuRegisterRecord = {
      sessionId: input.sessionId,
      regRef: input.regRef,
      frontierEpoch: input.frontierEpoch,
      executionId: input.executionId,
      packetId: input.packetId,
      sourceOp: input.sourceOp,
      flag: input.flag,
      kind: input.kind,
      sizeBytes,
      trust: input.trust,
      valueMode: "BLOB_REF",
      inlineJson: null,
      blobId,
      previewText: preview,
      archivedAt: null,
      createdAt: input.createdAt,
    };
    yield* input.registers.insert(record);
    yield* input.blobPins.pin({
      blobId,
      ownerKind: "REGISTER_SLOT",
      ownerId: `${input.sessionId}:${input.regRef}`,
      workspaceId: input.workspaceId,
      frontierEpoch: input.frontierEpoch,
      trust: {
        trustLevel: input.trust.trustLevel,
        externalTainted: input.trust.externalTainted,
      },
      createdAt: input.createdAt,
    });
    return {
      ref: input.regRef,
      sourceOp: input.sourceOp,
      flag: input.flag,
      meta: {
        kind: input.kind,
        sizeBytes,
        ...input.trust,
      },
      value: { mode: "BLOB_REF", blobId, preview },
    } satisfies RegisterSlot;
  });

export const registerRecordToSlot = (
  record: CpuRegisterRecord,
): RegisterSlot => ({
  ref: record.regRef,
  sourceOp: record.sourceOp,
  flag: record.flag,
  meta: {
    kind: record.kind,
    sizeBytes: record.sizeBytes,
    ...record.trust,
  },
  value:
    record.valueMode === "BLOB_REF"
      ? {
          mode: "BLOB_REF",
          blobId: record.blobId ?? "",
          preview: record.previewText ?? "",
        }
      : {
          mode: "INLINE",
          data:
            record.inlineJson !== null ? JSON.parse(record.inlineJson) : null,
        },
});

export const hydrateRegisterOperand = (input: {
  readonly sessionId: SessionId;
  readonly regRef: CanonicalRegRef;
  readonly registers: CpuRegisterStoreService;
  readonly blobs: BlobStorePortService;
}): Effect.Effect<
  Option.Option<ResolvedRegisterOperand>,
  RegisterMaterializationError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const found = yield* input.registers.find(input.sessionId, input.regRef);
    if (Option.isNone(found)) return Option.none();
    const record = found.value;
    const slot = registerRecordToSlot(record);
    if (record.valueMode === "INLINE") {
      return Option.some({
        slot,
        value: slot.value.mode === "INLINE" ? slot.value.data : null,
      });
    }
    const rawBytes = yield* input.blobs.get(record.blobId ?? "");
    const rawText = decoder.decode(rawBytes);
    let value: unknown = rawText;
    if (record.kind === "json" || record.kind === "structured_json") {
      try {
        value = JSON.parse(rawText);
      } catch {
        value = rawText;
      }
    }
    return Option.some({ slot, value });
  });

/**
 * Deterministic 4 KiB Structured Executor Report Gate (V3-D11 #5):
 * Enforced in OS Kernel code (never relying on LLM compliance). If the
 * serialized ExecutorHandoffReport exceeds 4096 UTF-8 bytes, writes the full
 * untrimmed report to `.blobs`, pins it in `cpu_blob_pins`, and returns a
 * bounded structured report <= 4096 bytes referencing the full Blob handle.
 */
export const enforceExecutorReportGate = (input: {
  readonly report: ExecutorHandoffReport;
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly ownerId: string;
  readonly createdAt: string;
  readonly blobs: BlobStorePortService;
  readonly blobPins: CpuBlobPinStoreService;
  readonly externalTainted?: boolean;
}): Effect.Effect<
  {
    readonly report: ExecutorHandoffReport;
    readonly serializedJson: string;
    readonly offloadedBlobId?: string;
  },
  RegisterMaterializationError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const initialJson = JSON.stringify(input.report);
    if (encoder.encode(initialJson).byteLength <= EXECUTOR_REPORT_MAX_BYTES) {
      return { report: input.report, serializedJson: initialJson };
    }

    const fullBytes = encoder.encode(initialJson);
    const fullBlobId = yield* input.blobs.put(fullBytes);
    yield* input.blobPins.pin({
      blobId: fullBlobId,
      ownerKind: "REGISTER_SLOT",
      ownerId: `${input.ownerId}:full_report`,
      workspaceId: input.workspaceId,
      frontierEpoch: input.frontierEpoch,
      trust: {
        trustLevel: "UNTRUSTED_DATA",
        externalTainted: input.externalTainted === true,
      },
      createdAt: input.createdAt,
    });

    const clamp = (value: string, max: number): string =>
      value.length <= max
        ? value
        : `${value.slice(0, Math.max(0, max - 3))}...`;

    const clampHeadTailChars = (
      value: string,
      maxChars: number,
      blobId: string,
    ): string => {
      if (value.length <= maxChars) return value;
      const marker = `\n...[truncated; full report in blob:${blobId}]...\n`;
      if (maxChars <= marker.length + 32) {
        return clamp(value, Math.max(32, maxChars));
      }
      const bodyBudget = maxChars - marker.length;
      const headLen = Math.floor(bodyBudget * 0.65);
      const tailLen = Math.max(0, bodyBudget - headLen);
      return `${value.slice(0, headLen)}${marker}${value.slice(value.length - tailLen)}`;
    };

    const buildBounded = (
      summaryChars: number,
      compactLists: boolean,
    ): ExecutorHandoffReport => ({
      ...input.report,
      summary: clampHeadTailChars(
        input.report.summary,
        summaryChars,
        fullBlobId,
      ),
      effectiveChanges: input.report.effectiveChanges.slice(
        0,
        compactLists ? 8 : 16,
      ),
      verifiedFacts: input.report.verifiedFacts
        .slice(0, compactLists ? 3 : 6)
        .map((fact) => ({
          summary: clamp(fact.summary, compactLists ? 120 : 180),
          ...(fact.blobRef !== undefined ? { blobRef: fact.blobRef } : {}),
        })),
      ...(input.report.avoidanceMemo !== undefined
        ? {
            avoidanceMemo: clamp(
              input.report.avoidanceMemo,
              compactLists ? 160 : 240,
            ),
          }
        : {}),
      ...(input.report.remainingChecklist !== undefined && !compactLists
        ? {
            remainingChecklist: input.report.remainingChecklist
              .slice(0, 6)
              .map((item) => clamp(item, 140)),
          }
        : {}),
      blobRefs: [
        {
          blobId: fullBlobId,
          kind: "json",
          label: "full_executor_report",
        },
        ...input.report.blobRefs.slice(0, compactLists ? 4 : 8),
      ],
    });

    // Pack summary smoothly into the exact remaining UTF-8 byte budget inside
    // EXECUTOR_REPORT_MAX_BYTES (4 KiB) instead of cliff-clamping to 600 chars.
    const packWithinBudget = (compactLists: boolean) => {
      const skeleton = buildBounded(0, compactLists);
      const skeletonBytes = encoder.encode(JSON.stringify(skeleton)).byteLength;
      const availableBytes = EXECUTOR_REPORT_MAX_BYTES - skeletonBytes;
      if (availableBytes < 120) return null;

      let low = 0;
      let high = Math.min(input.report.summary.length, availableBytes);
      let bestReport = buildBounded(0, compactLists);
      let bestJson = JSON.stringify(bestReport);
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = buildBounded(mid, compactLists);
        const candidateJson = JSON.stringify(candidate);
        if (
          encoder.encode(candidateJson).byteLength <= EXECUTOR_REPORT_MAX_BYTES
        ) {
          bestReport = candidate;
          bestJson = candidateJson;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return { report: bestReport, serialized: bestJson };
    };

    const standardPacked = packWithinBudget(false);
    const chosen =
      standardPacked !== null && standardPacked.report.summary.length >= 1_200
        ? standardPacked
        : (packWithinBudget(true) ?? standardPacked);

    let bounded: ExecutorHandoffReport;
    let serialized: string;
    if (
      chosen !== null &&
      encoder.encode(chosen.serialized).byteLength <= EXECUTOR_REPORT_MAX_BYTES
    ) {
      bounded = chosen.report;
      serialized = chosen.serialized;
    } else {
      bounded = {
        mode: input.report.mode,
        status: input.report.status,
        summary: clamp(input.report.summary, 200),
        effectiveChanges: [],
        verifiedFacts: [],
        blobRefs: [
          {
            blobId: fullBlobId,
            kind: "json",
            label: "full_executor_report",
          },
        ],
        flushedDirtyTrace: input.report.flushedDirtyTrace,
        resetAfterStep: input.report.resetAfterStep,
        metrics: input.report.metrics,
      };
      serialized = JSON.stringify(bounded);
    }

    return {
      report: bounded,
      serializedJson: serialized,
      offloadedBlobId: fullBlobId,
    };
  });
