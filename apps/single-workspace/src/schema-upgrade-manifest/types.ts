import { createHash, randomBytes } from "node:crypto";
import type { ReportSidecarValidationPhase } from "@arbor/persistence-sqlite";

export type SchemaUpgradeMode = "fresh" | "copy" | "resume-copy";

export type SchemaUpgradeMaintenancePhase =
  | ReportSidecarValidationPhase
  | "schema-prefix-preview"
  | "primary-path-validation"
  | "writer-lock-path-validation"
  | "report-path-validation"
  | "report-database-validation"
  | "writer-lock-initialization"
  | "writer-lock-initialized-before-permit"
  | "writer-lock-acquisition"
  | "manifest-validation"
  | "p39-reservation-and-gate"
  | "p40-p55-continuation"
  | "p40-p57-continuation"
  | "p40-p58-continuation"
  | "version45-closed-readonly-no-op"
  | "version46-closed-readonly-no-op"
  | "version47-closed-readonly-no-op"
  | "version48-closed-readonly-no-op"
  | "version50-closed-readonly-no-op"
  | "version55-closed-readonly-no-op"
  | "version57-closed-readonly-no-op"
  | "version58-closed-readonly-no-op";

export interface SchemaUpgradeFileIdentity {
  readonly device: string;
  readonly fileId: string;
}

export interface SchemaUpgradePathIdentity {
  readonly canonicalPath: string;
  readonly file: SchemaUpgradeFileIdentity;
}

export interface SchemaUpgradeManifestHeader {
  readonly kind: "Created";
  readonly schema: "arbor-schema-upgrade-manifest/v1";
  readonly nonce: string;
  readonly mode: "fresh" | "copy";
  readonly target: SchemaUpgradePathIdentity;
  readonly source: SchemaUpgradePathIdentity | null;
  readonly sourceUserVersion: number | null;
  readonly sourceDigest: string | null;
  readonly backupCompleted: boolean;
  readonly initialUserVersion: number;
  readonly initialPrefixSignature: string;
  readonly initialSchemaSignature: string;
  readonly initialTargetDigest: string;
  readonly report: SchemaUpgradePathIdentity;
  readonly manifest: SchemaUpgradePathIdentity;
  readonly createdAt: string;
}

export interface SchemaUpgradeManifestEnvelope {
  readonly sequence: number;
  readonly previousHash: string | null;
  readonly record: Readonly<Record<string, unknown>>;
  readonly hash: string;
}

export interface SchemaUpgradeManifest {
  readonly filename: string;
  readonly identity: SchemaUpgradePathIdentity;
  readonly nonce: string;
  readonly header: SchemaUpgradeManifestHeader;
  readonly records: ReadonlyArray<SchemaUpgradeManifestEnvelope>;
}

export class SchemaUpgradeRefusal extends Error {
  readonly _tag = "SchemaUpgradeRefusal";

  constructor(
    message: string,
    readonly diagnostic?: {
      readonly phase: SchemaUpgradeMaintenancePhase;
      readonly code: string;
      readonly reasonCode?: string;
    },
  ) {
    super(message);
    this.name = "SchemaUpgradeRefusal";
  }
}

export const refuse = (message: string): never => {
  throw new SchemaUpgradeRefusal(message);
};

export const digestBytes = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

export const normalizePath = (path: string): string => {
  const normalized = path.replace(/^\\\\\?\\/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

export const newNonce = (): string => randomBytes(32).toString("hex");
