export {
  appendSchemaUpgradeRecord,
  createSchemaUpgradeManifest,
  readSchemaUpgradeManifest,
  writeFullyAndSync,
} from "./schema-upgrade-manifest/manifest-log.js";
export {
  assertDistinctPaths,
  canonicalExistingPath,
  canonicalNewPath,
  existingPathIdentity,
  reserveNewFile,
  sameIdentity,
} from "./schema-upgrade-manifest/path-identity.js";
export { verifyMaintenanceReportEvidence as verifyP39ReportEvidence } from "./schema-upgrade-manifest/report-evidence.js";
export {
  descriptorHashesThrough,
  logicalSqliteDigest,
  prefixSignature,
  prefixSignatureForDigest,
  readUserVersion,
  sqliteSchemaSignature,
} from "./schema-upgrade-manifest/sqlite-digest.js";
export {
  newNonce,
  type SchemaUpgradeFileIdentity,
  type SchemaUpgradeMaintenancePhase,
  type SchemaUpgradeManifest,
  type SchemaUpgradeManifestEnvelope,
  type SchemaUpgradeManifestHeader,
  type SchemaUpgradeMode,
  type SchemaUpgradePathIdentity,
  SchemaUpgradeRefusal,
} from "./schema-upgrade-manifest/types.js";
