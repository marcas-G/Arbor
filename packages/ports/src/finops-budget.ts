import type { ProjectId, WorkId, WorkspaceId } from "@arbor/domain";
import { Context, type Effect } from "effect";

/**
 * R2.4c FinOps budget cap configuration read at pre-turn admission.
 * Null thresholds mean no cap on that dimension.
 */
export interface FinOpsBudgetCapSettings {
  readonly maxWorkCostUsd: number | null;
  readonly maxDailyCostUsd: number | null;
  readonly maxWorkTokens: number | null;
  readonly warningRatio: number;
}

export interface FinOpsUsageScopeQuery {
  readonly projectId: ProjectId;
  readonly workspaceId?: WorkspaceId;
  readonly workId?: WorkId;
  /** Optional UTC ISO-8601 lower bound for `dailyCostUsd`. When omitted,
   * implementations use the current UTC day boundary (`00:00:00.000Z`). */
  readonly sinceIso?: string;
}

/**
 * Accumulated usage totals across all turns/attempts (including failed,
 * retried, timed-out, and cancelled attempts that reported usage).
 */
export interface FinOpsUsageTotals {
  readonly workTokens: number;
  readonly workCostUsd: number;
  readonly dailyCostUsd: number;
  readonly projectTokens: number;
  readonly projectCostUsd: number;
  readonly workspaceTokens: number;
  readonly workspaceCostUsd: number;
}

export interface FinOpsBudgetSnapshot {
  readonly settings: FinOpsBudgetCapSettings;
  readonly usage: FinOpsUsageTotals;
}

export interface FinOpsBudgetReadError {
  readonly _tag: "FinOpsBudgetReadError";
  readonly operation: string;
  readonly cause: unknown;
}

/**
 * Narrow read-only port for FinOps budget settings and accumulated token/USD
 * usage totals consumed during pre-turn admission (`evaluateFinOpsBudgetCap`).
 */
export interface FinOpsBudgetReadPortService {
  readonly readBudgetCapSettings: () => Effect.Effect<
    FinOpsBudgetCapSettings,
    FinOpsBudgetReadError
  >;
  readonly readUsageTotals: (
    query: FinOpsUsageScopeQuery,
  ) => Effect.Effect<FinOpsUsageTotals, FinOpsBudgetReadError>;
  readonly readBudgetSnapshot: (
    query: FinOpsUsageScopeQuery,
  ) => Effect.Effect<FinOpsBudgetSnapshot, FinOpsBudgetReadError>;
}

export class FinOpsBudgetReadPort extends Context.Service<
  FinOpsBudgetReadPort,
  FinOpsBudgetReadPortService
>()("arbor/FinOpsBudgetReadPort") {}
