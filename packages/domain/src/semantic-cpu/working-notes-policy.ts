export const INLINE_MAX_BYTES = 4_096;
export const PREVIEW_MAX_CHARS = 400;

export const WORKING_NOTES_MAX_ENTRIES = 32;
export const WORKING_NOTES_MAX_CHARS = 16_000;
export const WORKING_NOTES_NEAR_FULL_RATIO = 0.8;
export const WORKING_NOTES_BLOB_PREVIEW_MAX_CHARS = 256;

export const WARM_EXECUTOR_RESET_WATERMARK = 0.65;
export const PURE_EXTRACT_DEFAULT_MAX_INPUT_BYTES = 64 * 1024;
export const PURE_EXTRACT_HARD_MAX_INPUT_BYTES = 512 * 1024;

export const WORKSPACE_MEMORY_INDEX_MAX_LINES = 200;
export const WORKSPACE_MEMORY_INDEX_MAX_BYTES = 25 * 1024;

export interface WorkingNoteQuotaEntry {
  readonly key: string;
  readonly version: number;
  readonly status: "ACTIVE" | "INVALIDATED" | "ARCHIVED";
  readonly charCount: number;
}

export type WorkingNoteStoreEvaluation =
  | {
      readonly ok: true;
      readonly nextVersion: number;
      readonly activeCountAfter: number;
      readonly totalCharsAfter: number;
      readonly nearFull: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "MEM_VERSION_CONFLICT" | "MEM_CAPACITY_FULL";
      readonly detail: string;
    };

export const computeWorkingNoteCharCount = (input: {
  readonly valueMode: "INLINE" | "BLOB_REF";
  readonly inlineJson?: string | null;
  readonly previewText?: string | null;
}): number => {
  if (input.valueMode === "BLOB_REF") {
    return Math.min(
      WORKING_NOTES_BLOB_PREVIEW_MAX_CHARS,
      (input.previewText ?? "").length,
    );
  }
  return (input.inlineJson ?? "").length;
};

/**
 * Pure WorkingNotes capacity & optimistic CAS evaluator (R = never):
 * - Overwriting an existing ACTIVE key does NOT increment active entry count.
 * - Flags `nearFull: true` at >= 80% entries or chars; rejects above 100%.
 */
export const evaluateWorkingNoteStore = (input: {
  readonly existingEntries: ReadonlyArray<WorkingNoteQuotaEntry>;
  readonly key: string;
  readonly charCount: number;
  readonly expectedVersion?: number;
}): WorkingNoteStoreEvaluation => {
  const existing = input.existingEntries.find(
    (entry) => entry.key === input.key,
  );
  const currentVersion = existing?.version ?? 0;

  if (
    input.expectedVersion !== undefined &&
    input.expectedVersion !== currentVersion
  ) {
    return {
      ok: false,
      code: "MEM_VERSION_CONFLICT",
      detail: `Key "${input.key}" expected version ${input.expectedVersion} but current version is ${currentVersion}`,
    };
  }

  let activeCount = 0;
  let totalChars = 0;
  for (const entry of input.existingEntries) {
    if (entry.status !== "ACTIVE") continue;
    if (entry.key === input.key) continue;
    activeCount += 1;
    totalChars += entry.charCount;
  }

  const activeCountAfter = activeCount + 1;
  const totalCharsAfter = totalChars + input.charCount;

  if (activeCountAfter > WORKING_NOTES_MAX_ENTRIES) {
    return {
      ok: false,
      code: "MEM_CAPACITY_FULL",
      detail: `WorkingNotes active entry count ${activeCountAfter} exceeds limit ${WORKING_NOTES_MAX_ENTRIES}`,
    };
  }
  if (totalCharsAfter > WORKING_NOTES_MAX_CHARS) {
    return {
      ok: false,
      code: "MEM_CAPACITY_FULL",
      detail: `WorkingNotes char count ${totalCharsAfter} exceeds limit ${WORKING_NOTES_MAX_CHARS}`,
    };
  }

  const nearFull =
    activeCountAfter >=
      Math.ceil(WORKING_NOTES_MAX_ENTRIES * WORKING_NOTES_NEAR_FULL_RATIO) ||
    totalCharsAfter >=
      Math.ceil(WORKING_NOTES_MAX_CHARS * WORKING_NOTES_NEAR_FULL_RATIO);

  return {
    ok: true,
    nextVersion: currentVersion + 1,
    activeCountAfter,
    totalCharsAfter,
    nearFull,
  };
};
