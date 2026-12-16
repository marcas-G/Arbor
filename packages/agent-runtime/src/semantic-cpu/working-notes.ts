import {
  type AuditProvenance,
  type CanonicalRegRef,
  computeWorkingNoteCharCount,
  evaluateWorkingNoteStore,
  type FailureReason,
  isBlobRefPayload,
  makeAuditProvenance,
  mergeAuditProvenance,
  type SessionId,
  type StateDelta,
  WORKING_NOTES_BLOB_PREVIEW_MAX_CHARS,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  CpuBlobPinStoreService,
  CpuIrqStoreService,
  CpuRegisterStoreService,
  CpuRunStoreService,
  CpuWorkingNoteRecord,
  CpuWorkingNotesStoreService,
  SemanticCpuStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export type WorkingNotesOpResult =
  | {
      readonly ok: true;
      readonly value?: unknown;
      readonly stateDelta?: StateDelta;
      readonly warning?: string;
    }
  | {
      readonly ok: false;
      readonly reason: Extract<
        FailureReason,
        "MEM_KEY_NOT_FOUND" | "MEM_CAPACITY_FULL" | "MEM_VERSION_CONFLICT"
      >;
      readonly detail: string;
    };

const notePinOwnerId = (
  sessionId: SessionId,
  frontierEpoch: number,
  key: string,
): string => `${sessionId}:f${frontierEpoch}:${key}`;

export const executeWorkingNoteLoad = (input: {
  readonly sessionId: SessionId;
  readonly frontierEpoch: number;
  readonly key: string;
  readonly workingNotes: CpuWorkingNotesStoreService;
}): Effect.Effect<
  WorkingNotesOpResult,
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const found = yield* input.workingNotes.find(
      input.sessionId,
      input.frontierEpoch,
      input.key,
    );
    if (Option.isNone(found) || found.value.status !== "ACTIVE") {
      return {
        ok: false,
        reason: "MEM_KEY_NOT_FOUND",
        detail: `WorkingNote "${input.key}" does not exist or is inactive`,
      } satisfies WorkingNotesOpResult;
    }
    const note = found.value;
    const value =
      note.valueMode === "BLOB_REF"
        ? {
            _tag: "BlobRef",
            blobId: note.blobId,
            preview: note.previewText,
            version: note.version,
          }
        : note.inlineJson !== null
          ? JSON.parse(note.inlineJson)
          : null;
    return {
      ok: true,
      value: {
        key: note.noteKey,
        version: note.version,
        value,
      },
    } satisfies WorkingNotesOpResult;
  });

export const executeWorkingNoteStore = (input: {
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly contextEpochNumber: number;
  readonly key: string;
  readonly val: unknown;
  readonly expectedVersion?: number;
  readonly sourceRegRef?: CanonicalRegRef;
  readonly inputProvenance?: ReadonlyArray<AuditProvenance>;
  readonly updatedAt: string;
  readonly workingNotes: CpuWorkingNotesStoreService;
  readonly blobPins: CpuBlobPinStoreService;
}): Effect.Effect<
  WorkingNotesOpResult,
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const existing = yield* input.workingNotes.listByFrontier(
      input.sessionId,
      input.frontierEpoch,
    );

    const blobPayload = isBlobRefPayload(input.val) ? input.val : null;
    const valueMode = blobPayload !== null ? "BLOB_REF" : "INLINE";
    const inlineJson =
      valueMode === "INLINE" ? JSON.stringify(input.val ?? null) : null;
    const blobId = blobPayload !== null ? blobPayload.blobId : null;
    const previewText =
      blobPayload !== null
        ? blobPayload.preview.slice(0, WORKING_NOTES_BLOB_PREVIEW_MAX_CHARS)
        : null;
    const charCount = computeWorkingNoteCharCount({
      valueMode,
      inlineJson,
      previewText,
    });

    const evalResult = evaluateWorkingNoteStore({
      existingEntries: existing.map((entry) => ({
        key: entry.noteKey,
        version: entry.version,
        status: entry.status,
        charCount: entry.charCount,
      })),
      key: input.key,
      charCount,
      ...(input.expectedVersion !== undefined
        ? { expectedVersion: input.expectedVersion }
        : {}),
    });
    if (!evalResult.ok) {
      return {
        ok: false,
        reason: evalResult.code,
        detail: evalResult.detail,
      } satisfies WorkingNotesOpResult;
    }

    const baseTrust = mergeAuditProvenance(
      "MODEL_DERIVED",
      [
        ...(input.inputProvenance ?? []),
        ...(blobPayload !== null ? [blobPayload.trust] : []),
      ],
      `working_note:${input.key}`,
    );
    // WorkingNotes are ALWAYS UNTRUSTED_DATA (A5 Soft)
    const enforcedTrust: AuditProvenance = {
      ...makeAuditProvenance("MODEL_DERIVED", {
        externalTainted: baseTrust.externalTainted,
        originTag: `working_note:${input.key}`,
      }),
    };

    const ownerId = notePinOwnerId(
      input.sessionId,
      input.frontierEpoch,
      input.key,
    );
    // Release any previous Blob pin for this key before re-pinning
    yield* input.blobPins.unpinOwner("WORKING_NOTE", ownerId);

    const record: CpuWorkingNoteRecord = {
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      frontierEpoch: input.frontierEpoch,
      noteKey: input.key,
      version: evalResult.nextVersion,
      status: "ACTIVE",
      valueMode,
      inlineJson,
      blobId,
      previewText,
      charCount,
      trust: enforcedTrust,
      sourceRegRef: input.sourceRegRef ?? null,
      invalidateReason: null,
      materializedAtContextEpoch: input.contextEpochNumber,
      updatedAt: input.updatedAt,
    };
    yield* input.workingNotes.upsert(record);

    if (blobId !== null) {
      yield* input.blobPins.pin({
        blobId,
        ownerKind: "WORKING_NOTE",
        ownerId,
        workspaceId: input.workspaceId,
        frontierEpoch: input.frontierEpoch,
        trust: {
          trustLevel: "UNTRUSTED_DATA",
          externalTainted: enforcedTrust.externalTainted,
        },
        createdAt: input.updatedAt,
      });
    }

    const summary =
      valueMode === "BLOB_REF"
        ? `blob:${blobId} (${previewText ?? ""})`
        : (inlineJson ?? "").slice(0, 120);

    return {
      ok: true,
      stateDelta: {
        key: input.key,
        action: "STORED",
        version: evalResult.nextVersion,
        summary,
      },
      ...(evalResult.nearFull
        ? {
            warning: `WorkingNotes approaching capacity (${evalResult.activeCountAfter} entries, ${evalResult.totalCharsAfter} chars); invalidate stale keys soon`,
          }
        : {}),
    } satisfies WorkingNotesOpResult;
  });

export const executeWorkingNoteInvalidate = (input: {
  readonly sessionId: SessionId;
  readonly frontierEpoch: number;
  readonly key: string;
  readonly reason?: string;
  readonly expectedVersion?: number;
  readonly updatedAt: string;
  readonly workingNotes: CpuWorkingNotesStoreService;
  readonly blobPins: CpuBlobPinStoreService;
}): Effect.Effect<
  WorkingNotesOpResult,
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const found = yield* input.workingNotes.find(
      input.sessionId,
      input.frontierEpoch,
      input.key,
    );
    if (Option.isNone(found) || found.value.status !== "ACTIVE") {
      return {
        ok: false,
        reason: "MEM_KEY_NOT_FOUND",
        detail: `WorkingNote "${input.key}" does not exist or is already inactive`,
      } satisfies WorkingNotesOpResult;
    }
    const existing = found.value;
    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false,
        reason: "MEM_VERSION_CONFLICT",
        detail: `Key "${input.key}" expected version ${input.expectedVersion} but current version is ${existing.version}`,
      } satisfies WorkingNotesOpResult;
    }
    const nextVersion = existing.version + 1;
    yield* input.workingNotes.upsert({
      ...existing,
      version: nextVersion,
      status: "INVALIDATED",
      invalidateReason: input.reason ?? "invalidated by planner",
      updatedAt: input.updatedAt,
    });
    yield* input.blobPins.unpinOwner(
      "WORKING_NOTE",
      notePinOwnerId(input.sessionId, input.frontierEpoch, input.key),
    );
    return {
      ok: true,
      stateDelta: {
        key: input.key,
        action: "INVALIDATED",
        version: nextVersion,
        summary: input.reason ?? "invalidated",
      },
    } satisfies WorkingNotesOpResult;
  });

/**
 * Advances `workspaces.current_frontier_epoch` and atomically archives old
 * WorkingNotes & SSA registers, releases frontier Blob pins, and cancels
 * obsolete pending IRQs (preventing ghost revival after ClearRootConversation,
 * AcceptWorkOutcome, or CancelWork).
 */
export const advanceWorkspaceFrontierAndArchive = (input: {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly archivedAt: string;
  readonly runs: CpuRunStoreService;
  readonly registers: CpuRegisterStoreService;
  readonly workingNotes: CpuWorkingNotesStoreService;
  readonly blobPins: CpuBlobPinStoreService;
  readonly irqs: CpuIrqStoreService;
}): Effect.Effect<
  {
    readonly previousFrontierEpoch: number;
    readonly nextFrontierEpoch: number;
    readonly archivedNotes: number;
    readonly archivedRegisters: number;
    readonly releasedPins: number;
    readonly cancelledIrqs: number;
  },
  SemanticCpuStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const previousFrontierEpoch = yield* input.runs.getWorkspaceFrontierEpoch(
      input.workspaceId,
    );
    const nextFrontierEpoch = yield* input.runs.advanceWorkspaceFrontierEpoch(
      input.workspaceId,
    );
    const archivedNotes = yield* input.workingNotes.archiveUpToFrontier(
      input.sessionId,
      previousFrontierEpoch,
      input.archivedAt,
    );
    const archivedRegisters = yield* input.registers.archiveUpToFrontier(
      input.sessionId,
      previousFrontierEpoch,
      input.archivedAt,
    );
    const releasedPins = yield* input.blobPins.releaseByFrontier(
      input.workspaceId,
      previousFrontierEpoch,
    );
    const cancelledIrqs = yield* input.irqs.cancelUpToFrontier(
      input.workspaceId,
      previousFrontierEpoch,
    );
    return {
      previousFrontierEpoch,
      nextFrontierEpoch,
      archivedNotes,
      archivedRegisters,
      releasedPins,
      cancelledIrqs,
    };
  });
