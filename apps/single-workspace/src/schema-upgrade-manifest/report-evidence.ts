import { DatabaseSync } from "node:sqlite";
import {
  P39_REPORT_APPLICATION_ID,
  P39_REPORT_USER_VERSION,
} from "@arbor/persistence-sqlite";
import { existingPathIdentity, sameIdentity } from "./path-identity.js";
import {
  digestBytes,
  refuse,
  type SchemaUpgradePathIdentity,
} from "./types.js";

export const verifyMaintenanceReportEvidence = (
  filename: string,
  expectedIdentity: SchemaUpgradePathIdentity,
): ReadonlyArray<{
  reportKey: string;
  contentHash: string;
  reportJson: string;
}> => {
  const identity = existingPathIdentity(filename);
  if (!sameIdentity(identity, expectedIdentity))
    refuse("P39 report file identity changed");
  const db = new DatabaseSync(identity.canonicalPath, { readOnly: true });
  try {
    const appId = Number(
      (db.prepare("PRAGMA application_id").get() as { application_id: number })
        .application_id,
    );
    const version = Number(
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    );
    const journal = (
      db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }
    ).journal_mode.toLowerCase();
    if (
      appId !== P39_REPORT_APPLICATION_ID ||
      version !== P39_REPORT_USER_VERSION ||
      journal !== "wal"
    ) {
      refuse("P39 report database schema/durability identity is invalid");
    }
    const objects = db
      .prepare(
        "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
      )
      .all() as Array<{ type: string; name: string; sql: string | null }>;
    const expectedNames = [
      "p39_migration_block_reports",
      "p39_report_no_delete",
      "p39_report_no_update",
    ].sort();
    if (
      objects.length !== expectedNames.length ||
      objects.some((object, index) => object.name !== expectedNames[index])
    ) {
      refuse("P39 report database object set is invalid");
    }
    const rows = db
      .prepare(
        "SELECT report_key,content_hash,report_json FROM p39_migration_block_reports ORDER BY report_key",
      )
      .all() as Array<{
      report_key: string;
      content_hash: string;
      report_json: string;
    }>;
    for (const row of rows) {
      if (digestBytes(row.report_json) !== row.content_hash)
        refuse("P39 report content hash mismatch");
      let body: unknown;
      try {
        body = JSON.parse(row.report_json);
      } catch {
        refuse("P39 report JSON is invalid");
      }
      if (typeof body !== "object" || body === null)
        refuse("P39 report body is invalid");
      const canonical = JSON.stringify(body);
      if (canonical !== row.report_json)
        refuse("P39 report JSON is not canonical");
      const report = body as Record<string, unknown>;
      if (
        report.schema !== "p39-migration-block-report/v1" ||
        report.targetUserVersion !== 39 ||
        report.kind !== "LegacyActiveNotAdmitted" ||
        ![36, 37, 38].includes(Number(report.observedUserVersion)) ||
        typeof report.databaseFingerprint !== "string" ||
        !/^[0-9a-f]{64}$/u.test(report.databaseFingerprint) ||
        typeof report.blockerStateFingerprint !== "string" ||
        !/^[0-9a-f]{64}$/u.test(report.blockerStateFingerprint) ||
        !Array.isArray(report.blockedInvocationIds) ||
        report.blockedInvocationIds.length === 0
      )
        refuse("P39 report body does not match the frozen report contract");
      const blockerIds = report.blockedInvocationIds as unknown[];
      const blockerStrings = blockerIds.filter(
        (id): id is string => typeof id === "string",
      );
      if (
        blockerStrings.length !== blockerIds.length ||
        blockerStrings.some((id) => id.trim().length === 0) ||
        blockerStrings.some(
          (id, index) => index > 0 && (blockerStrings[index - 1] ?? "") >= id,
        )
      )
        refuse("P39 report blocker identity order is invalid");
      const expectedKey = digestBytes(
        JSON.stringify({
          schema: "p39-migration-block-report/v1",
          targetUserVersion: 39,
          databaseFingerprint: report.databaseFingerprint,
        }),
      );
      if (expectedKey !== row.report_key) refuse("P39 report key mismatch");
    }
    return rows.map(({ report_key, content_hash, report_json }) => ({
      reportKey: report_key,
      contentHash: content_hash,
      reportJson: report_json,
    }));
  } finally {
    db.close();
  }
};
