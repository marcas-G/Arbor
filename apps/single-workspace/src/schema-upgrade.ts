import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatSchemaUpgradeCliFailure,
  parseSchemaUpgradeArguments,
  schemaUpgradeUsage,
} from "./maintenance/schema-upgrade/arguments.js";
import {
  pinnedDescriptorHash,
  validateDescriptorPin,
} from "./maintenance/schema-upgrade/descriptors.js";
import {
  protectedApplicationDatabases,
  rejectSqliteArtifactAliases,
} from "./maintenance/schema-upgrade/paths-and-source.js";
import { runSchemaUpgrade } from "./maintenance/schema-upgrade/runner.js";
import type {
  SchemaUpgradeArguments,
  SchemaUpgradeDescriptorPinKat,
  SchemaUpgradePreviewTemplate,
  SchemaUpgradeTestHooks,
} from "./maintenance/schema-upgrade/types.js";
import { readUserVersion } from "./maintenance/schema-upgrade-manifest.js";

export {
  formatSchemaUpgradeCliFailure,
  parseSchemaUpgradeArguments,
  protectedApplicationDatabases,
  rejectSqliteArtifactAliases,
  runSchemaUpgrade,
  type SchemaUpgradeArguments,
  type SchemaUpgradeDescriptorPinKat,
  type SchemaUpgradePreviewTemplate,
  type SchemaUpgradeTestHooks,
  schemaUpgradeUsage,
};

/**
 * Fast, side-effect-free qualification for every descriptor in the supported
 * offline chain. The exhaustive process/crash suite proves physical resume
 * behavior; the default suite calls this KAT so every SQL/source fingerprint
 * and every predecessor edge remains covered without rebuilding SQLite for
 * each crash boundary.
 */
export const schemaUpgradeDescriptorPinKats =
  (): ReadonlyArray<SchemaUpgradeDescriptorPinKat> =>
    Array.from({ length: 23 }, (_, index) => index + 37).map((version) => {
      validateDescriptorPin(version);
      return {
        version,
        requiresUserVersion: version - 1,
        sha256: pinnedDescriptorHash(version),
      };
    });

const main = async (): Promise<void> => {
  if (
    process.argv
      .slice(2)
      .some((argument) => argument === "--help" || argument === "-h")
  ) {
    process.stdout.write(`${schemaUpgradeUsage()}\n`);
    return;
  }
  try {
    const args = parseSchemaUpgradeArguments(process.argv.slice(2));
    await runSchemaUpgrade(args);
    process.stdout.write(
      `Schema upgrade completed at version ${readUserVersion(args.database)}.\n`,
    );
  } catch (cause) {
    const detail = formatSchemaUpgradeCliFailure(cause);
    process.stderr.write(`Schema upgrade refused or failed: ${detail}\n`);
    process.exitCode = 1;
  }
};

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  void main();
}
