import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const source = (path: string) => readFileSync(join(root, path), "utf8");

describe("MAC-P4 final active-runtime convergence", () => {
  it("keeps legacy directive handlers outside active composition", () => {
    const composition = source("apps/single-workspace/src/composition.ts");
    const production = source("apps/single-workspace/src/production.ts");
    for (const activeSource of [composition, production]) {
      expect(activeSource).not.toContain("legacy-directive-handlers");
      expect(activeSource).not.toContain("legacy-governance-directive-handler");
      expect(activeSource).not.toContain("LegacyLegacyDirectiveHandlers");
    }
  });

  it("does not register the replay-only Specialist handler for new turns", () => {
    const actions = source(
      "apps/single-workspace/src/runtime/control-actions.ts",
    );
    const factory = actions.slice(
      actions.indexOf("export const makeSingleWorkspaceControlActionHandlers"),
    );
    expect(factory).not.toContain("spawnSpecialistHandler");
    expect(factory).not.toContain('action: "SpawnSpecialist"');
  });

  it("switches current production to one physical approval ledger", () => {
    const migrations = source("adapters/persistence-sqlite/src/migrations.ts");
    const approvalMigrations = source(
      "adapters/persistence-sqlite/src/migrations/v31-v39-and-v41.ts",
    );
    const composition = source("apps/single-workspace/src/composition.ts");
    const production = source("apps/single-workspace/src/production.ts");
    expect(approvalMigrations).toContain("CREATE TABLE action_approvals");
    expect(approvalMigrations).toContain("DROP TABLE invocation_approvals");
    expect(approvalMigrations).toContain("DROP TABLE control_action_approvals");
    expect(approvalMigrations).toContain("binding_proven");
    expect(approvalMigrations).toMatch(
      /export const V37_MIGRATIONS:[\s\S]*?id: 37,[\s\S]*?export const V38_MIGRATIONS:[\s\S]*?\.\.\.V37_MIGRATIONS,[\s\S]*?id: V38_EXECUTABLE_APPROVAL_MIGRATION\.migrationVersion/,
    );
    expect(
      source(
        "adapters/persistence-sqlite/src/executable-approval-migration.ts",
      ),
    ).toContain("migrationVersion: 38");
    expect(migrations).toContain(
      "export const CURRENT_SCHEMA_VERSION = 59 as const;",
    );
    expect(migrations).toMatch(
      /export const CURRENT_MIGRATIONS:[\s\S]*?\.\.\.V38_MIGRATIONS,[\s\S]*?V40_TOOL_OBSERVATION_REPLAY_MIGRATION,[\s\S]*?V41_SUBMITTED_DECISION_BINDING_ATTENTION_MIGRATION,[\s\S]*?V42_PROJECT_RESOURCE_SOURCE_MIGRATION,[\s\S]*?V43_MIGRATION,[\s\S]*?V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION,[\s\S]*?V45_RETRY_VERIFICATION_ORIGIN_MIGRATION,[\s\S]*?V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,[\s\S]*?V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,[\s\S]*?V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,[\s\S]*?V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,[\s\S]*?V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,[\s\S]*?V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION,[\s\S]*?V52_WORK_CONTRACT_REVISION_MIGRATION/,
    );
    expect(approvalMigrations).toContain(
      "export const V39_MAINTENANCE_MIGRATIONS:",
    );
    const currentRegistryStart = migrations.indexOf(
      "export const CURRENT_MIGRATIONS:",
    );
    expect(currentRegistryStart).toBeGreaterThanOrEqual(0);
    const currentRegistryEnd = migrations.indexOf(
      "export const CURRENT_MIGRATION_BASELINE",
      currentRegistryStart,
    );
    const currentRegistry = migrations.slice(
      currentRegistryStart,
      currentRegistryEnd,
    );
    expect(currentRegistry).toContain("...V38_MIGRATIONS");
    expect(currentRegistry).toContain("V40_TOOL_OBSERVATION_REPLAY_MIGRATION");
    expect(currentRegistry).toContain(
      "V41_SUBMITTED_DECISION_BINDING_ATTENTION_MIGRATION",
    );
    expect(currentRegistry).toContain("V42_PROJECT_RESOURCE_SOURCE_MIGRATION");
    expect(currentRegistry).toContain("V52_WORK_CONTRACT_REVISION_MIGRATION");
    expect(currentRegistry).toContain("V43_MIGRATION");
    expect(currentRegistry).toContain(
      "V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION",
    );
    expect(currentRegistry).toContain(
      "V45_RETRY_VERIFICATION_ORIGIN_MIGRATION",
    );
    expect(currentRegistry).toContain(
      "V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION",
    );
    expect(currentRegistry).toContain(
      "V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION",
    );
    expect(currentRegistry).toContain(
      "V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION",
    );
    expect(currentRegistry).not.toContain("V39_RECONCILIATION_MIGRATION");
    expect(currentRegistry).not.toContain("V39_MAINTENANCE_MIGRATIONS");
    expect(migrations).toContain(
      "export const CURRENT_MIGRATION_BASELINE = CURRENT_SCHEMA_VERSION;",
    );
    expect(composition).toContain(
      "const latestSupportedSchema = CURRENT_MIGRATION_BASELINE;",
    );
    expect(composition).toContain("if (current > latestSupportedSchema)");
    expect(composition).toContain("if (current !== CURRENT_SCHEMA_VERSION)");
    expect(composition).toContain("requires an offline upgrade to schema");
    expect(composition).toContain("sqliteAdapterError(");
    expect(production).toContain("runMigrations(CURRENT_MIGRATIONS)");
    expect(production).not.toMatch(/P39|databaseWriterLock/);
  });
});
