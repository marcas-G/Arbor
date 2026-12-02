import { DatabaseSync } from "node:sqlite";
import { P39_MAINTENANCE_MIGRATIONS } from "@arbor/persistence-sqlite";
import { sha256Hex } from "@arbor/ports";
import {
  appendSchemaUpgradeRecord,
  descriptorHashesThrough,
  existingPathIdentity,
  logicalSqliteDigest,
  prefixSignature,
  readSchemaUpgradeManifest,
  readUserVersion,
  type SchemaUpgradeManifest,
  type SchemaUpgradePathIdentity,
  SchemaUpgradeRefusal,
  sameIdentity,
  sqliteSchemaSignature,
  verifyP39ReportEvidence,
} from "../schema-upgrade-manifest.js";
import { pinnedDescriptorHash } from "./descriptors.js";
import { assertSourcePrefix } from "./paths-and-source.js";
import {
  canonicalJson,
  type ManifestStepState,
  type PendingStepState,
  POST_MAINTENANCE_VERSIONS,
  readVersionWithOpenSource,
  type SchemaUpgradeArguments,
  SUPPORTED_SOURCE_VERSIONS,
  type ValidatedPathSet,
} from "./types.js";

interface ExpectedTransition {
  readonly step: string;
  readonly from: number;
  readonly to: number;
  readonly hashes: ReadonlyArray<string>;
}

const validateManifestInitialProvenance = (
  header: SchemaUpgradeManifest["header"],
): void => {
  if (
    !Number.isInteger(header.initialUserVersion) ||
    header.initialUserVersion < 36 ||
    !SUPPORTED_SOURCE_VERSIONS.includes(header.initialUserVersion) ||
    (header.mode === "copy" &&
      (header.source === null ||
        header.sourceUserVersion !== header.initialUserVersion ||
        header.sourceDigest === null ||
        !/^[0-9a-f]{64}$/u.test(header.sourceDigest) ||
        header.backupCompleted !== true)) ||
    (header.mode === "fresh" &&
      (header.source !== null ||
        header.sourceDigest !== null ||
        header.backupCompleted !== false ||
        header.initialUserVersion !== 38))
  )
    throw new SchemaUpgradeRefusal("manifest initial provenance is incomplete");
};

const buildExpectedTransitions = (
  startingVersion: number,
): ReadonlyArray<ExpectedTransition> => {
  const transitions: ExpectedTransition[] = [
    ...(startingVersion < 39
      ? [
          {
            step: "p39-0037-0039",
            from: startingVersion,
            to: 39,
            hashes: P39_MAINTENANCE_MIGRATIONS.filter(
              ({ id }) => id > startingVersion && id <= 39,
            ).map(({ id }) => pinnedDescriptorHash(id)),
          },
        ]
      : []),
    ...POST_MAINTENANCE_VERSIONS.map((to) => ({
      step: String(to).padStart(4, "0"),
      from: to - 1,
      to,
      hashes: [pinnedDescriptorHash(to)],
    })).filter(({ to }) => to > startingVersion),
  ];
  if (
    transitions.some(
      ({ hashes }) =>
        hashes.length === 0 || hashes.some((hash) => hash === undefined),
    )
  ) {
    throw new SchemaUpgradeRefusal(
      "copy manifest descriptor prefix is incomplete",
    );
  }
  return transitions;
};

const validateBackupRecords = (manifest: SchemaUpgradeManifest): void => {
  const header = manifest.header;
  const backupRecords = manifest.records
    .slice(1)
    .filter(({ record }) => record.kind === "BackupCompleted");
  if (backupRecords.length !== (header.mode === "copy" ? 1 : 0))
    throw new SchemaUpgradeRefusal(
      "manifest backup-completion record count is invalid",
    );
  if (header.mode === "copy") {
    if (manifest.records[1]?.record.kind !== "BackupCompleted")
      throw new SchemaUpgradeRefusal(
        "copy manifest backup evidence must precede migration records",
      );
    const backup = backupRecords[0]?.record;
    if (
      backup?.sourceDigest !== header.sourceDigest ||
      canonicalJson(backup?.source) !== canonicalJson(header.source) ||
      canonicalJson(backup?.target) !== canonicalJson(header.target) ||
      backup?.targetDigest !== header.initialTargetDigest
    )
      throw new SchemaUpgradeRefusal(
        "copy manifest backup-completion evidence does not match its header",
      );
  }
};

const applyPreparedRecord = (
  record: Record<string, unknown>,
  expected: ExpectedTransition | undefined,
  pending: PendingStepState | undefined,
  lastDigest: string,
): PendingStepState => {
  if (
    pending !== undefined ||
    expected === undefined ||
    record.step !== expected.step ||
    Number(record.fromVersion) !== expected.from ||
    Number(record.toVersion) !== expected.to ||
    canonicalJson(record.descriptorHashes) !== canonicalJson(expected.hashes) ||
    record.sourceTargetDigest !== lastDigest ||
    typeof record.expectedPostDigest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.expectedPostDigest) ||
    typeof record.expectedPrefixSignature !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.expectedPrefixSignature)
  ) {
    throw new SchemaUpgradeRefusal(
      "copy manifest prepared step sequence/prefix is invalid",
    );
  }
  return {
    fromVersion: expected.from,
    toVersion: expected.to,
    step: expected.step,
    descriptorHashes: expected.hashes,
    expectedPostDigest: record.expectedPostDigest,
    expectedPrefixSignature: record.expectedPrefixSignature,
  };
};

const applyCommittedRecord = (
  record: Record<string, unknown>,
  expected: ExpectedTransition | undefined,
  pending: PendingStepState | undefined,
): {
  readonly version: number;
  readonly lastDigest: string;
  readonly lastPrefixSignature: string;
  readonly step: string;
} => {
  if (
    pending === undefined ||
    expected === undefined ||
    record.step !== pending.step ||
    Number(record.fromVersion) !== pending.fromVersion ||
    Number(record.toVersion) !== pending.toVersion ||
    canonicalJson(record.descriptorHashes) !==
      canonicalJson(pending.descriptorHashes) ||
    typeof record.targetDigest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.targetDigest) ||
    record.targetDigest !== pending.expectedPostDigest ||
    typeof record.prefixSignature !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.prefixSignature) ||
    record.prefixSignature !== pending.expectedPrefixSignature
  ) {
    throw new SchemaUpgradeRefusal(
      "copy manifest committed step does not close its prepared prefix",
    );
  }
  return {
    version: pending.toVersion,
    lastDigest: record.targetDigest,
    lastPrefixSignature: record.prefixSignature,
    step: pending.step,
  };
};

export const manifestStepState = (
  manifest: SchemaUpgradeManifest,
): ManifestStepState => {
  const header = manifest.header;
  validateManifestInitialProvenance(header);
  const startingVersion = header.initialUserVersion;
  const transitions = buildExpectedTransitions(startingVersion);
  validateBackupRecords(manifest);

  let version = startingVersion;
  let lastDigest = header.initialTargetDigest;
  let lastPrefixSignature = header.initialPrefixSignature;
  let transitionIndex = 0;
  let pending: PendingStepState | undefined;
  let isolated = false;
  const committedSteps: string[] = [];
  for (const envelope of manifest.records.slice(1)) {
    const record = envelope.record;
    if (record.kind === "BackupCompleted") continue;
    if (record.kind === "Prepared") {
      pending = applyPreparedRecord(
        record,
        transitions[transitionIndex],
        pending,
        lastDigest,
      );
      continue;
    }
    if (record.kind === "Committed") {
      const committed = applyCommittedRecord(
        record,
        transitions[transitionIndex],
        pending,
      );
      version = committed.version;
      lastDigest = committed.lastDigest;
      lastPrefixSignature = committed.lastPrefixSignature;
      committedSteps.push(committed.step);
      pending = undefined;
      transitionIndex += 1;
      continue;
    }
    if (record.kind === "Isolated") {
      if (
        pending?.step !== "p39-0037-0039" ||
        typeof record.reportKey !== "string" ||
        typeof record.reportContentHash !== "string"
      ) {
        throw new SchemaUpgradeRefusal(
          "P39 isolation record is not bound to a prepared P39 step/report",
        );
      }
      isolated = true;
      continue;
    }
    throw new SchemaUpgradeRefusal(
      `copy manifest contains an unsupported record kind: ${String(record.kind)}`,
    );
  }
  if (isolated && manifest.records.at(-1)?.record.kind !== "Isolated") {
    throw new SchemaUpgradeRefusal("P39 isolated manifest is not terminal");
  }
  const tail = manifest.records.at(-1)?.record;
  if (tail?.kind !== "Prepared") pending = undefined;
  return {
    version,
    lastDigest,
    lastPrefixSignature,
    isolated,
    ...(pending === undefined ? {} : { pending }),
    committedSteps,
  };
};

const validateResumeSourceAndReport = (
  header: SchemaUpgradeManifest["header"],
  source: SchemaUpgradePathIdentity,
  target: SchemaUpgradePathIdentity,
  report: SchemaUpgradePathIdentity,
): void => {
  const sourceDb = new DatabaseSync(source.canonicalPath, { readOnly: true });
  try {
    const sourceVersion = readVersionWithOpenSource(sourceDb);
    if (
      sourceVersion !== header.sourceUserVersion ||
      logicalSqliteDigest(source.canonicalPath) !== header.sourceDigest
    ) {
      throw new SchemaUpgradeRefusal(
        "original copy source identity/version/content changed",
      );
    }
    assertSourcePrefix(sourceVersion);
    if (
      sqliteSchemaSignature(source.canonicalPath) !==
      header.initialSchemaSignature
    ) {
      throw new SchemaUpgradeRefusal(
        "original copy source schema signature differs from the initial manifest",
      );
    }
  } finally {
    sourceDb.close();
  }
  const reportRows = verifyP39ReportEvidence(report.canonicalPath, report);
  const targetFingerprint = sha256Hex(target.canonicalPath);
  if (
    reportRows.some((row) => {
      try {
        return (
          (JSON.parse(row.reportJson) as { databaseFingerprint?: string })
            .databaseFingerprint === targetFingerprint
        );
      } catch {
        return true;
      }
    })
  )
    throw new SchemaUpgradeRefusal(
      "a P39 blocker report permanently isolates this copy target",
    );
};

export const validateResume = async (
  args: SchemaUpgradeArguments,
  paths: ValidatedPathSet,
): Promise<{
  manifest: SchemaUpgradeManifest;
  target: SchemaUpgradePathIdentity;
  report: SchemaUpgradePathIdentity;
  source: SchemaUpgradePathIdentity;
}> => {
  let manifest = readSchemaUpgradeManifest(paths.manifestPath);
  const target = existingPathIdentity(paths.targetPath);
  const report = existingPathIdentity(paths.reportPath);
  const source = existingPathIdentity(args.sourceDatabase as string);
  const header = manifest.header;
  if (header.mode !== "copy" || header.backupCompleted !== true)
    throw new SchemaUpgradeRefusal(
      "only a provenance-valid copy target can be resumed",
    );
  if (
    header.source === null ||
    !sameIdentity(header.target, target) ||
    !sameIdentity(header.report, report) ||
    !sameIdentity(header.source, source)
  ) {
    throw new SchemaUpgradeRefusal(
      "source, target, or report identity differs from the copy manifest",
    );
  }
  if (
    header.target.canonicalPath !== target.canonicalPath ||
    header.report.canonicalPath !== report.canonicalPath ||
    header.source?.canonicalPath !== source.canonicalPath
  ) {
    throw new SchemaUpgradeRefusal(
      "resume path does not exactly match the manifest path",
    );
  }
  validateResumeSourceAndReport(header, source, target, report);
  const state = manifestStepState(manifest);
  if (state.isolated)
    throw new SchemaUpgradeRefusal("manifest records terminal P39 isolation");
  let actualVersion = readUserVersion(target.canonicalPath);
  let actualDigest = logicalSqliteDigest(target.canonicalPath);
  if (state.pending !== undefined) {
    if (
      actualVersion === state.pending.fromVersion &&
      actualDigest === state.lastDigest
    ) {
      // A transaction that did not commit is safe to retry from the exact
      // preceding manifest boundary.
    } else if (
      actualVersion === state.pending.toVersion &&
      actualDigest === state.pending.expectedPostDigest &&
      prefixSignature(
        target.canonicalPath,
        actualVersion,
        descriptorHashesThrough(actualVersion),
      ) === state.pending.expectedPrefixSignature
    ) {
      // The SQLite transaction committed, but the process stopped before the
      // durable Committed manifest record. The Prepared record pins this exact
      // destination logical digest and descriptor prefix.
      manifest = appendSchemaUpgradeRecord(manifest, {
        kind: "Committed",
        step: state.pending.step,
        fromVersion: state.pending.fromVersion,
        toVersion: state.pending.toVersion,
        descriptorHashes: state.pending.descriptorHashes,
        targetDigest: actualDigest,
        prefixSignature: state.pending.expectedPrefixSignature,
      });
      actualVersion = readUserVersion(target.canonicalPath);
      actualDigest = logicalSqliteDigest(target.canonicalPath);
    } else {
      throw new SchemaUpgradeRefusal(
        "prepared migration is not at its exact preceding committed boundary; refusing ambiguous recovery",
      );
    }
  } else if (
    actualVersion !== state.version ||
    actualDigest !== state.lastDigest ||
    prefixSignature(
      target.canonicalPath,
      actualVersion,
      descriptorHashesThrough(actualVersion),
    ) !== state.lastPrefixSignature
  ) {
    throw new SchemaUpgradeRefusal(
      "copy target version/content differs from its last committed manifest boundary",
    );
  }
  if (actualVersion < 36 || actualVersion > 59)
    throw new SchemaUpgradeRefusal(
      `resume target version ${actualVersion} is unsupported`,
    );
  return { manifest, target, report, source };
};

export const appendPrepared = (
  manifest: SchemaUpgradeManifest,
  target: string,
  step: string,
  fromVersion: number,
  toVersion: number,
  descriptorHashes: ReadonlyArray<string>,
  expectedPostDigest: string,
  expectedPrefixSignature: string,
  activationCapturedAt?: string,
): SchemaUpgradeManifest => {
  const digest = logicalSqliteDigest(target);
  const tail = manifest.records.at(-1)?.record;
  if (tail?.kind === "Prepared") {
    if (
      tail.step === step &&
      Number(tail.fromVersion) === fromVersion &&
      Number(tail.toVersion) === toVersion &&
      canonicalJson(tail.descriptorHashes) ===
        canonicalJson(descriptorHashes) &&
      tail.sourceTargetDigest === digest &&
      tail.expectedPostDigest === expectedPostDigest &&
      tail.expectedPrefixSignature === expectedPrefixSignature &&
      tail.activationCapturedAt === activationCapturedAt
    )
      return manifest;
    throw new SchemaUpgradeRefusal(
      "a different prepared migration record is still unresolved",
    );
  }
  return appendSchemaUpgradeRecord(manifest, {
    kind: "Prepared",
    step,
    fromVersion,
    toVersion,
    descriptorHashes,
    sourceTargetDigest: digest,
    expectedPostDigest,
    expectedPrefixSignature,
    ...(activationCapturedAt === undefined ? {} : { activationCapturedAt }),
  });
};

export const appendCommitted = (
  manifest: SchemaUpgradeManifest,
  target: string,
  step: string,
  fromVersion: number,
  toVersion: number,
  descriptorHashes: ReadonlyArray<string>,
): SchemaUpgradeManifest => {
  if (readUserVersion(target) !== toVersion)
    throw new SchemaUpgradeRefusal(
      `migration ${step} committed an unexpected user_version`,
    );
  const foreignKeys = new DatabaseSync(target, { readOnly: true });
  try {
    const violations = foreignKeys.prepare("PRAGMA foreign_key_check").all();
    if (violations.length > 0)
      throw new SchemaUpgradeRefusal(
        `migration ${step} produced foreign key violations`,
      );
  } finally {
    foreignKeys.close();
  }
  const targetDigest = logicalSqliteDigest(target);
  return appendSchemaUpgradeRecord(manifest, {
    kind: "Committed",
    step,
    fromVersion,
    toVersion,
    descriptorHashes,
    targetDigest,
    prefixSignature: prefixSignature(
      target,
      toVersion,
      descriptorHashesThrough(toVersion),
    ),
  });
};
