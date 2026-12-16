import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const CAS_PATTERN = /^[a-f0-9]{64}$/u;
const WORKSPACE_MEMORY_DIR_NAME = "workspace-memory";
const WORKSPACE_DIR_PATTERN = /^ws_[a-zA-Z0-9_-]{1,80}$/u;
const MEMORY_FILE_PATTERN = /^(?:MEMORY\.md|[a-z0-9][a-z0-9_-]{0,63}\.md)$/u;

export const WORKSPACE_MEMORY_BACKUP_PATH_PATTERN =
  /^workspace-memory\/ws_[a-zA-Z0-9_-]{1,80}\/(?:MEMORY\.md|[a-z0-9][a-z0-9_-]{0,63}\.md)$/u;

export interface WorkspaceMemoryRelativeEntry {
  readonly relativePath: string;
  readonly sourcePath: string;
  readonly workspaceDirName: string;
}

/** Enumerate all owned regular workspace-memory Markdown files under
 * `<dataDir>/workspace-memory/<wsId>/*.md` (excluding `.archived` and `.tmp-*`). */
export const collectWorkspaceMemoryEntries = (
  baseDir: string,
  refuse: (code: string) => never,
): ReadonlyArray<WorkspaceMemoryRelativeEntry> => {
  const memoryRoot = join(baseDir, WORKSPACE_MEMORY_DIR_NAME);
  if (!existsSync(memoryRoot)) return [];
  const rootStat = lstatSync(memoryRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    refuse("unexpected-user-data-file");
  }
  const entries: WorkspaceMemoryRelativeEntry[] = [];
  for (const wsName of readdirSync(memoryRoot).sort()) {
    if (wsName === ".archived" || wsName.startsWith(".tmp-")) continue;
    if (!WORKSPACE_DIR_PATTERN.test(wsName)) {
      refuse("unexpected-user-data-file");
    }
    const wsDir = join(memoryRoot, wsName);
    const wsStat = lstatSync(wsDir);
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
      refuse("unexpected-user-data-file");
    }
    for (const fileName of readdirSync(wsDir).sort()) {
      if (fileName.startsWith(".tmp-")) continue;
      if (!MEMORY_FILE_PATTERN.test(fileName)) {
        refuse("unexpected-user-data-file");
      }
      const sourcePath = join(wsDir, fileName);
      const fileStat = lstatSync(sourcePath);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        refuse("backup-content-must-be-an-owned-regular-file");
      }
      entries.push({
        relativePath: `${WORKSPACE_MEMORY_DIR_NAME}/${wsName}/${fileName}`,
        sourcePath,
        workspaceDirName: wsName,
      });
    }
  }
  return entries;
};

export const ensureParentDirectoryPrivate = (filePath: string): void => {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
};

/** Collect all typed CAS blob references across Arbor tables (including Schema 60
 * Semantic-CPU registers, WorkingNotes, IRQ queue, and explicit `.blobs` pins). */
export const collectReferencedBlobs = (
  database: DatabaseSync,
  refuse: (code: string) => never,
): Set<string> => {
  const refs = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && CAS_PATTERN.test(value)) refs.add(value);
  };
  for (const [table, column] of [
    ["artifacts", "blob_ref"],
    ["environment_changes", "snapshot_blob_ref"],
    ["verifications", "summary_ref"],
  ] as const) {
    for (const row of database
      .prepare(`SELECT ${column} AS ref FROM ${table}`)
      .iterate())
      add(row.ref);
  }
  for (const row of database
    .prepare("SELECT body_ref AS ref FROM messages WHERE kind <> 'Deliver'")
    .iterate())
    add(row.ref);
  for (const row of database
    .prepare(
      "SELECT checkpoint_ref AS ref FROM conversation_checkpoint_owners WHERE checkpoint_kind = 'Summary'",
    )
    .iterate())
    add(row.ref);
  const object = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const json = (value: unknown): Record<string, unknown> | undefined => {
    if (value === null) return undefined;
    if (typeof value !== "string") refuse("invalid-reference-json");
    return object(JSON.parse(value));
  };
  for (const row of database
    .prepare(
      "SELECT payload_json FROM session_entries WHERE item_type = 'AttachmentRef'",
    )
    .iterate()) {
    const item = json(row.payload_json);
    if (item?._tag === "AttachmentRef") add(item.ref);
  }
  for (const row of database
    .prepare(
      "SELECT portable_request_json FROM model_context_manifests WHERE portable_request_json IS NOT NULL",
    )
    .iterate()) {
    const items = json(row.portable_request_json)?.inputItems;
    if (Array.isArray(items))
      for (const item of items) {
        const attachment = object(item);
        if (attachment?._tag === "AttachmentRef") add(attachment.ref);
      }
  }
  for (const row of database
    .prepare(
      "SELECT payload_json FROM domain_events WHERE event_type = 'VerificationConcluded'",
    )
    .iterate())
    add(json(row.payload_json)?.summaryRef);
  for (const row of database
    .prepare("SELECT result_json FROM commands WHERE result_json IS NOT NULL")
    .iterate()) {
    const result = json(row.result_json);
    if (
      result?.state === "Concluded" &&
      typeof result.verificationId === "string"
    )
      add(result.summaryRef);
  }
  const hasTable = (table: string): boolean =>
    database
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      )
      .get(table) !== undefined;
  for (const [table, sql] of [
    [
      "cpu_registers",
      "SELECT blob_id AS ref FROM cpu_registers WHERE value_mode = 'BLOB_REF' AND blob_id IS NOT NULL",
    ],
    [
      "cpu_working_notes",
      "SELECT blob_id AS ref FROM cpu_working_notes WHERE value_mode = 'BLOB_REF' AND blob_id IS NOT NULL",
    ],
    [
      "cpu_irq_queue",
      "SELECT blob_id AS ref FROM cpu_irq_queue WHERE payload_mode = 'BLOB_REF' AND blob_id IS NOT NULL",
    ],
    ["cpu_blob_pins", "SELECT blob_id AS ref FROM cpu_blob_pins"],
  ] as const) {
    if (!hasTable(table)) continue;
    for (const row of database.prepare(sql).iterate()) add(row.ref);
  }
  return refs;
};

export const countSymbolicSnapshots = (database: DatabaseSync): number =>
  [
    ...database
      .prepare("SELECT snapshot_blob_ref FROM environment_changes")
      .iterate(),
  ].filter(
    (row) =>
      typeof row.snapshot_blob_ref !== "string" ||
      !CAS_PATTERN.test(row.snapshot_blob_ref),
  ).length;
