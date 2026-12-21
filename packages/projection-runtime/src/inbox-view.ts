import type { InboxEntry, ProjectId, WorkspaceId } from "@arbor/domain";
import type {
  ExecutableApprovalRecord,
  ModelFacingToolDefinition,
  RetryVerificationUnboundLegacyInboxProjection,
  UnifiedActionApprovalRecord,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { inspectApprovalArguments } from "./approval-inspection.js";
import type { ProjectionReadError } from "./errors.js";
import type {
  DomainApprovalInboxTargetView,
  ExecutableApprovalInboxTargetView,
  InboxUnconsumedEntryView,
} from "./views/shared.js";

export type { InboxUnconsumedEntryView };

// --- P10 `01` §1 Inbox view (P9 `05` §3.2; SD §7.4; P10 `05` §1 cores) --
//
// P6 owns inbox semantics; P10 owns the view/query face. The store is
// command-path maintained (not event-replayed), so the per-row watermark
// renders the journal sequence the row set is current as of — the read-
// time canonical lastSequence (admission commits in the same transaction
// as the journal append). Read-only.

/** Mirrors the frozen InboxViewRes core. */
export interface InboxViewView {
  readonly unconsumed: ReadonlyArray<InboxUnconsumedEntryView>;
}

export interface InboxViewDeps {
  readonly listUnconsumedInbox: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<InboxEntry>, ProjectionReadError>;
  readonly listUnboundLegacyInbox?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    ReadonlyArray<RetryVerificationUnboundLegacyInboxProjection>,
    ProjectionReadError
  >;
  readonly journalLastSequence: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectionReadError>;
  readonly projectIdOfWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ProjectId, ProjectionReadError>;
  /** Read-only, proven Executable-route ActionApproval lookup. */
  readonly findExecutableApproval: (
    approvalId: string,
  ) => Effect.Effect<
    Option.Option<ExecutableApprovalRecord>,
    ProjectionReadError
  >;
  /** Read-only Domain-route ActionApproval lookup (`dap:` inbox entries). */
  readonly findDomainApproval?: (
    approvalId: string,
  ) => Effect.Effect<
    Option.Option<UnifiedActionApprovalRecord>,
    ProjectionReadError
  >;
  /** Resolves the approved action's exact ToolDefinition hash through its
   * durable AgentLoopStep → ProviderTurn manifest binding. */
  readonly findToolDefinitionHash: (
    approval: ExecutableApprovalRecord,
  ) => Effect.Effect<Option.Option<string>, ProjectionReadError>;
  /** Resolves the unique project-catalogued tool definition for this exact
   * name/version/hash identity. Ambiguous, missing, or unavailable definitions
   * fail closed at the review boundary. */
  readonly resolveToolDefinition: (
    projectId: ProjectId,
    toolName: string,
    toolVersion: string,
    toolDefinitionHash: string,
  ) => Effect.Effect<
    Option.Option<ModelFacingToolDefinition>,
    ProjectionReadError
  >;
}

const REVIEW_UNAVAILABLE = {
  _tag: "ExecutableApprovalReviewUnavailable",
} as const;

const reviewUnavailable = (): Effect.Effect<never, ProjectionReadError> =>
  Effect.fail({ _tag: "ProjectionReadFailure", cause: REVIEW_UNAVAILABLE });

const approvalIdentityFromPrefixedInboxKey = (
  entryKey: string,
  prefix: "eap:" | "dap:",
): { readonly approvalId: string; readonly revision: number } | null => {
  if (!entryKey.startsWith(prefix)) return null;
  const separator = entryKey.lastIndexOf(":");
  if (separator <= prefix.length || separator === entryKey.length - 1) {
    return null;
  }
  const revisionText = entryKey.slice(separator + 1);
  if (!/^(0|[1-9]\d*)$/.test(revisionText)) return null;
  const revision = Number(revisionText);
  if (!Number.isSafeInteger(revision)) return null;
  return {
    approvalId: entryKey.slice(prefix.length, separator),
    revision,
  };
};

const approvalIdentityFromInboxKey = (entryKey: string) =>
  approvalIdentityFromPrefixedInboxKey(entryKey, "eap:");

const domainApprovalTarget = (
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  entry: InboxEntry,
  deps: InboxViewDeps,
): Effect.Effect<
  DomainApprovalInboxTargetView | undefined,
  ProjectionReadError
> =>
  Effect.gen(function* () {
    const identity = approvalIdentityFromPrefixedInboxKey(
      entry.entryKey,
      "dap:",
    );
    if (
      identity === null ||
      entry.kind !== "Governance" ||
      deps.findDomainApproval === undefined
    ) {
      return undefined;
    }
    const stored = yield* deps.findDomainApproval(identity.approvalId);
    if (Option.isNone(stored)) return undefined;
    const approval = stored.value;
    if (
      approval.routeKind !== "Domain" ||
      approval.approvalId !== identity.approvalId ||
      approval.revision !== identity.revision ||
      approval.state !== "Pending" ||
      approval.workspaceId !== workspaceId ||
      approval.projectId !== projectId ||
      approval.targetDomain === null ||
      approval.targetDomain.length === 0
    ) {
      return undefined;
    }
    let port = 443;
    let initiator: "sandbox-proxy" | "fetch" = "sandbox-proxy";
    try {
      const args = JSON.parse(approval.argumentsJson) as {
        readonly port?: unknown;
        readonly initiator?: unknown;
      };
      if (typeof args.port === "number" && Number.isSafeInteger(args.port)) {
        port = args.port;
      }
      if (args.initiator === "fetch") {
        initiator = "fetch";
      }
    } catch {
      // Keep safe defaults when optional metadata cannot be parsed.
    }
    return {
      kind: "DomainApproval",
      approvalId: approval.approvalId,
      revision: approval.revision,
      executionId: approval.executionId,
      targetDomain: approval.targetDomain,
      port,
      initiator,
      expiresAt: approval.expiresAt,
      riskTags: ["network:egress"],
    };
  });

const executableApprovalTarget = (
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  entry: InboxEntry,
  deps: InboxViewDeps,
): Effect.Effect<ExecutableApprovalInboxTargetView, ProjectionReadError> =>
  Effect.gen(function* () {
    const identity = approvalIdentityFromInboxKey(entry.entryKey);
    if (identity === null || entry.kind !== "Governance") {
      return yield* reviewUnavailable();
    }

    const stored = yield* deps.findExecutableApproval(identity.approvalId);
    if (Option.isNone(stored)) return yield* reviewUnavailable();
    const approval = stored.value;
    if (
      approval.routeKind !== "Executable" ||
      approval.approvalId !== identity.approvalId ||
      approval.revision !== identity.revision ||
      approval.state !== "Pending" ||
      approval.workspaceId !== workspaceId ||
      approval.projectId !== projectId ||
      approval.executionId.length === 0 ||
      approval.toolName.length === 0 ||
      approval.toolVersion.length === 0 ||
      approval.actionDigest.length === 0 ||
      approval.expiresAt.length === 0
    ) {
      return yield* reviewUnavailable();
    }

    const definitionHashOption = yield* deps.findToolDefinitionHash(approval);
    if (Option.isNone(definitionHashOption)) return yield* reviewUnavailable();
    const definitionHash = definitionHashOption.value;

    const definitionOption = yield* deps.resolveToolDefinition(
      approval.projectId,
      approval.toolName,
      approval.toolVersion,
      definitionHash,
    );
    if (Option.isNone(definitionOption)) return yield* reviewUnavailable();
    const definition = definitionOption.value;
    if (
      definition.name !== approval.toolName ||
      definition.version !== approval.toolVersion ||
      definition.hash !== definitionHash ||
      definition.sideEffectSemantics !== approval.sideEffectSemantics
    ) {
      return yield* reviewUnavailable();
    }

    const inspection = inspectApprovalArguments(
      approval.argumentsJson,
      definition.schemaJson,
      {
        toolName: approval.toolName,
        toolVersion: approval.toolVersion,
        sideEffectSemantics: approval.sideEffectSemantics,
      },
    );
    if (inspection === null) return yield* reviewUnavailable();

    return {
      kind: "ExecutableApproval",
      approvalId: approval.approvalId,
      revision: approval.revision,
      executionId: approval.executionId,
      toolName: approval.toolName,
      toolVersion: approval.toolVersion,
      validatedArgumentsPreview: inspection.validatedArgumentsPreview,
      targetResourceSpaceIds: [...approval.targetResourceSpaceIds],
      capabilities: [...definition.capabilityMetadata],
      sideEffectSemantics: approval.sideEffectSemantics,
      expiresAt: approval.expiresAt,
      actionDigest: approval.actionDigest,
      inspectable: inspection.inspectable,
      ...(inspection.command !== undefined
        ? { command: inspection.command }
        : {}),
      ...(inspection.cwd !== undefined ? { cwd: inspection.cwd } : {}),
      outboundTargets: inspection.outboundTargets,
      riskTags: inspection.riskTags,
      ...(inspection.maskedSummary !== undefined
        ? { maskedSummary: inspection.maskedSummary }
        : {}),
    };
  });

/** InboxViewRes derive — unconsumed rows in admission order, each
 * carrying the read-time journal watermark. */
export const deriveInboxView = (
  workspaceId: WorkspaceId,
  deps: InboxViewDeps,
): Effect.Effect<InboxViewView, ProjectionReadError> =>
  Effect.gen(function* () {
    const projectId = yield* deps.projectIdOfWorkspace(workspaceId);
    const watermark = yield* deps.journalLastSequence(projectId);
    const inbox = yield* deps.listUnconsumedInbox(workspaceId);
    const unboundLegacy = yield* deps.listUnboundLegacyInbox?.(workspaceId) ??
      Effect.succeed([]);
    const unconsumed: Array<InboxUnconsumedEntryView> = [];
    for (const entry of inbox) {
      if (entry.entryKey.startsWith("retry-verification-unbound:")) continue;
      const isExecutableApproval = entry.entryKey.startsWith("eap:");
      const isDomainApproval = entry.entryKey.startsWith("dap:");
      const base = {
        entryKey: entry.entryKey,
        kind: entry.kind,
        // Executable/Domain inbox summaries are not the source of review data and
        // can be stale or malformed. Do not forward them to the UI.
        summary: isExecutableApproval
          ? "Executable approval requires review"
          : isDomainApproval
            ? "Domain network access requires review"
            : entry.summary,
        watermark,
      };
      if (isExecutableApproval) {
        const target = yield* executableApprovalTarget(
          workspaceId,
          projectId,
          entry,
          deps,
        );
        unconsumed.push({ ...base, target });
      } else if (isDomainApproval) {
        const target = yield* domainApprovalTarget(
          workspaceId,
          projectId,
          entry,
          deps,
        );
        unconsumed.push(target === undefined ? base : { ...base, target });
      } else {
        unconsumed.push(base);
      }
    }
    for (const projection of unboundLegacy) {
      const entryKey = `retry-verification-unbound:${projection.commandId}`;
      unconsumed.push({
        entryKey,
        kind: "Governance",
        summary:
          "A historical RetryVerification receipt has incomplete origin evidence.",
        watermark,
        target: {
          kind: "RetryVerificationUnboundLegacy",
          commandId: projection.commandId,
          projectId: projection.projectId,
          sourceWorkId: projection.sourceWorkId,
          sourceVerificationId: projection.sourceVerificationId,
          disposition: projection.disposition,
          reasonCode: projection.reasonCode,
          createdAt: projection.createdAt,
          revision: projection.revision,
          updatedAt: projection.updatedAt,
        },
      });
    }
    return { unconsumed };
  });
