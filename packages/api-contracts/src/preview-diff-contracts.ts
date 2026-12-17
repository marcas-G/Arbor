import { Schema } from "effect";
import {
  NonEmptyTrimmedString,
  NonNegativeInt,
  Sha256HexSchema,
  StrictIsoTimestampSchema,
  WorkIdSchema,
  WorkspaceIdSchema,
} from "./schemas.js";

// --- Preview Gateway Contracts (B2 / Q-012) -------------------------------

export const PreviewPortSchema = Schema.Int.pipe(
  Schema.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65535),
  ),
);

export const PreviewSessionDtoSchema = Schema.Struct({
  workspaceId: WorkspaceIdSchema,
  sandboxPort: PreviewPortSchema,
  previewUrl: NonEmptyTrimmedString,
  status: Schema.Literals(["Active", "Stopped"]),
  startedAt: StrictIsoTimestampSchema,
});
export type PreviewSessionDto = typeof PreviewSessionDtoSchema.Type;

export const StartPreviewInputSchema = Schema.Struct({
  workspaceId: WorkspaceIdSchema,
  port: PreviewPortSchema,
});
export type StartPreviewInput = typeof StartPreviewInputSchema.Type;

export const StopPreviewInputSchema = Schema.Struct({
  workspaceId: WorkspaceIdSchema,
  port: Schema.optional(PreviewPortSchema),
});
export type StopPreviewInput = typeof StopPreviewInputSchema.Type;

// --- Work Diff Contracts (B3) ---------------------------------------------

export const WorkDiffFileStatusSchema = Schema.Literals([
  "Added",
  "Modified",
  "Deleted",
  "Renamed",
]);
export type WorkDiffFileStatus = typeof WorkDiffFileStatusSchema.Type;

export const WorkDiffFileEntrySchema = Schema.Struct({
  path: NonEmptyTrimmedString,
  previousPath: Schema.optional(NonEmptyTrimmedString),
  status: WorkDiffFileStatusSchema,
  unifiedDiff: Schema.String,
  truncated: Schema.Boolean,
});
export type WorkDiffFileEntry = typeof WorkDiffFileEntrySchema.Type;

export const WorkDiffResSchema = Schema.Struct({
  workId: WorkIdSchema,
  baseRevision: NonNegativeInt,
  files: Schema.Array(WorkDiffFileEntrySchema),
  truncated: Schema.Boolean,
});
export type WorkDiffRes = typeof WorkDiffResSchema.Type;

export const WorkspaceDiffResSchema = Schema.Struct({
  workspaceId: WorkspaceIdSchema,
  revision: NonNegativeInt,
  baseRevision: NonNegativeInt,
  baseCommitSha: Schema.optional(Schema.String),
  files: Schema.Array(WorkDiffFileEntrySchema),
  truncated: Schema.Boolean,
});
export type WorkspaceDiffRes = typeof WorkspaceDiffResSchema.Type;

export const WorkspaceMergeToParentStatusSchema = Schema.Literals([
  "Merged",
  "Staged",
  "Empty",
  "OutOfScope",
]);
export type WorkspaceMergeToParentStatus =
  typeof WorkspaceMergeToParentStatusSchema.Type;

export const WorkspaceMergeToParentResSchema = Schema.Struct({
  status: WorkspaceMergeToParentStatusSchema,
  changedPaths: Schema.Array(Schema.String),
  outOfScopePaths: Schema.Array(Schema.String),
  stagedConflictPaths: Schema.Array(Schema.String),
});
export type WorkspaceMergeToParentRes =
  typeof WorkspaceMergeToParentResSchema.Type;

export const WorkspaceVerifyStatusSchema = Schema.Literals([
  "Pass",
  "Fail",
  "Unknown",
]);
export type WorkspaceVerifyStatus = typeof WorkspaceVerifyStatusSchema.Type;

export const WorkspaceVerifyTriggerKindSchema = Schema.Literals([
  "WorkCompletion",
  "DeliveryGate",
  "HumanManual",
]);
export type WorkspaceVerifyTriggerKind =
  typeof WorkspaceVerifyTriggerKindSchema.Type;

export const WorkspaceVerifyTierSchema = Schema.Literals(["Fast", "Standard"]);
export type WorkspaceVerifyTier = typeof WorkspaceVerifyTierSchema.Type;

export const WorkspaceVerifyCriterionResultSchema = Schema.Struct({
  criterionId: Schema.String,
  requirement: Schema.String,
  required: Schema.Boolean,
  verdict: WorkspaceVerifyStatusSchema,
  evidenceRefs: Schema.Array(Schema.String),
});
export type WorkspaceVerifyCriterionResult =
  typeof WorkspaceVerifyCriterionResultSchema.Type;

export const WorkspaceVerifyHistoryEntrySchema = Schema.Struct({
  verificationId: Schema.String,
  state: Schema.Literals(["Open", "Concluded"]),
  verdict: Schema.NullOr(WorkspaceVerifyStatusSchema),
  triggerKind: WorkspaceVerifyTriggerKindSchema,
  verificationTier: WorkspaceVerifyTierSchema,
  changesetDigest: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WorkspaceVerifyHistoryEntry =
  typeof WorkspaceVerifyHistoryEntrySchema.Type;

export const WorkspaceVerifyResSchema = Schema.Struct({
  workspaceId: WorkspaceIdSchema,
  status: WorkspaceVerifyStatusSchema,
  verificationId: Schema.optional(Schema.String),
  state: Schema.optional(Schema.Literals(["Open", "Concluded"])),
  triggerKind: Schema.optional(WorkspaceVerifyTriggerKindSchema),
  verificationTier: Schema.optional(WorkspaceVerifyTierSchema),
  changesetDigest: Schema.optional(Schema.NullOr(Schema.String)),
  command: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Int),
  summary: Schema.String,
  summaryCode: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.Literals(["agent", "command"])),
  output: Schema.String,
  changedPaths: Schema.Array(Schema.String),
  checkedAt: Schema.NullOr(Schema.String),
  criteriaResults: Schema.optional(
    Schema.Array(WorkspaceVerifyCriterionResultSchema),
  ),
  history: Schema.optional(Schema.Array(WorkspaceVerifyHistoryEntrySchema)),
});
export type WorkspaceVerifyRes = typeof WorkspaceVerifyResSchema.Type;

// --- Maintenance, Backup, Blob Scan & Version Check Contracts (B1 / B6) ---

export const BackupEntryDtoSchema = Schema.Struct({
  backupId: NonEmptyTrimmedString,
  kind: Schema.Literals(["auto", "manual"]),
  createdAt: StrictIsoTimestampSchema,
  fromVersion: Schema.optional(NonEmptyTrimmedString),
  sha256: Sha256HexSchema,
  sizeBytes: NonNegativeInt,
  blobCount: NonNegativeInt,
});
export type BackupEntryDto = typeof BackupEntryDtoSchema.Type;

export const CreateBackupInputSchema = Schema.Struct({
  label: Schema.optional(NonEmptyTrimmedString),
});
export type CreateBackupInput = typeof CreateBackupInputSchema.Type;

export const ListBackupsResSchema = Schema.Struct({
  backups: Schema.Array(BackupEntryDtoSchema),
});
export type ListBackupsRes = typeof ListBackupsResSchema.Type;

export const BlobIntegrityReportSchema = Schema.Struct({
  checkedAt: StrictIsoTimestampSchema,
  totalReferenced: NonNegativeInt,
  missingBlobRefs: Schema.Array(Schema.String),
  recoverable: Schema.Boolean,
});
export type BlobIntegrityReport = typeof BlobIntegrityReportSchema.Type;

export const RecoverMissingBlobsInputSchema = Schema.Struct({
  backupId: Schema.optional(NonEmptyTrimmedString),
  blobRefs: Schema.optional(Schema.Array(NonEmptyTrimmedString)),
});
export type RecoverMissingBlobsInput =
  typeof RecoverMissingBlobsInputSchema.Type;

export const VersionCheckResSchema = Schema.Struct({
  currentVersion: NonEmptyTrimmedString,
  latestVersion: NonEmptyTrimmedString,
  updateAvailable: Schema.Boolean,
  releaseUrl: Schema.optional(NonEmptyTrimmedString),
  checkedAt: StrictIsoTimestampSchema,
  manualOnly: Schema.Literal(true),
});
export type VersionCheckRes = typeof VersionCheckResSchema.Type;

export const StartPreviewStandardSchema = Schema.toStandardSchemaV1(
  StartPreviewInputSchema,
);
export const StopPreviewStandardSchema = Schema.toStandardSchemaV1(
  StopPreviewInputSchema,
);
export const CreateBackupStandardSchema = Schema.toStandardSchemaV1(
  CreateBackupInputSchema,
);
