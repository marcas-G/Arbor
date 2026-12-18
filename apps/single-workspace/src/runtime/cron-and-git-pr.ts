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
  CronScheduleRuleDto,
  GitPullRequestSummaryDto,
} from "@arbor/api-contracts";

/**
 * Standard 5-field Cron Work Scheduler & GitHub REST PR Workflow client
 * (Issue 218). Uses pure JS cron evaluation + `fetch` (zero `node:child_process`).
 */

const matchesCronField = (
  expr: string,
  value: number,
  min: number,
  max: number,
): boolean => {
  for (const part of expr.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "*") return true;
    const stepMatch = /^(\*|\d+-\d+)\/(\d+)$/u.exec(trimmed);
    if (stepMatch !== null) {
      const step = Number.parseInt(stepMatch[2] ?? "1", 10);
      if (step <= 0) continue;
      if (stepMatch[1] === "*") {
        if ((value - min) % step === 0) return true;
        continue;
      }
      const [loStr, hiStr] = (stepMatch[1] ?? "").split("-");
      const lo = Number.parseInt(loStr ?? "0", 10);
      const hi = Number.parseInt(hiStr ?? "0", 10);
      if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
      continue;
    }
    const rangeMatch = /^(\d+)-(\d+)$/u.exec(trimmed);
    if (rangeMatch !== null) {
      const lo = Number.parseInt(rangeMatch[1] ?? "0", 10);
      const hi = Number.parseInt(rangeMatch[2] ?? "0", 10);
      if (value >= lo && value <= hi) return true;
      continue;
    }
    const exact = Number.parseInt(trimmed, 10);
    if (exact >= min && exact <= max && exact === value) return true;
  }
  return false;
};

export const matchesCronExpression = (
  cronExpression: string,
  date: Date,
): boolean => {
  const fields = cronExpression.trim().split(/\s+/u);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return (
    matchesCronField(minF, date.getUTCMinutes(), 0, 59) &&
    matchesCronField(hourF, date.getUTCHours(), 0, 23) &&
    matchesCronField(domF, date.getUTCDate(), 1, 31) &&
    matchesCronField(monF, date.getUTCMonth() + 1, 1, 12) &&
    matchesCronField(dowF, date.getUTCDay(), 0, 6)
  );
};

const CRON_PART_RE = /^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/u;

export const isValidCronExpression = (cronExpression: string): boolean => {
  const fields = cronExpression.trim().split(/\s+/u);
  if (fields.length !== 5) return false;
  const bounds: ReadonlyArray<readonly [number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ];
  for (let i = 0; i < 5; i += 1) {
    const field = fields[i] ?? "";
    const [min, max] = bounds[i] as readonly [number, number];
    const parts = field.split(",");
    if (parts.length === 0) return false;
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!CRON_PART_RE.test(part)) return false;
      const [base, stepStr] = part.split("/");
      if (stepStr !== undefined) {
        const step = Number.parseInt(stepStr, 10);
        if (!Number.isInteger(step) || step <= 0) return false;
      }
      if (base === "*") continue;
      const range = (base ?? "").split("-");
      if (range.length === 1) {
        const val = Number.parseInt(range[0] ?? "", 10);
        if (!Number.isInteger(val) || val < min || val > max) return false;
      } else if (range.length === 2) {
        const lo = Number.parseInt(range[0] ?? "", 10);
        const hi = Number.parseInt(range[1] ?? "", 10);
        if (
          !Number.isInteger(lo) ||
          !Number.isInteger(hi) ||
          lo < min ||
          hi > max ||
          lo > hi
        ) {
          return false;
        }
      } else {
        return false;
      }
    }
  }
  return true;
};

export const cronUtcMinuteBucket = (dateOrIso: Date | string): string => {
  const date = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 16);
};

const isCronRuleDueInMinute = (
  rule: CronScheduleRuleDto,
  now: Date,
): boolean => {
  if (!rule.enabled || !matchesCronExpression(rule.cronExpression, now)) {
    return false;
  }
  const currentBucket = cronUtcMinuteBucket(now);
  if (currentBucket.length === 0) return false;
  if (
    typeof rule.lastRunAt === "string" &&
    cronUtcMinuteBucket(rule.lastRunAt) === currentBucket
  ) {
    return false;
  }
  return true;
};

export interface CronScheduleStore {
  readonly list: () => ReadonlyArray<CronScheduleRuleDto>;
  readonly upsert: (input: {
    readonly id?: string;
    readonly name: string;
    readonly workspaceId: string;
    readonly cronExpression: string;
    readonly prompt: string;
    readonly enabled?: boolean;
  }) => CronScheduleRuleDto;
  readonly markRan: (
    id: string,
    ranAtIso: string,
  ) => CronScheduleRuleDto | null;
  readonly claimDue: (now: Date) => ReadonlyArray<CronScheduleRuleDto>;
  readonly remove: (id: string) => ReadonlyArray<CronScheduleRuleDto>;
  readonly dueAt: (now: Date) => ReadonlyArray<CronScheduleRuleDto>;
}

export const makeCronScheduleStore = (
  hostConfigDir: string,
): CronScheduleStore => {
  const filePath = join(hostConfigDir, "cron-schedules.json");

  const readAll = (): ReadonlyArray<CronScheduleRuleDto> => {
    if (!existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
        readonly schedules?: ReadonlyArray<CronScheduleRuleDto>;
      };
      return Array.isArray(parsed.schedules) ? parsed.schedules : [];
    } catch {
      return [];
    }
  };

  const persist = (schedules: ReadonlyArray<CronScheduleRuleDto>): void => {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify({ schedules }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, filePath);
  };

  return {
    list: readAll,
    upsert: (input) => {
      const existing = readAll();
      const id = input.id ?? `cron_${randomUUID().slice(0, 10)}`;
      const prior = existing.find((s) => s.id === id);
      const nextRule: CronScheduleRuleDto = {
        id,
        name: input.name.trim() || id,
        workspaceId: input.workspaceId,
        cronExpression: input.cronExpression.trim(),
        prompt: input.prompt.trim(),
        enabled: input.enabled !== false,
        lastRunAt: prior?.lastRunAt ?? null,
      };
      persist([...existing.filter((s) => s.id !== id), nextRule]);
      return nextRule;
    },
    markRan: (id, ranAtIso) => {
      const existing = readAll();
      const target = existing.find((s) => s.id === id);
      if (target === undefined) return null;
      const updated: CronScheduleRuleDto = { ...target, lastRunAt: ranAtIso };
      persist(existing.map((s) => (s.id === id ? updated : s)));
      return updated;
    },
    claimDue: (now) => {
      const existing = readAll();
      const dueIds = new Set(
        existing
          .filter((rule) => isCronRuleDueInMinute(rule, now))
          .map((rule) => rule.id),
      );
      if (dueIds.size === 0) return [];
      const ranAtIso = now.toISOString();
      const next = existing.map((rule) =>
        dueIds.has(rule.id) ? { ...rule, lastRunAt: ranAtIso } : rule,
      );
      persist(next);
      return next.filter((rule) => dueIds.has(rule.id));
    },
    remove: (id) => {
      const next = readAll().filter((s) => s.id !== id);
      persist(next);
      return next;
    },
    dueAt: (now) =>
      readAll().filter((rule) => isCronRuleDueInMinute(rule, now)),
  };
};

export type GitHubFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

export const createGitHubPullRequest = async (input: {
  readonly owner: string;
  readonly repo: string;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: GitHubFetch;
}): Promise<GitPullRequestSummaryDto> => {
  const fetchFn: GitHubFetch =
    input.fetchImpl ??
    ((url, init) => fetch(url, init) as ReturnType<GitHubFetch>);
  const apiBase = (input.apiBaseUrl ?? "https://api.github.com").replace(
    /\/+$/u,
    "",
  );
  const res = await fetchFn(
    `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "arbor-agent",
      },
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
      }),
    },
  );
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(
      `GitHub PR creation failed (${res.status}): ${raw.slice(0, 240)}`,
    );
  }
  const parsed = JSON.parse(raw) as {
    readonly number: number;
    readonly title: string;
    readonly state: string;
    readonly html_url: string;
    readonly head?: { readonly ref?: string };
    readonly base?: { readonly ref?: string };
  };
  return {
    number: parsed.number,
    title: parsed.title,
    state: parsed.state,
    htmlUrl: parsed.html_url,
    headBranch: parsed.head?.ref ?? input.head,
    baseBranch: parsed.base?.ref ?? input.base,
  };
};
