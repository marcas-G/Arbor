import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type MigrationFile,
  V39_MAINTENANCE_MIGRATION_MANIFEST,
  V39_MAINTENANCE_MIGRATIONS,
  V40_TOOL_OBSERVATION_REPLAY_MIGRATION,
  V41_SUBMITTED_DECISION_BINDING_ATTENTION_MIGRATION,
  V42_PROJECT_RESOURCE_SOURCE_MIGRATION,
  V43_MIGRATION,
  V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION,
  V45_RETRY_VERIFICATION_ORIGIN_MIGRATION,
  V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,
  V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,
  V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,
  V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_FINGERPRINT,
  V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,
  V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_FINGERPRINT,
  V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,
  V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_FINGERPRINT,
  V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION,
  V52_WORK_CONTRACT_REVISION_FINGERPRINT,
  V52_WORK_CONTRACT_REVISION_MIGRATION,
  V53_CANONICAL_OWNERSHIP_CARVEOUTS_MIGRATION,
  V54_NATIVE_PROCESS_MODE_NO_EFFECT_DENIAL_MIGRATION,
  V55_SESSION_CAUSAL_PROVENANCE_MIGRATION,
  V56_LINUX_WORKSPACE_NETWORK_V2_MIGRATION,
  V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION,
  V58_WORKSPACE_PERMISSION_MODE_MIGRATION,
  V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION,
  V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION,
  V61_LONG_HORIZON_AUTONOMY_MIGRATION,
  V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION,
} from "@arbor/persistence-sqlite";
import { canonicalWorkContractJson, sha256Hex } from "@arbor/ports";
import { SchemaUpgradeRefusal } from "../schema-upgrade-manifest.js";
import {
  PINNED_DESCRIPTOR_HASHES,
  PINNED_SCHEMA_45_BACKFILL_SOURCE_SHA256,
  PINNED_SCHEMA_46_PREFLIGHT_SOURCE_SHA256,
  PINNED_SCHEMA_51_MIGRATION_SOURCE_SHA256,
  PINNED_SCHEMA_52_MIGRATION_SOURCE_SHA256,
} from "../schema-upgrade-pins.js";

export const pinnedDescriptorHash = (version: number): string =>
  PINNED_DESCRIPTOR_HASHES[version] ??
  (() => {
    throw new SchemaUpgradeRefusal(
      `migration ${version} has no accepted SHA-256 pin`,
    );
  })();

export const migrationDescriptorByVersion = (
  version: number,
): MigrationFile | undefined => {
  switch (version) {
    case 40:
      return {
        ...V40_TOOL_OBSERVATION_REPLAY_MIGRATION,
        requiresUserVersion: 39,
      };
    case 41:
      return {
        ...V41_SUBMITTED_DECISION_BINDING_ATTENTION_MIGRATION,
        requiresUserVersion: 40,
      };
    case 42:
      return {
        ...V42_PROJECT_RESOURCE_SOURCE_MIGRATION,
        requiresUserVersion: 41,
      };
    case 43:
      return V43_MIGRATION;
    case 44:
      return V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION;
    case 45:
      return V45_RETRY_VERIFICATION_ORIGIN_MIGRATION;
    case 46:
      return V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION;
    case 47:
      return {
        ...V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,
        requiresUserVersion: 46,
      };
    case 48:
      return {
        ...V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,
        requiresUserVersion: 47,
      };
    case 49:
      return V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION;
    case 50:
      return V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION;
    case 51:
      return V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION;
    case 52:
      return V52_WORK_CONTRACT_REVISION_MIGRATION;
    case 53:
      return V53_CANONICAL_OWNERSHIP_CARVEOUTS_MIGRATION;
    case 54:
      return V54_NATIVE_PROCESS_MODE_NO_EFFECT_DENIAL_MIGRATION;
    case 55:
      return V55_SESSION_CAUSAL_PROVENANCE_MIGRATION;
    case 56:
      return V56_LINUX_WORKSPACE_NETWORK_V2_MIGRATION;
    case 57:
      return V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION;
    case 58:
      return V58_WORKSPACE_PERMISSION_MODE_MIGRATION;
    case 59:
      return V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION;
    case 60:
      return V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION;
    case 61:
      return V61_LONG_HORIZON_AUTONOMY_MIGRATION;
    case 62:
      return V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION;
    default:
      return undefined;
  }
};

const verifyPinnedSourceFileHash = (
  relativePath: string,
  expectedHash: string,
  errorMessage: string,
  normalizeLineEndings = false,
): string => {
  const sourcePath = resolve(process.cwd(), relativePath);
  const raw = readFileSync(sourcePath, "utf8");
  const sourceHash = sha256Hex(
    normalizeLineEndings ? raw.replace(/\r\n/gu, "\n") : raw,
  );
  if (sourceHash !== expectedHash) {
    throw new SchemaUpgradeRefusal(errorMessage);
  }
  return sourceHash;
};

const verifyDescriptorFingerprint = (
  descriptor: MigrationFile,
  hashInput: string,
  acceptedFingerprint: string,
  errorMessage: string,
): void => {
  const actualFingerprint = sha256Hex(
    `${descriptor.requiresUserVersion}\n${descriptor.name}\n${hashInput}`,
  );
  if (actualFingerprint !== acceptedFingerprint) {
    throw new SchemaUpgradeRefusal(errorMessage);
  }
};

export const validateDescriptorPin = (version: number): void => {
  if (version >= 37 && version <= 39) {
    const maintenanceDescriptor = V39_MAINTENANCE_MIGRATIONS.find(
      ({ id }) => id === version,
    );
    if (
      maintenanceDescriptor === undefined ||
      sha256Hex(maintenanceDescriptor.sql) !==
        PINNED_DESCRIPTOR_HASHES[version] ||
      V39_MAINTENANCE_MIGRATION_MANIFEST[version]?.sha256 !==
        PINNED_DESCRIPTOR_HASHES[version]
    )
      throw new SchemaUpgradeRefusal(
        `P39 descriptor ${version} differs from the accepted offline plan pin`,
      );
    return;
  }
  const descriptor = migrationDescriptorByVersion(version);
  if (descriptor === undefined)
    throw new SchemaUpgradeRefusal(
      `no standalone descriptor for migration ${version}`,
    );
  const sqlHash = sha256Hex(descriptor.sql);
  let actualHash = sqlHash;
  if (version === 45) {
    const sourceHash = verifyPinnedSourceFileHash(
      "apps/single-workspace/src/retry-verification-origin-backfill.ts",
      PINNED_SCHEMA_45_BACKFILL_SOURCE_SHA256,
      "P45 typed backfill implementation differs from its accepted offline pin",
    );
    actualHash = sha256Hex(`${actualHash}\n${sourceHash}`);
  }
  if (version === 49 || version === 50) {
    verifyDescriptorFingerprint(
      descriptor,
      actualHash,
      version === 49
        ? V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_FINGERPRINT
        : V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_FINGERPRINT,
      `migration ${version} descriptor fingerprint differs from the accepted storage contract`,
    );
  }
  if (version === 46) {
    const sourceHash = verifyPinnedSourceFileHash(
      "adapters/persistence-sqlite/src/verification-evidence-snapshot-migration.ts",
      PINNED_SCHEMA_46_PREFLIGHT_SOURCE_SHA256,
      "P46 strict preflight implementation differs from the pinned offline plan",
    );
    actualHash = sha256Hex(`${actualHash}\n${sourceHash}`);
  }
  if (version === 51) {
    const sourceHash = verifyPinnedSourceFileHash(
      "adapters/persistence-sqlite/src/verification-v2-consumer-reconciliation-migration.ts",
      PINNED_SCHEMA_51_MIGRATION_SOURCE_SHA256,
      "P51 activation high-water implementation differs from the accepted offline pin",
      true,
    );
    actualHash = sha256Hex(`${sqlHash}\n${sourceHash}`);
    verifyDescriptorFingerprint(
      descriptor,
      sqlHash,
      V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_FINGERPRINT,
      "P51 descriptor fingerprint differs from the accepted storage contract",
    );
  }
  if (version === 52) {
    const sourceHash = verifyPinnedSourceFileHash(
      "adapters/persistence-sqlite/src/work-contract-revision-migration.ts",
      PINNED_SCHEMA_52_MIGRATION_SOURCE_SHA256,
      "P52 Work revision backfill implementation differs from its accepted offline pin",
      true,
    );
    actualHash = sha256Hex(`${sqlHash}\n${sourceHash}`);
    verifyDescriptorFingerprint(
      descriptor,
      sqlHash,
      V52_WORK_CONTRACT_REVISION_FINGERPRINT,
      "P52 descriptor fingerprint differs from the accepted storage contract",
    );
  }
  if (actualHash !== PINNED_DESCRIPTOR_HASHES[version])
    throw new SchemaUpgradeRefusal(
      `migration ${version} SQL differs from the accepted offline plan pin`,
    );
};

export const validateWorkContractRevisionState = (filename: string): void => {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    const triggers = database
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN
          ('work_contract_revisions_no_update','work_contract_revisions_no_delete')
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    if (
      triggers.map(({ name }) => name).join(",") !==
      "work_contract_revisions_no_delete,work_contract_revisions_no_update"
    ) {
      throw new SchemaUpgradeRefusal(
        "P52 append-only Work contract revision guards are incomplete",
      );
    }
    const revisions = database
      .prepare(
        `SELECT work_id, work_revision, contract_json, contract_sha256,
                record_kind
           FROM work_contract_revisions ORDER BY work_id, work_revision`,
      )
      .all() as unknown as Array<{
      readonly work_id: string;
      readonly work_revision: number;
      readonly contract_json: string;
      readonly contract_sha256: string;
      readonly record_kind: string;
    }>;
    const allowedKinds = new Set([
      "Initial",
      "DirectionGuidance",
      "ContractAmendment",
      "LegacyCurrentSnapshot",
    ]);
    for (const revision of revisions) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(revision.contract_json);
      } catch {
        throw new SchemaUpgradeRefusal(
          "P52 Work contract revision contains invalid JSON",
        );
      }
      const canonical = canonicalWorkContractJson(parsed as never);
      if (
        canonical !== revision.contract_json ||
        sha256Hex(canonical) !== revision.contract_sha256 ||
        !allowedKinds.has(revision.record_kind)
      ) {
        throw new SchemaUpgradeRefusal(
          "P52 Work contract revision canonical digest or kind is invalid",
        );
      }
    }
    const current = database
      .prepare(
        `SELECT w.work_id, w.revision, w.objective, w.why, w.constraints,
                w.completion_expectation, w.verification_mission,
                r.contract_json
           FROM works AS w
           LEFT JOIN work_contract_revisions AS r
             ON r.work_id = w.work_id AND r.work_revision = w.revision
          ORDER BY w.work_id`,
      )
      .all() as unknown as Array<{
      readonly work_id: string;
      readonly revision: number;
      readonly objective: string;
      readonly why: string;
      readonly constraints: string;
      readonly completion_expectation: string;
      readonly verification_mission: string;
      readonly contract_json: string | null;
    }>;
    for (const row of current) {
      if (row.contract_json === null) {
        throw new SchemaUpgradeRefusal(
          "P52 current Work revision has no immutable contract snapshot",
        );
      }
      const currentContract = canonicalWorkContractJson({
        objective: row.objective,
        why: row.why,
        constraints: JSON.parse(row.constraints),
        completionExpectation: row.completion_expectation,
        verificationMission: JSON.parse(row.verification_mission),
      });
      if (currentContract !== row.contract_json) {
        throw new SchemaUpgradeRefusal(
          "P52 current Work row differs from its immutable revision snapshot",
        );
      }
    }
  } finally {
    database.close();
  }
};
