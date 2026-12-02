import { Schema } from "effect";

// --- Batch 2 (#212 / #213): File Upload/Download, Workspace Viewer, Inline Diff Comments & FinOps ---

export interface UploadedAttachmentDto {
  readonly ref: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly byteSize: number;
  readonly base64Preview?: string;
}

export interface WorkspaceFileTreeEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly kind: "file" | "directory";
  readonly byteSize?: number;
}

export interface WorkspaceFileTreeResponse {
  readonly workspaceId: string;
  readonly path: string;
  readonly entries: ReadonlyArray<WorkspaceFileTreeEntry>;
}

export interface WorkspaceFileReadResponse {
  readonly workspaceId: string;
  readonly path: string;
  readonly mediaType: string;
  readonly byteSize: number;
  readonly truncated: boolean;
  readonly content: string;
  readonly encoding: "utf8" | "base64";
}

export interface InlineDiffComment {
  readonly id: string;
  readonly filePath: string;
  readonly lineNumber: number;
  readonly text: string;
}

export interface FinOpsBudgetSettingsDto {
  readonly maxWorkCostUsd: number | null;
  readonly maxDailyCostUsd: number | null;
  readonly maxWorkTokens: number | null;
  readonly warningRatio: number;
  readonly updatedAt: string;
}

export const UpsertFinOpsBudgetInputSchema = Schema.Struct({
  maxWorkCostUsd: Schema.NullOr(Schema.Number),
  maxDailyCostUsd: Schema.NullOr(Schema.Number),
  maxWorkTokens: Schema.NullOr(Schema.Number),
  warningRatio: Schema.optional(Schema.Number),
});
export type UpsertFinOpsBudgetInput = typeof UpsertFinOpsBudgetInputSchema.Type;
