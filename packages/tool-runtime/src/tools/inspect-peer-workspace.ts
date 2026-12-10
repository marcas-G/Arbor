import type { ProjectId, WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";

const DEFAULT_MAX_DIFF_CHARS = 8_000;
const HARD_MAX_DIFF_CHARS = 12_000;

export interface PeerWorkspaceSnapshot {
  readonly workspaceId: WorkspaceId;
  readonly name: string;
  readonly parentWorkspaceId: WorkspaceId | null;
  readonly currentWorkObjective: string | null;
  readonly changedPaths: ReadonlyArray<string>;
  readonly diffExcerpt?: string | undefined;
}

export interface PeerWorkspaceReader {
  readonly listPeersInProject: (input: {
    readonly projectId: ProjectId;
    readonly requesterWorkspaceId: WorkspaceId;
  }) => Effect.Effect<ReadonlyArray<PeerWorkspaceSnapshot>>;
  readonly inspectPeerInProject: (input: {
    readonly projectId: ProjectId;
    readonly requesterWorkspaceId: WorkspaceId;
    readonly targetWorkspaceId: string;
    readonly includeDiff: boolean;
    readonly maxDiffChars: number;
  }) => Effect.Effect<PeerWorkspaceSnapshot | null>;
}

interface ParsedInspectPeerArgs {
  readonly workspaceId?: string;
  readonly includeDiff: boolean;
  readonly maxDiffChars: number;
}

const parseInspectPeerArgs = (
  argumentsJson: string,
):
  | { readonly ok: true; readonly args: ParsedInspectPeerArgs }
  | { readonly ok: false; readonly reason: string } => {
  let raw: unknown;
  try {
    raw = argumentsJson.trim().length === 0 ? {} : JSON.parse(argumentsJson);
  } catch {
    return {
      ok: false,
      reason: "inspect_peer_workspace arguments are not valid JSON",
    };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "inspect_peer_workspace arguments must be a JSON object",
    };
  }
  const obj = raw as Record<string, unknown>;
  let workspaceId: string | undefined;
  if (obj.workspaceId !== undefined) {
    if (
      typeof obj.workspaceId !== "string" ||
      obj.workspaceId.trim().length === 0
    ) {
      return { ok: false, reason: "workspaceId must be a non-empty string" };
    }
    workspaceId = obj.workspaceId.trim();
  }
  const includeDiff = obj.includeDiff === true;
  let maxDiffChars = DEFAULT_MAX_DIFF_CHARS;
  if (obj.maxDiffChars !== undefined) {
    if (
      typeof obj.maxDiffChars !== "number" ||
      !Number.isInteger(obj.maxDiffChars) ||
      obj.maxDiffChars < 200
    ) {
      return {
        ok: false,
        reason: "maxDiffChars must be an integer >= 200",
      };
    }
    maxDiffChars = Math.min(obj.maxDiffChars, HARD_MAX_DIFF_CHARS);
  }
  return {
    ok: true,
    args: {
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      includeDiff,
      maxDiffChars,
    },
  };
};

const jsonResult = (
  tag: "Success" | "ExpectedFailure",
  payload: Record<string, unknown>,
  truncated = false,
): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: tag },
    observation: boundedJsonObservation(() => ({ value: payload, truncated }), {
      fullRawText: rawText,
    }),
    resultRef: null,
  };
};

/**
 * Built-in ReadOnly tool `inspect_peer_workspace@1`:
 * Gives Parent and Child Workspaces pure factual read-only visibility into
 * sibling/parent/child workspaces in the SAME project (objectives, changed
 * paths, and optional bounded diff) without imposing locks or workflow rails.
 */
export const makeInspectPeerWorkspaceExecutor = (
  reader: PeerWorkspaceReader,
): ToolExecutor => ({
  name: "inspect_peer_workspace",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, context }): Effect.Effect<ToolExecutionResult> =>
    Effect.gen(function* () {
      const parsed = parseInspectPeerArgs(intent.argumentsJson);
      if (!parsed.ok) {
        return jsonResult("ExpectedFailure", {
          error: "InvalidToolArguments",
          reason: parsed.reason,
        });
      }

      if (parsed.args.workspaceId === undefined) {
        const peers = yield* reader.listPeersInProject({
          projectId: context.projectId,
          requesterWorkspaceId: context.workspaceId,
        });
        return jsonResult("Success", {
          projectId: context.projectId,
          peerCount: peers.length,
          peers: peers.map((p) => ({
            workspaceId: p.workspaceId,
            name: p.name,
            parentWorkspaceId: p.parentWorkspaceId,
            currentWorkObjective: p.currentWorkObjective,
            changedPaths: p.changedPaths,
          })),
        });
      }

      const peer = yield* reader.inspectPeerInProject({
        projectId: context.projectId,
        requesterWorkspaceId: context.workspaceId,
        targetWorkspaceId: parsed.args.workspaceId,
        includeDiff: parsed.args.includeDiff,
        maxDiffChars: parsed.args.maxDiffChars,
      });

      if (peer === null) {
        return jsonResult("ExpectedFailure", {
          error: "AuthorityDenied",
          reason:
            "Peer workspace not found in the current project (cross-project inspection is denied)",
        });
      }

      const diffTruncated =
        peer.diffExcerpt !== undefined &&
        peer.diffExcerpt.length > parsed.args.maxDiffChars;
      const clippedDiff = diffTruncated
        ? `${peer.diffExcerpt?.slice(0, parsed.args.maxDiffChars)}\n...[truncated]`
        : peer.diffExcerpt;

      return jsonResult(
        "Success",
        {
          workspaceId: peer.workspaceId,
          name: peer.name,
          parentWorkspaceId: peer.parentWorkspaceId,
          currentWorkObjective: peer.currentWorkObjective,
          changedPaths: peer.changedPaths,
          ...(clippedDiff !== undefined ? { diffExcerpt: clippedDiff } : {}),
        },
        diffTruncated,
      );
    }),
});
