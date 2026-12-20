import { V43_BLOCKED_WORKEPISODE_MIGRATION } from "./blocked-workepisode-migration.js";
import { V53_CANONICAL_OWNERSHIP_CARVEOUTS_MIGRATION } from "./canonical-ownership-carveouts-migration.js";
import { V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION } from "./conversation-checkpoint-owner-migration.js";
import { V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION } from "./legacy-adoption-attention-migration.js";
import type { MigrationFile } from "./migrate.js";
import {
  V38_MIGRATIONS,
  V41_SUBMITTED_DECISION_BINDING_ATTENTION_MIGRATION,
} from "./migrations/v31-v39-and-v41.js";
import {
  V40_TOOL_OBSERVATION_REPLAY_MIGRATION,
  V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION,
  V54_NATIVE_PROCESS_MODE_NO_EFFECT_DENIAL_MIGRATION,
} from "./migrations/v40-v44-v54-observation-guards.js";
import { V58_WORKSPACE_PERMISSION_MODE_MIGRATION } from "./migrations/v58-workspace-permission-mode.js";
import { V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION } from "./migrations/v59-release-lineage-and-sealing.js";
import { V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION } from "./migrations/v60-semantic-cpu-and-dreaming.js";
import { V61_LONG_HORIZON_AUTONOMY_MIGRATION } from "./migrations/v61-long-horizon-autonomy.js";
import { V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION } from "./migrations/v62-unified-approvals-and-permission-rules.js";
import { V42_PROJECT_RESOURCE_SOURCE_MIGRATION } from "./project-resource-source-migration.js";
import { V45_RETRY_VERIFICATION_ORIGIN_MIGRATION } from "./retry-verification-origin-migration.js";
import { V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION } from "./sandbox-policy-and-grant-provenance-migration.js";
import { V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION } from "./sandbox-provider-unavailable-fact-migration.js";
import { V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION } from "./verification-evidence-snapshot-migration.js";
import { V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION } from "./verification-v2-consumer-reconciliation-migration.js";
import { V52_WORK_CONTRACT_REVISION_MIGRATION } from "./work-contract-revision-migration.js";
import { V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION } from "./workspace-sandbox-authorization-migration.js";

export * from "./migrations/v01-v10.js";
export * from "./migrations/v11-v20.js";
export * from "./migrations/v21-v30.js";
export * from "./migrations/v31-v39-and-v41.js";
export * from "./migrations/v40-v44-v54-observation-guards.js";

/** PP-W401 additive Session provenance migration. Historical rows remain NULL
 * and are never inferred into a Work frontier. */
export const V55_SESSION_CAUSAL_PROVENANCE_MIGRATION: MigrationFile = {
  id: 55,
  name: "session_causal_provenance",
  sql: `ALTER TABLE session_entries ADD COLUMN causal_binding_json TEXT;`,
  requiresUserVersion: 54,
} satisfies MigrationFile & { readonly requiresUserVersion: 54 };

/** DID 1.66 §8.3: semantic compatibility boundary for Linux V2 policy JSON.
 * Existing columns already carry tagged JSON; no old row, pending action or
 * policy receipt is rewritten. The transactional user_version advance makes
 * older binaries reject this database before they can misread new V2 writes. */
export const V56_LINUX_WORKSPACE_NETWORK_V2_MIGRATION = {
  id: 56,
  name: "linux_workspace_network_v2_compatibility_boundary",
  requiresUserVersion: 55,
  sql: "SELECT 1;",
} satisfies MigrationFile & { readonly requiresUserVersion: 55 };

export {
  V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION,
  V58_WORKSPACE_PERMISSION_MODE_MIGRATION,
  V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION,
  V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION,
  V61_LONG_HORIZON_AUTONOMY_MIGRATION,
  V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION,
};

/**
 * Schema 59 is the current runtime target. P39 remains an exact privileged
 * maintenance-only step and is deliberately absent from this registry; the
 * trusted offline coordinator applies it before this ordinary suffix.
 */
export const V43_MIGRATION = {
  id: V43_BLOCKED_WORKEPISODE_MIGRATION.migrationVersion,
  name: "blocked_workepisode_and_inbox_workspace_sequence",
  requiresUserVersion: 42,
  sql: V43_BLOCKED_WORKEPISODE_MIGRATION.sql,
} satisfies MigrationFile & { readonly requiresUserVersion: 42 };

export const CURRENT_SCHEMA_VERSION = 62 as const;
export const CURRENT_MIGRATIONS: ReadonlyArray<MigrationFile> = Object.freeze([
  ...V38_MIGRATIONS,
  V40_TOOL_OBSERVATION_REPLAY_MIGRATION,
  V41_SUBMITTED_DECISION_BINDING_ATTENTION_MIGRATION,
  V42_PROJECT_RESOURCE_SOURCE_MIGRATION,
  V43_MIGRATION,
  V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION,
  V45_RETRY_VERIFICATION_ORIGIN_MIGRATION,
  V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,
  V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,
  V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,
  V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,
  V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,
  V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION,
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
]);
export const CURRENT_MIGRATION_BASELINE = CURRENT_SCHEMA_VERSION;
