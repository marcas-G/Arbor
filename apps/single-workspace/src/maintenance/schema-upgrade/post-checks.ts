import { DatabaseSync } from "node:sqlite";
import type { runV39SqliteMaintenanceWithPermit } from "@arbor/persistence-sqlite";
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import {
  descriptorHashesThrough,
  existingPathIdentity,
  logicalSqliteDigest,
  prefixSignatureForDigest,
  type SchemaUpgradeManifest,
  SchemaUpgradeRefusal,
  sameIdentity,
  sqliteSchemaSignature,
  verifyP39ReportEvidence,
} from "../schema-upgrade-manifest.js";
import { PINNED_SCHEMA62_SIGNATURE } from "../schema-upgrade-pins.js";
import { validateWorkContractRevisionState } from "./descriptors.js";
import { manifestStepState } from "./manifest-state.js";
import { assertSourceUnchanged } from "./paths-and-source.js";
import type { SchemaUpgradeTestHooks, SourceSnapshot } from "./types.js";

type PrimarySqlClient = Parameters<
  Parameters<typeof runV39SqliteMaintenanceWithPermit>[1]
>[0];

export const verifyFinalSchema62Invariants = (
  primary: PrimarySqlClient,
  manifest: SchemaUpgradeManifest,
  targetPath: string,
  source?: SourceSnapshot,
) =>
  Effect.gen(function* () {
    const finalVersion = Number(
      (yield* primary.unsafe<{ user_version: number }>(
        "PRAGMA user_version",
      ))[0]?.user_version,
    );
    if (finalVersion !== 62)
      throw new SchemaUpgradeRefusal(
        `schema upgrade ended at ${finalVersion}, expected 62`,
      );
    validateWorkContractRevisionState(targetPath);
    const violations = yield* primary.unsafe("PRAGMA foreign_key_check");
    if (violations.length > 0)
      throw new SchemaUpgradeRefusal(
        "schema version 62 failed foreign_key_check",
      );
    const permissionRuleColumns = yield* primary.unsafe<{ name: string }>(
      "PRAGMA table_info(workspace_permission_rules)",
    );
    const approvalColumns = yield* primary.unsafe<{ name: string }>(
      "PRAGMA table_info(action_approvals)",
    );
    const domainPendingIdx = yield* primary.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='index'
         AND name = 'action_approvals_domain_pending_unique'`,
    );
    const requiredRuleCols = [
      "rule_kind",
      "match_mode",
      "target_pattern",
      "expires_at",
    ];
    const requiredApprovalCols = [
      "approval_kind",
      "target_domain",
      "target_metadata_json",
    ];
    if (
      requiredRuleCols.some(
        (col) => !permissionRuleColumns.some(({ name }) => name === col),
      ) ||
      requiredApprovalCols.some(
        (col) => !approvalColumns.some(({ name }) => name === col),
      ) ||
      domainPendingIdx.length !== 1
    ) {
      throw new SchemaUpgradeRefusal(
        "schema 62 unified approvals or workspace permission rule columns/indexes are incomplete",
      );
    }
    const semanticCpuTables = yield* primary.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
         'cpu_runs',
         'cpu_packets',
         'cpu_instruction_intents',
         'cpu_registers',
         'cpu_working_notes',
         'cpu_blob_pins',
         'cpu_irq_queue',
         'cpu_warm_sessions',
         'workspace_dream_runs')`,
    );
    if (semanticCpuTables.length !== 9) {
      throw new SchemaUpgradeRefusal(
        "schema 61 Semantic-CPU and Dreaming tables are incomplete",
      );
    }
    const reconciliationTables = yield* primary.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
         'verification_conclusion_v2_activation_highwaters',
         'verification_signal_reconciliations',
         'verification_signal_reconciliation_attention_facts',
         'verification_signal_reconciliation_attention_queue',
         'verification_signal_reconciliation_attention_rows')`,
    );
    const activationHighwaters = yield* primary.unsafe<{
      project_id: string;
      max_event_sequence: number;
      captured_at: string;
      fact_digest: string;
    }>(
      `SELECT project_id, max_event_sequence, captured_at, fact_digest
         FROM verification_conclusion_v2_activation_highwaters
        ORDER BY project_id`,
    );
    const reconciliationProjectCount = Number(
      (yield* primary.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM projects",
      ))[0]?.count ?? 0,
    );
    if (
      reconciliationTables.length !== 5 ||
      activationHighwaters.length > reconciliationProjectCount ||
      activationHighwaters.some(
        (row) =>
          row.fact_digest !==
          sha256Hex(
            `f18-v2-activation-highwater-v1\0${row.project_id}\0${Number(row.max_event_sequence)}\0${row.captured_at}`,
          ),
      )
    ) {
      throw new SchemaUpgradeRefusal(
        "schema 52 F18 activation high-waters or durable stores failed validation",
      );
    }
    const projectColumns = yield* primary.unsafe<{
      name: string;
      notnull: number;
    }>("PRAGMA table_info(projects)");
    if (
      !projectColumns.some(
        ({ name, notnull }) =>
          name === "resource_source_json" && Number(notnull) === 1,
      )
    ) {
      throw new SchemaUpgradeRefusal(
        "P42 resource_source_json NOT NULL contract is missing",
      );
    }
    const legacyUnknown = yield* primary.unsafe<{ count: number }>(
      'SELECT COUNT(*) AS count FROM projects WHERE resource_source_json = \'{"_tag":"LegacyUnknown"}\'',
    );
    const projectCount = yield* primary.unsafe<{ count: number }>(
      "SELECT COUNT(*) AS count FROM projects",
    );
    if (Number(legacyUnknown[0]?.count) !== Number(projectCount[0]?.count)) {
      throw new SchemaUpgradeRefusal(
        "P42 did not explicitly attribute every project as LegacyUnknown",
      );
    }
    const blockerAndSequenceTables = yield* primary.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table'
         AND name IN ('work_blockers','inbox_workspace_sequences')`,
    );
    if (blockerAndSequenceTables.length !== 2)
      throw new SchemaUpgradeRefusal("P43 tables are incomplete");
    const observationGuards = yield* primary.unsafe<{
      name: string;
      sql: string;
    }>(
      `SELECT name,sql FROM sqlite_master WHERE type='trigger'
         AND name IN ('tool_invocations_observation_insert_guard',
                      'tool_invocations_observation_update_guard')`,
    );
    if (
      observationGuards.length !== 2 ||
      observationGuards.some(({ sql }) => !sql.includes("ApprovalRejected"))
    )
      throw new SchemaUpgradeRefusal(
        "P44 ApprovalRejected observation guards are missing",
      );
    const finalDigest = logicalSqliteDigest(targetPath);
    if (finalDigest.length !== 64)
      throw new SchemaUpgradeRefusal("version 62 logical digest is invalid");
    if (source !== undefined) assertSourceUnchanged(source);
    if (finalVersion === 62 && manifestStepState(manifest).version < 62) {
      throw new SchemaUpgradeRefusal(
        "version 62 target lacks its final committed provenance record",
      );
    }
  });

const verifyNoOpBaseTablesAndGuards = (readOnly: DatabaseSync): void => {
  const violations = readOnly.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target failed foreign_key_check",
    );
  }
  const projectColumns = readOnly
    .prepare("PRAGMA table_info(projects)")
    .all() as Array<{ name: string; notnull: number }>;
  if (
    !projectColumns.some(
      ({ name, notnull }) =>
        name === "resource_source_json" && Number(notnull) === 1,
    )
  ) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks required resource provenance",
    );
  }
  const legacyUnknown = Number(
    (
      readOnly
        .prepare(
          `SELECT COUNT(*) AS count FROM projects WHERE resource_source_json = '{"_tag":"LegacyUnknown"}'`,
        )
        .get() as { count: number }
    ).count,
  );
  const projects = Number(
    (
      readOnly.prepare("SELECT COUNT(*) AS count FROM projects").get() as {
        count: number;
      }
    ).count,
  );
  if (legacyUnknown !== projects) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks complete legacy provenance attribution",
    );
  }
  const blockerTables = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table'
         AND name IN ('work_blockers','inbox_workspace_sequences')`,
    )
    .all();
  if (blockerTables.length !== 2)
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks the P43 tables",
    );
  const observationGuards = readOnly
    .prepare(
      `SELECT name,sql FROM sqlite_master WHERE type='trigger'
         AND name IN ('tool_invocations_observation_insert_guard',
                      'tool_invocations_observation_update_guard')`,
    )
    .all() as Array<{ name: string; sql: string }>;
  if (
    observationGuards.length !== 2 ||
    observationGuards.some(({ sql }) => !sql.includes("ApprovalRejected"))
  )
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks P44 ApprovalRejected observation guards",
    );
  const retryOriginTables = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table'
         AND name IN ('retry_verification_origins',
                      'retry_verification_legacy_dispositions')`,
    )
    .all();
  const inboxColumns = readOnly
    .prepare("PRAGMA table_info(inbox_entries)")
    .all() as Array<{ name: string }>;
  if (
    retryOriginTables.length !== 2 ||
    !inboxColumns.some(({ name }) => name === "revision") ||
    !inboxColumns.some(({ name }) => name === "updated_at")
  ) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks P45 origin/disposition/Inbox schema",
    );
  }
  const verificationColumns = readOnly
    .prepare("PRAGMA table_info(verifications)")
    .all() as Array<{ name: string }>;
  const snapshotGuards = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='trigger'
         AND name IN ('verifications_snapshot_shape_insert',
                      'verifications_snapshot_shape_update')`,
    )
    .all();
  if (
    !verificationColumns.some(({ name }) => name === "criteria_results") ||
    !verificationColumns.some(({ name }) => name === "snapshot_status") ||
    snapshotGuards.length !== 2
  ) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks verification snapshot schema and guards",
    );
  }
};

const verifyNoOpLegacyAdoptionAndCheckpointSchema = (
  readOnly: DatabaseSync,
): void => {
  const sortedNames = (values: Array<{ name: string }>) =>
    values.map(({ name }) => name).sort();
  const legacyAdoptionTables = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
         'legacy_adoption_attention_facts',
         'legacy_adoption_attention_resolution_facts',
         'legacy_adoption_attention_rows')`,
    )
    .all();
  const legacyAdoptionFactColumns = readOnly
    .prepare("PRAGMA table_info(legacy_adoption_attention_facts)")
    .all() as Array<{ name: string }>;
  const legacyAdoptionResolutionColumns = readOnly
    .prepare("PRAGMA table_info(legacy_adoption_attention_resolution_facts)")
    .all() as Array<{ name: string }>;
  const legacyAdoptionMarkerColumns = readOnly
    .prepare("PRAGMA table_info(legacy_adoption_attention_rows)")
    .all() as Array<{ name: string }>;
  const legacyAdoptionTriggers = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (
         'legacy_adoption_attention_facts_immutable_update',
         'legacy_adoption_attention_facts_immutable_delete',
         'legacy_adoption_attention_resolution_facts_immutable_update',
         'legacy_adoption_attention_resolution_facts_immutable_delete')`,
    )
    .all();
  if (
    legacyAdoptionTables.length !== 3 ||
    legacyAdoptionTriggers.length !== 4 ||
    sortedNames(legacyAdoptionFactColumns).join(",") !==
      "attention_fact_id,event_id,evidence_sha256,execution_id,failure_code,first_detected_at,logical_step_no,project_id,provider_turn_id,repair_attempt,workspace_id" ||
    sortedNames(legacyAdoptionResolutionColumns).join(",") !==
      "action_disposition_summary_json,action_disposition_summary_sha256,attention_fact_id,event_id,execution_id,original_evidence_sha256,project_id,resolution_code,resolution_evidence_sha256,resolution_fact_id,resolved_at,provider_turn_id,workspace_id"
        .split(",")
        .sort()
        .join(",") ||
    sortedNames(legacyAdoptionMarkerColumns).join(",") !==
      "attention_fact_id,project_id,workspace_id"
  ) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op target lacks exact P47 relations, constraints, or immutability guards",
    );
  }
  const checkpointOwnerTables = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table'
         AND name = 'conversation_checkpoint_owners'`,
    )
    .all();
  const checkpointOwnerColumns = readOnly
    .prepare("PRAGMA table_info(conversation_checkpoint_owners)")
    .all() as Array<{ name: string }>;
  const conversationOrderIndex = readOnly
    .prepare("PRAGMA index_info(idx_human_messages_conversation_order)")
    .all() as Array<{ name: string | null }>;
  if (
    checkpointOwnerTables.length !== 1 ||
    sortedNames(checkpointOwnerColumns).join(",") !==
      "binding_fingerprint,checkpoint_kind,checkpoint_ref,context_epoch,covered_through_created_at,covered_through_message_id,producer_execution_id,producer_provider_turn_id,root_workspace_id,source_manifest_json,updated_at" ||
    conversationOrderIndex.map(({ name }) => name).join(",") !==
      "root_workspace_id,created_at,message_id"
  ) {
    throw new SchemaUpgradeRefusal(
      `version 50 no-op target lacks exact AH19 owner schema/order index (tables=${checkpointOwnerTables.length}, columns=${sortedNames(checkpointOwnerColumns).join(",")}, order=${conversationOrderIndex.map(({ name }) => name).join(",")})`,
    );
  }
};

const verifyNoOpVerificationReconciliationSchema = (
  readOnly: DatabaseSync,
): void => {
  const reconciliationTables = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
         'verification_conclusion_v2_activation_highwaters',
         'verification_signal_reconciliations',
         'verification_signal_reconciliation_attention_facts',
         'verification_signal_reconciliation_attention_queue',
         'verification_signal_reconciliation_attention_rows')`,
    )
    .all();
  const highwaters = readOnly
    .prepare(
      `SELECT project_id, max_event_sequence, captured_at, fact_digest
         FROM verification_conclusion_v2_activation_highwaters
        ORDER BY project_id`,
    )
    .all() as Array<{
    project_id: string;
    max_event_sequence: number;
    captured_at: string;
    fact_digest: string;
  }>;
  const projectCount = Number(
    (
      readOnly.prepare("SELECT COUNT(*) AS count FROM projects").get() as {
        count: number;
      }
    ).count,
  );
  const immutableGuards = readOnly
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (
         'verification_v2_activation_highwater_no_update',
         'verification_v2_activation_highwater_no_delete',
         'verification_signal_reconciliation_identity_immutable',
         'verification_signal_reconciliation_no_delete',
         'verification_reconciliation_attention_fact_no_update',
         'verification_reconciliation_attention_fact_no_delete',
         'verification_reconciliation_attention_queue_identity_immutable',
         'verification_reconciliation_attention_queue_no_delete')`,
    )
    .all();
  if (
    reconciliationTables.length !== 5 ||
    highwaters.length > projectCount ||
    immutableGuards.length !== 8 ||
    highwaters.some(
      (row) =>
        row.fact_digest !==
        sha256Hex(
          `f18-v2-activation-highwater-v1\0${row.project_id}\0${Number(row.max_event_sequence)}\0${row.captured_at}`,
        ),
    )
  ) {
    throw new SchemaUpgradeRefusal(
      "version 52 no-op target lacks exact F18 stores, activation high-waters, or immutability guards",
    );
  }
};

export const verifyReadOnlyNoOpTarget = async (
  prepared: SchemaUpgradeManifest | undefined,
  targetPath: string,
  reportPath: string,
  hooks: SchemaUpgradeTestHooks,
  source?: SourceSnapshot,
): Promise<void> => {
  if (prepared === undefined) {
    throw new SchemaUpgradeRefusal(
      "version 50 no-op has no validated provenance manifest",
    );
  }
  const expectedIdentity = prepared.header.target;
  if (!sameIdentity(existingPathIdentity(targetPath), expectedIdentity)) {
    throw new SchemaUpgradeRefusal(
      "version 50 target identity changed after its primary connection closed",
    );
  }
  const expectedReportIdentity = prepared.header.report;
  if (!sameIdentity(existingPathIdentity(reportPath), expectedReportIdentity)) {
    throw new SchemaUpgradeRefusal(
      "version 50 report identity differs from the manifest",
    );
  }
  verifyP39ReportEvidence(reportPath, expectedReportIdentity);
  if (source !== undefined) assertSourceUnchanged(source);
  const state = manifestStepState(prepared);
  const readOnly = new DatabaseSync(targetPath, {
    readOnly: true,
    enableForeignKeyConstraints: false,
  });
  let version: number;
  try {
    readOnly.exec("PRAGMA query_only = ON");
    version = Number(
      (
        readOnly.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }
      ).user_version,
    );
    verifyNoOpBaseTablesAndGuards(readOnly);
    verifyNoOpLegacyAdoptionAndCheckpointSchema(readOnly);
    if (version >= 51) {
      verifyNoOpVerificationReconciliationSchema(readOnly);
    }
  } finally {
    readOnly.close();
  }
  if (version >= 52) {
    validateWorkContractRevisionState(targetPath);
  }
  const digest = logicalSqliteDigest(targetPath);
  const expectedVersion = 62;
  const expectedSignature = PINNED_SCHEMA62_SIGNATURE;
  const signature = prefixSignatureForDigest(
    expectedVersion,
    descriptorHashesThrough(expectedVersion),
    digest,
  );
  if (
    version !== 62 ||
    state.version !== expectedVersion ||
    state.pending !== undefined ||
    state.isolated ||
    digest !== state.lastDigest ||
    signature !== state.lastPrefixSignature ||
    sqliteSchemaSignature(targetPath) !== expectedSignature
  ) {
    throw new SchemaUpgradeRefusal(
      `read-only reopened target is not the exact committed version ${expectedVersion} manifest head (observedVersion=${version}, manifestVersion=${state.version}, pending=${state.pending === undefined ? "none" : state.pending.step}, isolated=${String(state.isolated)}, digestMatch=${String(digest === state.lastDigest)}, prefixMatch=${String(signature === state.lastPrefixSignature)}, schemaSignature=${sqliteSchemaSignature(targetPath)})`,
    );
  }
  hooks.afterLatestVersionNoOpVerification?.({
    userVersion: 62,
    reopenedReadOnly: true,
  });
};
