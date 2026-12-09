import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type { BlobStorePortService, EvidenceRecordRow } from "@arbor/ports";
import type {
  ProjectionReadError,
  VerificationEvidenceDetailView,
  VerificationViewDeps,
} from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  chunkSqlParams,
  type makeProjectionTxHelpers,
} from "./types-and-helpers.js";

const MAX_SUMMARY_CHARS = 8_000;
const MAX_EVIDENCE_DETAILS = 24;
const MAX_COMMAND_PREVIEW_CHARS = 240;
const MAX_EXCERPT_CHARS = 2_500;
const EXCERPT_HEAD_CHARS = 1_000;
const EXCERPT_TAIL_CHARS = 1_450;

interface ToolInvocationDetailRow {
  readonly invocation_id: string;
  readonly tool_name: string;
  readonly arguments_json: string;
  readonly settlement_kind: string | null;
  readonly result_ref: string | null;
  readonly observation_json: Uint8Array | string | null;
}

const boundHeadTail = (
  text: string,
): { readonly text: string; readonly truncated: boolean } => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_EXCERPT_CHARS) {
    return { text: trimmed, truncated: false };
  }
  const omitted = trimmed.length - EXCERPT_HEAD_CHARS - EXCERPT_TAIL_CHARS;
  return {
    text: `${trimmed.slice(0, EXCERPT_HEAD_CHARS)}\n...[${omitted} chars omitted]...\n${trimmed.slice(-EXCERPT_TAIL_CHARS)}`,
    truncated: true,
  };
};

const summarizeToolArguments = (
  toolName: string,
  argumentsJson: string,
): string | undefined => {
  if (argumentsJson.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(argumentsJson) as Readonly<
      Record<string, unknown>
    >;
    if (toolName === "shell" && typeof parsed.command === "string") {
      return parsed.command.length > MAX_COMMAND_PREVIEW_CHARS
        ? `${parsed.command.slice(0, MAX_COMMAND_PREVIEW_CHARS)}…`
        : parsed.command;
    }
    const target =
      typeof parsed.target === "object" && parsed.target !== null
        ? (parsed.target as Readonly<Record<string, unknown>>)
        : undefined;
    const rawTarget =
      typeof target?.path === "string"
        ? target.path
        : typeof parsed.path === "string"
          ? parsed.path
          : typeof parsed.pattern === "string"
            ? parsed.pattern
            : undefined;
    if (rawTarget === undefined) return undefined;
    return rawTarget.length > MAX_COMMAND_PREVIEW_CHARS
      ? `${rawTarget.slice(0, MAX_COMMAND_PREVIEW_CHARS)}…`
      : rawTarget;
  } catch {
    return undefined;
  }
};

const extractObservationExcerpt = (
  raw: Uint8Array | string | null,
): { readonly excerpt: string; readonly truncated: boolean } | undefined => {
  if (raw === null) return undefined;
  const decoded = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
  if (decoded.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(decoded) as {
      readonly observation?: {
        readonly text?: unknown;
        readonly truncated?: unknown;
      };
    };
    const obsText = parsed.observation?.text;
    if (typeof obsText === "string" && obsText.trim().length > 0) {
      const bounded = boundHeadTail(obsText);
      return {
        excerpt: bounded.text,
        truncated: bounded.truncated || parsed.observation?.truncated === true,
      };
    }
  } catch {
    // Fallback to raw decoded observation text below.
  }
  const bounded = boundHeadTail(decoded);
  return { excerpt: bounded.text, truncated: bounded.truncated };
};

const readBlobText = (
  blobs: Option.Option<BlobStorePortService>,
  ref: string | null | undefined,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    if (ref == null || Option.isNone(blobs)) return null;
    const bytes = yield* blobs.value
      .get(ref as never)
      .pipe(Effect.catchTag("BlobStoreError", () => Effect.succeed(null)));
    if (bytes === null) return null;
    const text = new TextDecoder().decode(bytes);
    return text.trim().length === 0 ? null : text;
  });

/** Build optional VerificationView readers that dereference verifier summary
 * blobs and recorded ToolObservation outputs without mutating domain schemas. */
export const buildVerificationEvidenceLoaders = (input: {
  readonly sql: Effect.Success<typeof SqlClient>;
  readonly inTx: ReturnType<typeof makeProjectionTxHelpers>["inTx"];
  readonly blobs: Option.Option<BlobStorePortService>;
}): Pick<VerificationViewDeps, "loadSummary" | "loadEvidenceDetails"> => {
  const { sql, inTx, blobs } = input;

  const loadSummary: NonNullable<VerificationViewDeps["loadSummary"]> = (
    summaryRef,
  ) =>
    readBlobText(blobs, summaryRef).pipe(
      Effect.map((decoded) =>
        decoded === null
          ? null
          : decoded.length > MAX_SUMMARY_CHARS
            ? `${decoded.slice(0, MAX_SUMMARY_CHARS)}…[truncated]`
            : decoded,
      ),
    );

  const loadEvidenceDetails: NonNullable<
    VerificationViewDeps["loadEvidenceDetails"]
  > = (evidenceRows: ReadonlyArray<EvidenceRecordRow>) =>
    Effect.gen(function* () {
      const capped = evidenceRows.slice(0, MAX_EVIDENCE_DETAILS);
      if (capped.length === 0) {
        return [] as ReadonlyArray<VerificationEvidenceDetailView>;
      }
      const invocationIds = [
        ...new Set(
          capped.flatMap((row) =>
            row.toolInvocationId == null ? [] : [String(row.toolInvocationId)],
          ),
        ),
      ];
      const invocationsById = new Map<string, ToolInvocationDetailRow>();
      if (invocationIds.length > 0) {
        const fetched = yield* inTx(
          Effect.gen(function* () {
            const rows: ToolInvocationDetailRow[] = [];
            for (const chunk of chunkSqlParams(invocationIds)) {
              const placeholders = chunk.map(() => "?").join(", ");
              const chunkRows = yield* withSerializedSqliteRead(
                sql,
                sql.unsafe<ToolInvocationDetailRow>(
                  `SELECT invocation_id, tool_name, arguments_json, settlement_kind, result_ref, observation_json
                   FROM tool_invocations
                   WHERE invocation_id IN (${placeholders})`,
                  [...chunk],
                ),
              );
              rows.push(...chunkRows);
            }
            return rows;
          }),
        );
        for (const row of fetched) {
          invocationsById.set(row.invocation_id, row);
        }
      }

      const details: VerificationEvidenceDetailView[] = [];
      for (const row of capped) {
        const invocation =
          row.toolInvocationId == null
            ? undefined
            : invocationsById.get(String(row.toolInvocationId));
        const toolName = invocation?.tool_name;
        const status = invocation?.settlement_kind ?? undefined;
        const commandPreview =
          invocation === undefined
            ? undefined
            : summarizeToolArguments(
                invocation.tool_name,
                invocation.arguments_json,
              );
        let excerptInfo =
          invocation === undefined
            ? undefined
            : extractObservationExcerpt(invocation.observation_json);
        if (excerptInfo === undefined) {
          const fallbackText =
            (yield* readBlobText(blobs, row.artifactRef)) ??
            (yield* readBlobText(blobs, invocation?.result_ref));
          if (fallbackText !== null) {
            const bounded = boundHeadTail(fallbackText);
            excerptInfo = {
              excerpt: bounded.text,
              truncated: bounded.truncated,
            };
          }
        }
        details.push({
          evidenceId: row.evidenceId,
          criterionId: row.criterionId,
          kind: row.kind,
          recordedAt: row.recordedAt,
          ...(toolName !== undefined ? { toolName } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(commandPreview !== undefined ? { commandPreview } : {}),
          ...(excerptInfo !== undefined
            ? {
                excerpt: excerptInfo.excerpt,
                truncated: excerptInfo.truncated,
              }
            : {}),
        });
      }
      return details;
    }) as Effect.Effect<
      ReadonlyArray<VerificationEvidenceDetailView>,
      ProjectionReadError
    >;

  return { loadSummary, loadEvidenceDetails };
};
