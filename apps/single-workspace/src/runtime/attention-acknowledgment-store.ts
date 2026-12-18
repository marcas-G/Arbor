import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface AttentionAcknowledgmentEntry {
  readonly projectId: string;
  readonly dedupKey: string;
  readonly occurredAt: string | null;
  readonly acknowledgedAt: string;
  readonly actor: string;
}

interface PersistedAttentionAcknowledgmentsFile {
  readonly entries: ReadonlyArray<AttentionAcknowledgmentEntry>;
}

export interface AttentionAcknowledgmentStore {
  readonly acknowledge: (input: {
    readonly projectId: string;
    readonly dedupKey: string;
    readonly occurredAt?: string | null;
    readonly actor: string;
  }) => AttentionAcknowledgmentEntry;
  readonly listKeysForProject: (projectId: string) => ReadonlySet<string>;
}

const MAX_ACKNOWLEDGMENT_ENTRIES = 2000;

const normalizeOccurredAt = (value?: string | null): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const buildKeySet = (
  entries: ReadonlyArray<AttentionAcknowledgmentEntry>,
  projectId: string,
): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.projectId !== projectId) continue;
    if (entry.occurredAt === null) {
      keys.add(entry.dedupKey);
      keys.add(`${entry.dedupKey}::`);
    } else {
      keys.add(`${entry.dedupKey}::${entry.occurredAt}`);
    }
  }
  return keys;
};

const upsertEntry = (
  entries: AttentionAcknowledgmentEntry[],
  input: {
    readonly projectId: string;
    readonly dedupKey: string;
    readonly occurredAt?: string | null;
    readonly actor: string;
  },
): AttentionAcknowledgmentEntry => {
  const occurredAt = normalizeOccurredAt(input.occurredAt);
  const created: AttentionAcknowledgmentEntry = {
    projectId: input.projectId,
    dedupKey: input.dedupKey,
    occurredAt,
    acknowledgedAt: new Date().toISOString(),
    actor: input.actor,
  };
  const existingIndex = entries.findIndex(
    (entry) =>
      entry.projectId === input.projectId &&
      entry.dedupKey === input.dedupKey &&
      entry.occurredAt === occurredAt,
  );
  if (existingIndex >= 0) {
    entries[existingIndex] = created;
  } else {
    entries.push(created);
  }
  return created;
};

export const makeAttentionAcknowledgmentStore = (
  dataDir: string,
): AttentionAcknowledgmentStore => {
  const filePath = join(dataDir, "attention-acknowledgments.json");

  const readAll = (): AttentionAcknowledgmentEntry[] => {
    if (!existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as PersistedAttentionAcknowledgmentsFile;
      return Array.isArray(parsed.entries) ? [...parsed.entries] : [];
    } catch {
      return [];
    }
  };

  const writeAll = (
    entries: ReadonlyArray<AttentionAcknowledgmentEntry>,
  ): void => {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify({ entries }, null, 2)}\n`, {
      mode: 0o600,
      encoding: "utf8",
    });
    renameSync(tmp, filePath);
  };

  return {
    acknowledge: (input) => {
      const all = readAll();
      const entry = upsertEntry(all, input);
      writeAll(all.slice(-MAX_ACKNOWLEDGMENT_ENTRIES));
      return entry;
    },
    listKeysForProject: (projectId) => buildKeySet(readAll(), projectId),
  };
};

export const makeInMemoryAttentionAcknowledgmentStore =
  (): AttentionAcknowledgmentStore => {
    const entries: AttentionAcknowledgmentEntry[] = [];
    return {
      acknowledge: (input) => {
        const entry = upsertEntry(entries, input);
        if (entries.length > MAX_ACKNOWLEDGMENT_ENTRIES) {
          entries.splice(0, entries.length - MAX_ACKNOWLEDGMENT_ENTRIES);
        }
        return entry;
      },
      listKeysForProject: (projectId) => buildKeySet(entries, projectId),
    };
  };
