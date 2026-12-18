import type { ProjectId, Work, WorkId, WorkspaceId } from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  type OutcomeUnknownAttentionDetail,
  projectionReadError,
} from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

interface ExecutionOutcomeRow {
  readonly execution_id: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly episode_kind: string | null;
  readonly episode_ref: string | null;
  readonly episode_revision: number | null;
  readonly settlement_kind: string | null;
  readonly settlement_json: string | null;
  readonly settled_at: string | null;
}

interface WorkSummaryRow {
  readonly work_id: string;
  readonly lifecycle: Work["lifecycle"];
  readonly revision: number;
}

interface DispositionActionRow {
  readonly execution_id: string;
  readonly action_id: string;
}

interface EscalationEventRow {
  readonly aggregate_ref: string;
  readonly payload_json: string;
}

interface ToolInvocationSummaryRow {
  readonly invocation_id: string;
  readonly tool_name: string;
  readonly arguments_json: string | null;
}

const parseSettlementInvocationRefs = (
  settlementKind: string | null,
  settlementJson: string | null,
): ReadonlyArray<string> => {
  if (settlementKind !== "OutcomeUnknown" || settlementJson === null) return [];
  try {
    const parsed = JSON.parse(settlementJson) as {
      readonly reconciliation?: {
        readonly invocationRefs?: ReadonlyArray<unknown>;
      };
    };
    const refs = parsed?.reconciliation?.invocationRefs;
    if (!Array.isArray(refs)) return [];
    return refs.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
  } catch {
    return [];
  }
};

const parseEventRefs = (
  payloadJson: string,
): {
  readonly refs: ReadonlyArray<string>;
  readonly fingerprint: string | undefined;
} => {
  try {
    const parsed = JSON.parse(payloadJson) as {
      readonly refs?: ReadonlyArray<unknown>;
      readonly invocationRefsFingerprint?: unknown;
    };
    const refs = Array.isArray(parsed?.refs)
      ? parsed.refs.filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
      : [];
    const fingerprint =
      typeof parsed?.invocationRefsFingerprint === "string" &&
      parsed.invocationRefsFingerprint.length > 0
        ? parsed.invocationRefsFingerprint
        : undefined;
    return { refs, fingerprint };
  } catch {
    return { refs: [], fingerprint: undefined };
  }
};

const formatInvocationSummary = (
  row: ToolInvocationSummaryRow | undefined,
): string | undefined => {
  if (row === undefined) return undefined;
  let preview = "";
  if (typeof row.arguments_json === "string" && row.arguments_json.length > 0) {
    try {
      const parsed = JSON.parse(row.arguments_json) as Record<string, unknown>;
      const command =
        typeof parsed.command === "string"
          ? parsed.command
          : typeof parsed.path === "string"
            ? parsed.path
            : undefined;
      if (command !== undefined && command.trim().length > 0) {
        preview = command.replace(/\s+/gu, " ").trim().slice(0, 140);
      }
    } catch {
      // ignore unparseable arguments_json
    }
  }
  return preview.length > 0
    ? `${row.tool_name}: ${preview}`
    : `${row.tool_name} (${row.invocation_id})`;
};

export const buildOutcomeUnknownDetailReaders = (sql: SqlClient) => {
  const resolveOutcomeUnknownDetails = (
    projectId: ProjectId,
    executionIds: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const uniqueExecIds = Array.from(
        new Set(executionIds.filter((id) => id.length > 0)),
      );
      const out = new Map<string, OutcomeUnknownAttentionDetail>();
      if (uniqueExecIds.length === 0) return out;

      const placeholders = uniqueExecIds.map(() => "?").join(", ");
      const tableRows = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{ readonly name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('outcome_unknown_dispositions', 'tool_invocations')",
        ),
      ).pipe(Effect.mapError((cause) => projectionReadError(cause)));
      const existingTables = new Set(tableRows.map((row) => row.name));
      const [execRows, dispositionRows, eventRows] =
        yield* withSerializedSqliteRead(
          sql,
          Effect.all([
            sql.unsafe<ExecutionOutcomeRow>(
              `SELECT execution_id, project_id, workspace_id, episode_kind,
                    episode_ref, episode_revision, settlement_kind,
                    settlement_json, settled_at
               FROM executions
              WHERE project_id = ?
                AND execution_id IN (${placeholders})`,
              [projectId, ...uniqueExecIds],
            ),
            existingTables.has("outcome_unknown_dispositions")
              ? sql.unsafe<DispositionActionRow>(
                  `SELECT execution_id, action_id
                   FROM outcome_unknown_dispositions
                  WHERE project_id = ?
                    AND execution_id IN (${placeholders})`,
                  [projectId, ...uniqueExecIds],
                )
              : Effect.succeed<ReadonlyArray<DispositionActionRow>>([]),
            sql.unsafe<EscalationEventRow>(
              `SELECT aggregate_ref, payload_json
               FROM domain_events
              WHERE project_id = ?
                AND event_type = 'ReconciliationEscalated'
                AND aggregate_ref IN (${placeholders})
              ORDER BY sequence DESC`,
              [projectId, ...uniqueExecIds],
            ),
          ]),
        ).pipe(Effect.mapError((cause) => projectionReadError(cause)));

      const workIds = Array.from(
        new Set(
          execRows
            .filter(
              (row) =>
                row.episode_kind === "WorkEpisode" &&
                typeof row.episode_ref === "string" &&
                row.episode_ref.length > 0,
            )
            .map((row) => row.episode_ref as string),
        ),
      );
      const workById = new Map<string, WorkSummaryRow>();
      if (workIds.length > 0) {
        const workPlaceholders = workIds.map(() => "?").join(", ");
        const works = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<WorkSummaryRow>(
            `SELECT work_id, lifecycle, revision
               FROM works
              WHERE project_id = ?
                AND work_id IN (${workPlaceholders})`,
            [projectId, ...workIds],
          ),
        ).pipe(Effect.mapError((cause) => projectionReadError(cause)));
        for (const row of works) {
          workById.set(row.work_id, row);
        }
      }

      const resolvedByExec = new Map<string, Set<string>>();
      for (const row of dispositionRows) {
        let set = resolvedByExec.get(row.execution_id);
        if (set === undefined) {
          set = new Set<string>();
          resolvedByExec.set(row.execution_id, set);
        }
        set.add(row.action_id);
      }

      const eventMetaByExec = new Map<
        string,
        {
          readonly refs: ReadonlyArray<string>;
          readonly fingerprint?: string | undefined;
        }
      >();
      for (const row of eventRows) {
        if (eventMetaByExec.has(row.aggregate_ref)) continue;
        eventMetaByExec.set(
          row.aggregate_ref,
          parseEventRefs(row.payload_json),
        );
      }

      const allActionIds = new Set<string>();
      const prepared: Array<{
        readonly exec: ExecutionOutcomeRow;
        readonly settlementRefs: ReadonlyArray<string>;
        readonly unresolvedRefs: ReadonlyArray<string>;
        readonly actionId: string;
        readonly work: WorkSummaryRow | undefined;
      }> = [];

      for (const exec of execRows) {
        const settlementRefs = parseSettlementInvocationRefs(
          exec.settlement_kind,
          exec.settlement_json,
        );
        const eventMeta = eventMetaByExec.get(exec.execution_id);
        const allRefs =
          settlementRefs.length > 0
            ? settlementRefs
            : eventMeta !== undefined && eventMeta.refs.length > 0
              ? eventMeta.refs
              : eventMeta?.fingerprint !== undefined
                ? [eventMeta.fingerprint]
                : [];
        const resolved = resolvedByExec.get(exec.execution_id);
        const unresolvedRefs = allRefs.filter(
          (ref) => resolved === undefined || !resolved.has(ref),
        );
        const effectiveRefs =
          unresolvedRefs.length > 0 ? unresolvedRefs : allRefs;
        const actionId =
          effectiveRefs[0] ?? eventMeta?.fingerprint ?? exec.execution_id;
        allActionIds.add(actionId);
        const work =
          exec.episode_kind === "WorkEpisode" && exec.episode_ref !== null
            ? workById.get(exec.episode_ref)
            : undefined;
        prepared.push({
          exec,
          settlementRefs,
          unresolvedRefs: effectiveRefs,
          actionId,
          work,
        });
      }

      const invocationById = new Map<string, ToolInvocationSummaryRow>();
      const actionIdList = Array.from(allActionIds);
      if (actionIdList.length > 0 && existingTables.has("tool_invocations")) {
        const invPlaceholders = actionIdList.map(() => "?").join(", ");
        const invRows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<ToolInvocationSummaryRow>(
            `SELECT invocation_id, tool_name, arguments_json
               FROM tool_invocations
              WHERE invocation_id IN (${invPlaceholders})`,
            actionIdList,
          ),
        ).pipe(Effect.mapError((cause) => projectionReadError(cause)));
        for (const row of invRows) {
          invocationById.set(row.invocation_id, row);
        }
      }

      for (const entry of prepared) {
        const workId =
          entry.exec.episode_kind === "WorkEpisode" &&
          typeof entry.exec.episode_ref === "string" &&
          entry.exec.episode_ref.length > 0
            ? (entry.exec.episode_ref as WorkId)
            : undefined;
        const workLifecycle = entry.work?.lifecycle;
        const targetWorkRevision =
          entry.exec.episode_revision !== null
            ? Number(entry.exec.episode_revision)
            : entry.work !== undefined
              ? Number(entry.work.revision)
              : undefined;
        const canUseCanonicalCommand =
          workId !== undefined &&
          workLifecycle === "Open" &&
          entry.exec.settlement_kind === "OutcomeUnknown" &&
          entry.settlementRefs.includes(entry.actionId);
        const actionSummary = formatInvocationSummary(
          invocationById.get(entry.actionId),
        );
        out.set(entry.exec.execution_id, {
          executionId: entry.exec.execution_id,
          actionId: entry.actionId,
          invocationRefs: entry.unresolvedRefs,
          ...(workId === undefined ? {} : { workId }),
          ...(workLifecycle === undefined ? {} : { workLifecycle }),
          ...(targetWorkRevision === undefined ? {} : { targetWorkRevision }),
          ...(actionSummary === undefined ? {} : { actionSummary }),
          canUseCanonicalCommand,
        });
      }

      return out;
    });

  const findOutcomeUnknownForWork = (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly workId: WorkId;
    readonly workRevision: number;
  }) =>
    Effect.gen(function* () {
      const execRows = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly execution_id: string;
          readonly settlement_json: string | null;
        }>(
          `SELECT execution_id, settlement_json
             FROM executions
            WHERE project_id = ?
              AND workspace_id = ?
              AND episode_kind = 'WorkEpisode'
              AND episode_ref = ?
              AND episode_revision = ?
              AND settlement_kind = 'OutcomeUnknown'
            ORDER BY COALESCE(settled_at, admitted_at) DESC, execution_id DESC
            LIMIT 5`,
          [
            input.projectId,
            input.workspaceId,
            input.workId,
            input.workRevision,
          ],
        ),
      ).pipe(Effect.mapError((cause) => projectionReadError(cause)));

      if (execRows.length === 0) {
        return Option.none<OutcomeUnknownAttentionDetail>();
      }
      const execIds = execRows.map((row) => row.execution_id);
      const placeholders = execIds.map(() => "?").join(", ");
      const resolvedEvents = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly aggregate_ref: string;
          readonly payload_json: string;
        }>(
          `SELECT aggregate_ref, payload_json
             FROM domain_events
            WHERE project_id = ?
              AND event_type = 'OutcomeUnknownResolved'
              AND aggregate_ref IN (${placeholders})`,
          [input.projectId, ...execIds],
        ),
      ).pipe(Effect.mapError((cause) => projectionReadError(cause)));
      const fullyResolved = new Set<string>();
      for (const evt of resolvedEvents) {
        try {
          const parsed = JSON.parse(evt.payload_json) as {
            readonly allActionsResolved?: unknown;
          };
          if (parsed?.allActionsResolved !== false) {
            fullyResolved.add(evt.aggregate_ref);
          }
        } catch {
          fullyResolved.add(evt.aggregate_ref);
        }
      }
      const pendingExecIds = execIds.filter((id) => !fullyResolved.has(id));
      if (pendingExecIds.length === 0) {
        return Option.none<OutcomeUnknownAttentionDetail>();
      }
      const details = yield* resolveOutcomeUnknownDetails(
        input.projectId,
        pendingExecIds,
      );
      const firstId = pendingExecIds[0];
      if (firstId === undefined) {
        return Option.none<OutcomeUnknownAttentionDetail>();
      }
      const detail = details.get(firstId);
      return detail === undefined ? Option.none() : Option.some(detail);
    });

  return {
    resolveOutcomeUnknownDetails,
    findOutcomeUnknownForWork,
  };
};
