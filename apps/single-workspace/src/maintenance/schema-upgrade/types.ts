import type { DatabaseSync } from "node:sqlite";
import type {
  SchemaUpgradeMaintenancePhase,
  SchemaUpgradeMode,
  SchemaUpgradePathIdentity,
} from "../schema-upgrade-manifest.js";

export type MigrationBoundaryVersion =
  | 39
  | 40
  | 41
  | 42
  | 43
  | 44
  | 45
  | 46
  | 47
  | 48
  | 49
  | 50
  | 51
  | 52
  | 53
  | 54
  | 55
  | 56
  | 57
  | 58
  | 59
  | 60
  | 61
  | 62;

export type PostMaintenanceMigrationVersion = Exclude<
  MigrationBoundaryVersion,
  39
>;

export const POST_MAINTENANCE_VERSIONS: ReadonlyArray<PostMaintenanceMigrationVersion> =
  [
    40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58,
    59, 60, 61, 62,
  ];

export const SUPPORTED_SOURCE_VERSIONS: ReadonlyArray<number> = [
  36, 37, 38, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59,
  60, 61, 62,
];

export interface SchemaUpgradeArguments {
  readonly mode: SchemaUpgradeMode;
  readonly database: string;
  readonly sourceDatabase?: string;
  readonly p39ReportDatabase: string;
  readonly copyManifest: string;
}

export interface PreviewPrefix {
  readonly digest: string;
  readonly signature: string;
}

/** Immutable process-local preview material for the offline qualification
 * hooks. Reuse is accepted only when the live target matches one exact
 * version, logical digest, and schema signature in this template. */
export interface SchemaUpgradePreviewTemplate {
  readonly sourceVersion: number;
  readonly prefixes: ReadonlyMap<number, PreviewPrefix>;
  readonly p39Blocked: boolean;
  readonly sourceDigest: string;
}

export type PreviewPlan = SchemaUpgradePreviewTemplate;

/** Process-local fault point used only by the offline CLI qualification suite.
 * It is never populated by the command-line parser. */
export interface SchemaUpgradeTestHooks {
  readonly previewTemplate?: SchemaUpgradePreviewTemplate;
  readonly onPreviewTemplate?: (template: SchemaUpgradePreviewTemplate) => void;
  readonly beforeDatabaseTransaction?: (
    version: MigrationBoundaryVersion,
  ) => void;
  readonly afterDatabaseCommit?: (version: MigrationBoundaryVersion) => void;
  readonly afterLatestVersionNoOpVerification?: (evidence: {
    readonly userVersion: 62;
    readonly reopenedReadOnly: true;
  }) => void;
  readonly beforeMaintenancePermitAcquire?: () => void;
  readonly onMaintenanceFailure?: (
    phase: SchemaUpgradeMaintenancePhase,
    cause: unknown,
  ) => void;
}

export interface SchemaUpgradeDescriptorPinKat {
  readonly version: number;
  readonly requiresUserVersion: number;
  readonly sha256: string;
}

export interface SourceSnapshot {
  readonly path: string;
  readonly identity: SchemaUpgradePathIdentity;
  readonly version: number;
  readonly digest: string;
}

export interface ValidatedPathSet {
  readonly targetPath: string;
  readonly reportPath: string;
  readonly manifestPath: string;
  readonly sourceIdentity: SchemaUpgradePathIdentity | null;
}

export interface CreatedTargetContext {
  readonly target: SchemaUpgradePathIdentity;
  readonly report: SchemaUpgradePathIdentity;
  readonly lock: SchemaUpgradePathIdentity;
  readonly manifestPath: string;
  readonly source: SchemaUpgradePathIdentity | null;
  readonly sourceVersion: number | null;
  readonly sourceDigest: string | null;
}

export interface PendingStepState {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly step: string;
  readonly descriptorHashes: ReadonlyArray<string>;
  readonly expectedPostDigest: string;
  readonly expectedPrefixSignature: string;
}

export interface ManifestStepState {
  readonly version: number;
  readonly lastDigest: string;
  readonly lastPrefixSignature: string;
  readonly isolated: boolean;
  readonly pending?: PendingStepState;
  readonly committedSteps: ReadonlyArray<string>;
}

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
};

export const readVersionWithOpenSource = (database: DatabaseSync): number =>
  Number(
    (database.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
  );
