import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ClarificationQuestionItem,
  ClarificationRequestDto,
} from "@arbor/api-contracts";

interface PersistedClarificationsFile {
  readonly requests: ReadonlyArray<ClarificationRequestDto>;
}

export interface ClarificationStore {
  readonly create: (input: {
    readonly workspaceId: string;
    readonly executionId?: string;
    readonly questions: ReadonlyArray<ClarificationQuestionItem>;
  }) => ClarificationRequestDto;
  readonly listForWorkspace: (
    workspaceId: string,
  ) => ReadonlyArray<ClarificationRequestDto>;
  readonly answer: (input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly answers: Readonly<Record<string, ReadonlyArray<string>>>;
  }) => ClarificationRequestDto | null;
  readonly dismiss: (input: {
    readonly workspaceId: string;
    readonly requestId: string;
  }) => ClarificationRequestDto | null;
}

export const makeClarificationStore = (dataDir: string): ClarificationStore => {
  const filePath = join(dataDir, "clarification-requests.json");

  const readAll = (): ClarificationRequestDto[] => {
    if (!existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as PersistedClarificationsFile;
      return Array.isArray(parsed.requests) ? [...parsed.requests] : [];
    } catch {
      return [];
    }
  };

  const writeAll = (requests: ReadonlyArray<ClarificationRequestDto>): void => {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify({ requests }, null, 2)}\n`, {
      mode: 0o600,
      encoding: "utf8",
    });
    renameSync(tmp, filePath);
  };

  return {
    create: (input) => {
      const all = readAll();
      const created: ClarificationRequestDto = {
        requestId: `clr_${randomUUID()}`,
        workspaceId: input.workspaceId,
        ...(input.executionId !== undefined
          ? { executionId: input.executionId }
          : {}),
        status: "Pending",
        createdAt: new Date().toISOString(),
        questions: input.questions.slice(0, 4),
      };
      all.push(created);
      writeAll(all.slice(-200));
      return created;
    },
    listForWorkspace: (workspaceId) =>
      readAll().filter((entry) => entry.workspaceId === workspaceId),
    answer: ({ workspaceId, requestId, answers }) => {
      const all = readAll();
      const index = all.findIndex(
        (entry) =>
          entry.workspaceId === workspaceId && entry.requestId === requestId,
      );
      if (index === -1) return null;
      const existing = all[index];
      if (existing === undefined) return null;
      const updated: ClarificationRequestDto = {
        ...existing,
        status: "Answered",
        answeredAt: new Date().toISOString(),
        answers,
      };
      all[index] = updated;
      writeAll(all);
      return updated;
    },
    dismiss: ({ workspaceId, requestId }) => {
      const all = readAll();
      const index = all.findIndex(
        (entry) =>
          entry.workspaceId === workspaceId && entry.requestId === requestId,
      );
      if (index === -1) return null;
      const existing = all[index];
      if (existing === undefined) return null;
      const updated: ClarificationRequestDto = {
        ...existing,
        status: "Dismissed",
        dismissedAt: new Date().toISOString(),
      };
      all[index] = updated;
      writeAll(all);
      return updated;
    },
  };
};

export const makeInMemoryClarificationStore = (): ClarificationStore => {
  const requests: ClarificationRequestDto[] = [];
  return {
    create: (input) => {
      const created: ClarificationRequestDto = {
        requestId: `clr_${randomUUID()}`,
        workspaceId: input.workspaceId,
        ...(input.executionId !== undefined
          ? { executionId: input.executionId }
          : {}),
        status: "Pending",
        createdAt: new Date().toISOString(),
        questions: input.questions.slice(0, 4),
      };
      requests.push(created);
      if (requests.length > 200) {
        requests.splice(0, requests.length - 200);
      }
      return created;
    },
    listForWorkspace: (workspaceId) =>
      requests.filter((entry) => entry.workspaceId === workspaceId),
    answer: ({ workspaceId, requestId, answers }) => {
      const index = requests.findIndex(
        (entry) =>
          entry.workspaceId === workspaceId && entry.requestId === requestId,
      );
      if (index === -1) return null;
      const existing = requests[index];
      if (existing === undefined) return null;
      const updated: ClarificationRequestDto = {
        ...existing,
        status: "Answered",
        answeredAt: new Date().toISOString(),
        answers,
      };
      requests[index] = updated;
      return updated;
    },
    dismiss: ({ workspaceId, requestId }) => {
      const index = requests.findIndex(
        (entry) =>
          entry.workspaceId === workspaceId && entry.requestId === requestId,
      );
      if (index === -1) return null;
      const existing = requests[index];
      if (existing === undefined) return null;
      const updated: ClarificationRequestDto = {
        ...existing,
        status: "Dismissed",
        dismissedAt: new Date().toISOString(),
      };
      requests[index] = updated;
      return updated;
    },
  };
};
