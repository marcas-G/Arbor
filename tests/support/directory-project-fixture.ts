import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll } from "vitest";
import {
  P35_MIGRATIONS,
  splitStatements,
  WorkspaceResourceActivationStoreLive,
} from "../../adapters/persistence-sqlite/src/index.js";
import { makeProjectResourceProfilePort } from "../../apps/single-workspace/src/project-resource-profiles.js";
import {
  ProjectResourceProfilePort,
  WorkspaceResourceActivationStore,
} from "../../packages/ports/src/index.js";

export const fixtureSelection = {
  _tag: "Profile",
  resourceProfileRef: "test-profile",
  version: "v1",
} as const;
const directories: string[] = [];
export const fixtureDirectory = () => {
  const path = mkdtempSync(join(tmpdir(), "arbor-project-fixture-"));
  directories.push(path);
  return path;
};
afterAll(() => {
  for (const path of directories.splice(0))
    rmSync(path, { recursive: true, force: true });
});
export const fixtureProfiles = (directory = fixtureDirectory()) =>
  makeProjectResourceProfilePort([
    { ...fixtureSelection, displayName: "Test project", directory },
  ]);
export const fixtureProfileLayer = Layer.sync(ProjectResourceProfilePort, () =>
  fixtureProfiles(),
);

export const projectFixtureLayer = Layer.merge(
  fixtureProfileLayer,
  WorkspaceResourceActivationStoreLive,
);
export const projectFixtureDependencies = Effect.gen(function* () {
  return {
    projectResourceProfiles: yield* ProjectResourceProfilePort,
    activations: yield* WorkspaceResourceActivationStore,
  };
});
export type ProjectFixtureServices =
  | ProjectResourceProfilePort
  | WorkspaceResourceActivationStore;

/** Old schema-prefix tests exercise current commands; install the actual intent table. */
export const ensureActivationFixture = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const existing = yield* sql.unsafe(
    "PRAGMA table_info(workspace_resource_activation_intents)",
  );
  if (existing.length > 0) return;
  const migration = P35_MIGRATIONS.find((row) => row.id === 35);
  if (!migration) throw new Error("Missing activation schema");
  for (const statement of splitStatements(migration.sql))
    yield* sql.unsafe(statement);
});
