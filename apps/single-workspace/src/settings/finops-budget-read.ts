import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { estimateTurnCostUsd } from "@arbor/model-context";
import {
  listAttemptUsageByProject,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import {
  type FinOpsBudgetCapSettings,
  type FinOpsBudgetReadError,
  FinOpsBudgetReadPort,
  type FinOpsBudgetReadPortService,
  type FinOpsUsageScopeQuery,
  type FinOpsUsageTotals,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

const DEFAULT_FINOPS_BUDGET_CAP_SETTINGS: FinOpsBudgetCapSettings = {
  maxWorkCostUsd: null,
  maxDailyCostUsd: null,
  maxWorkTokens: null,
  warningRatio: 0.8,
};

const finopsReadError = (
  operation: string,
  cause: unknown,
): FinOpsBudgetReadError => ({
  _tag: "FinOpsBudgetReadError",
  operation,
  cause,
});

const positiveFiniteOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;

const positiveIntOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;

export const readFinOpsBudgetCapSettingsFile = (
  dataDir: string | undefined,
): Effect.Effect<FinOpsBudgetCapSettings, FinOpsBudgetReadError> =>
  Effect.try({
    try: () => {
      if (dataDir === undefined) {
        return DEFAULT_FINOPS_BUDGET_CAP_SETTINGS;
      }
      const filePath = join(dataDir, "finops-budget-settings.json");
      let fd: number;
      try {
        fd = openSync(
          filePath,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return DEFAULT_FINOPS_BUDGET_CAP_SETTINGS;
        }
        throw error;
      }
      let raw: string;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
          throw new Error("finops-budget-settings.json must be a regular file");
        }
        if (stat.size > 1024 * 1024) {
          throw new Error("finops-budget-settings.json exceeds 1 MiB limit");
        }
        raw = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error("finops-budget-settings.json root must be an object");
      }
      const rec = parsed as Record<string, unknown>;
      const ratioRaw = rec.warningRatio;
      const warningRatio =
        typeof ratioRaw === "number" &&
        Number.isFinite(ratioRaw) &&
        ratioRaw >= 0.5 &&
        ratioRaw < 1
          ? ratioRaw
          : 0.8;
      return {
        maxWorkCostUsd: positiveFiniteOrNull(rec.maxWorkCostUsd),
        maxDailyCostUsd: positiveFiniteOrNull(rec.maxDailyCostUsd),
        maxWorkTokens: positiveIntOrNull(rec.maxWorkTokens),
        warningRatio,
      };
    },
    catch: (cause) => finopsReadError("readBudgetCapSettings", cause),
  });

const utcDayStartIso = (): string =>
  `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;

const roundUsd = (value: number): number => Number(value.toFixed(6));

export const makeFinOpsBudgetReadService = (input: {
  readonly dataDir?: string | undefined;
  readonly sql: SqlClient;
  readonly resolveWireModelName?:
    | ((modelRef: string) => string | undefined)
    | undefined;
}): FinOpsBudgetReadPortService => {
  const readBudgetCapSettings = () =>
    readFinOpsBudgetCapSettingsFile(input.dataDir);

  const readUsageTotals = (
    query: FinOpsUsageScopeQuery,
  ): Effect.Effect<FinOpsUsageTotals, FinOpsBudgetReadError> =>
    Effect.gen(function* () {
      const attemptRows = yield* listAttemptUsageByProject(
        input.sql,
        query.projectId,
      ).pipe(
        Effect.mapError((cause) => finopsReadError("readUsageTotals", cause)),
      );

      const workExecutionIds = new Set<string>();
      if (query.workId !== undefined) {
        const execRows = yield* withSerializedSqliteRead(
          input.sql,
          input.sql.unsafe<{ readonly execution_id: string }>(
            "SELECT execution_id FROM executions WHERE project_id = ? AND episode_kind = 'WorkEpisode' AND episode_ref = ?",
            [query.projectId, query.workId],
          ),
        ).pipe(
          Effect.mapError((cause) => finopsReadError("readUsageTotals", cause)),
        );
        for (const row of execRows) {
          workExecutionIds.add(row.execution_id);
        }
      }

      const sinceIso = query.sinceIso ?? utcDayStartIso();
      let workTokens = 0;
      let workCostUsd = 0;
      let dailyCostUsd = 0;
      let projectTokens = 0;
      let projectCostUsd = 0;
      let workspaceTokens = 0;
      let workspaceCostUsd = 0;

      for (const row of attemptRows) {
        const usageInput = {
          inputTokens: row.usage.inputTokens,
          outputTokens: row.usage.outputTokens,
          ...(row.usage.reasoningTokens != null
            ? { reasoningTokens: row.usage.reasoningTokens }
            : {}),
          ...(row.usage.cacheReadTokens != null
            ? { cacheReadTokens: row.usage.cacheReadTokens }
            : {}),
          ...(row.usage.cacheWriteTokens != null
            ? { cacheWriteTokens: row.usage.cacheWriteTokens }
            : {}),
        };
        const primaryEstimate = estimateTurnCostUsd(
          row.wireModelName ?? row.modelRef,
          usageInput,
        );
        const mappedWireModel = !primaryEstimate.known
          ? input.resolveWireModelName?.(row.modelRef)
          : undefined;
        const cost = (
          mappedWireModel !== undefined && mappedWireModel.length > 0
            ? estimateTurnCostUsd(mappedWireModel, usageInput)
            : primaryEstimate
        ).estimatedUsd;
        const tokens = row.totalTokens;
        projectTokens += tokens;
        projectCostUsd += cost;
        if (
          query.workspaceId !== undefined &&
          row.workspaceId === query.workspaceId
        ) {
          workspaceTokens += tokens;
          workspaceCostUsd += cost;
        }
        if (workExecutionIds.has(row.executionId)) {
          workTokens += tokens;
          workCostUsd += cost;
        }
        const timestamp = row.settledAt ?? row.startedAt;
        if (timestamp >= sinceIso) {
          dailyCostUsd += cost;
        }
      }

      return {
        workTokens,
        workCostUsd: roundUsd(workCostUsd),
        dailyCostUsd: roundUsd(dailyCostUsd),
        projectTokens,
        projectCostUsd: roundUsd(projectCostUsd),
        workspaceTokens,
        workspaceCostUsd: roundUsd(workspaceCostUsd),
      };
    });

  const readBudgetSnapshot = (query: FinOpsUsageScopeQuery) =>
    Effect.gen(function* () {
      const [settings, usage] = yield* Effect.all([
        readBudgetCapSettings(),
        readUsageTotals(query),
      ]);
      return { settings, usage };
    });

  return {
    readBudgetCapSettings,
    readUsageTotals,
    readBudgetSnapshot,
  };
};

export const FinOpsBudgetReadPortLive = (
  dataDir?: string,
  resolveWireModelName?: (modelRef: string) => string | undefined,
): Layer.Layer<FinOpsBudgetReadPort, never, SqlClient> =>
  Layer.effect(
    FinOpsBudgetReadPort,
    Effect.map(SqlClient, (sql) =>
      FinOpsBudgetReadPort.of(
        makeFinOpsBudgetReadService({ dataDir, sql, resolveWireModelName }),
      ),
    ),
  );
