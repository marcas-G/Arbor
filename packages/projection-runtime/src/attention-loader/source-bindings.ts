import type {
  ExecutionSettlement,
  ProjectId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { decodeExecutionEpisodeBinding } from "@arbor/domain";
import { Effect } from "effect";
import type { ProjectionReadResultError } from "../errors.js";
import type {
  AttentionProjectionIntegrityFailure,
  AttentionReadDeps,
  AttentionSourceExecutionBinding,
  AttentionSourceIntegrityKind,
  AttentionSourceIntegrityReason,
  WorkBoundAttentionReference,
} from "./types.js";

export const asRecord = (payload: unknown): Record<string, unknown> =>
  typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)
    : {};

export const isRuntimeSafetyStop = (
  settlement: ExecutionSettlement | null,
): boolean =>
  settlement !== null &&
  settlement._tag === "Interrupted" &&
  settlement.result._tag === "ControlledInterruption" &&
  settlement.result.reason === "RuntimeSafetyStop";

export const isValidInterruptedSettlement = (
  settlement: ExecutionSettlement | null,
): boolean =>
  settlement !== null &&
  settlement._tag === "Interrupted" &&
  (settlement.result._tag === "StopRequested" ||
    (settlement.result._tag === "ControlledInterruption" &&
      typeof settlement.result.reason === "string"));

export const integrityFailure = (input: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: string;
  readonly sourceKind: AttentionSourceIntegrityKind;
  readonly reasonCode: AttentionSourceIntegrityReason;
  readonly workId?: WorkId;
}): AttentionProjectionIntegrityFailure => {
  const safeDetails = {
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    executionId: input.executionId,
    sourceKind: input.sourceKind,
    reasonCode: input.reasonCode,
    ...(input.workId === undefined ? {} : { workId: input.workId }),
  };
  return {
    _tag: "ProjectionIntegrityFailure",
    code: "projection/unavailable",
    category: "unavailable",
    correlationId: null,
    retryDisposition: "non-retryable",
    safeDetails,
    ...input,
  };
};

const decodeAttentionSourceEpisode = (
  raw: string,
):
  | { readonly workId: string; readonly targetWorkRevision: number }
  | { readonly workspaceScoped: true }
  | { readonly reason: "EpisodeMalformed" | "EpisodeVersionUnsupported" } => {
  const supportedEpisodeTags = new Set([
    "WorkEpisode",
    "ConversationResponseEpisode",
    "InboxEpisode",
    "DecisionEpisode",
  ]);
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return { reason: "EpisodeMalformed" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { reason: "EpisodeMalformed" };
  }
  const tag = (value as { readonly _tag?: unknown })._tag;
  if (typeof tag !== "string") return { reason: "EpisodeMalformed" };
  const episode = decodeExecutionEpisodeBinding(value);
  if (episode === undefined) {
    return {
      reason: supportedEpisodeTags.has(tag)
        ? "EpisodeMalformed"
        : "EpisodeVersionUnsupported",
    };
  }
  if (episode._tag !== "WorkEpisode") return { workspaceScoped: true };
  return {
    workId: episode.workId,
    targetWorkRevision: episode.targetWorkRevision,
  };
};

const hasUnboundWorkColumns = (
  binding: AttentionSourceExecutionBinding,
): boolean =>
  binding.workId === null &&
  binding.workProjectId === null &&
  binding.workWorkspaceId === null &&
  binding.workRevision === null;

const validateExecutionBoundIdentity = (
  binding: AttentionSourceExecutionBinding,
  episodeJson: string,
): AttentionSourceIntegrityReason | undefined => {
  let identity: unknown;
  try {
    identity = JSON.parse(episodeJson);
  } catch {
    return "EpisodeMalformed";
  }
  if (
    typeof identity !== "object" ||
    identity === null ||
    Array.isArray(identity) ||
    Object.keys(identity).length !== 2 ||
    !("_tag" in identity) ||
    identity._tag !== "ExecutionBoundEpisode" ||
    !("executionId" in identity) ||
    identity.executionId !== binding.executionId
  ) {
    return "EpisodeMalformed";
  }
  if (!hasUnboundWorkColumns(binding)) {
    return "WorkScopeMismatch";
  }
  return undefined;
};

const validateSourceBinding = (
  projectId: ProjectId,
  source: WorkBoundAttentionReference,
  matching: ReadonlyArray<AttentionSourceExecutionBinding>,
):
  | { readonly active: boolean }
  | {
      readonly reasonCode: AttentionSourceIntegrityReason;
      readonly workId?: WorkId;
    } => {
  if (matching.length === 0) return { reasonCode: "SourceExecutionMissing" };
  if (matching.length !== 1) return { reasonCode: "SourceExecutionNonUnique" };
  const binding = matching[0];
  if (binding === undefined) return { reasonCode: "SourceExecutionMissing" };
  if (binding.projectId !== projectId)
    return { reasonCode: "SourceProjectMismatch" };
  if (binding.workspaceId !== source.workspaceId) {
    return {
      reasonCode:
        source.targetWorkspaceId === undefined
          ? "SourceWorkspaceMismatch"
          : "SourceTargetMismatch",
    };
  }
  if (
    source.targetWorkspaceId !== undefined &&
    source.targetWorkspaceId !== binding.workspaceId
  ) {
    return { reasonCode: "SourceTargetMismatch" };
  }
  if (binding.episodeJson === null) {
    return { reasonCode: "SourceEpisodeStateMissing" };
  }
  if (
    (source.sourceKind === "RuntimeSafetyEnvelope" ||
      source.sourceKind === "ReconciliationEscalated") &&
    binding.bindingKind === "execution_bound"
  ) {
    const reasonCode = validateExecutionBoundIdentity(
      binding,
      binding.episodeJson,
    );
    return reasonCode === undefined ? { active: true } : { reasonCode };
  }
  const episode = decodeAttentionSourceEpisode(binding.episodeJson);
  if ("reason" in episode) return { reasonCode: episode.reason };
  if ("workspaceScoped" in episode) {
    if (source.allowWorkspaceEpisode !== true) {
      return { reasonCode: "EpisodeVersionUnsupported" };
    }
    if (!hasUnboundWorkColumns(binding)) {
      return { reasonCode: "WorkScopeMismatch" };
    }
    return { active: true };
  }
  const workId = episode.workId as WorkId;
  if (binding.workId === null || binding.workRevision === null) {
    return { reasonCode: "WorkMissing", workId };
  }
  if (
    binding.workId !== episode.workId ||
    binding.workProjectId !== projectId ||
    binding.workWorkspaceId !== source.workspaceId
  ) {
    return { reasonCode: "WorkScopeMismatch", workId };
  }
  if (episode.targetWorkRevision > binding.workRevision) {
    return { reasonCode: "FutureWorkRevision", workId };
  }
  return { active: episode.targetWorkRevision === binding.workRevision };
};

export const activeWorkBoundExecutions = (
  projectId: ProjectId,
  references: ReadonlyArray<WorkBoundAttentionReference>,
  deps: AttentionReadDeps,
): Effect.Effect<ReadonlySet<string>, ProjectionReadResultError> =>
  Effect.gen(function* () {
    if (references.length === 0) return new Set<string>();
    const executionIds = [
      ...new Set(references.map((source) => source.executionId)),
    ];
    const bindings = yield* deps.listAttentionSourceExecutionBindings(
      projectId,
      executionIds,
    );
    const active = new Set<string>();
    for (const source of references) {
      const matching = bindings.filter(
        (binding) => binding.executionId === source.executionId,
      );
      const outcome = validateSourceBinding(projectId, source, matching);
      if ("reasonCode" in outcome) {
        return yield* Effect.fail(
          integrityFailure({
            projectId,
            workspaceId: source.workspaceId,
            executionId: source.executionId,
            sourceKind: source.sourceKind,
            reasonCode: outcome.reasonCode,
            ...(outcome.workId === undefined ? {} : { workId: outcome.workId }),
          }),
        );
      }
      if (outcome.active) active.add(source.executionId);
    }
    return active;
  });
