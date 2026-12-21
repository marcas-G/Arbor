import {
  type CanonicalResourceRegion,
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  isValidMcpRememberToolName,
  resolveEffectiveWorkspacePermissionMode,
  WORKSPACE_PROTECTED_PATH_ERROR_CODE,
  type Workspace,
  type WorkspaceId,
  type WorkspacePermissionLineageEntry,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import {
  type ExecutableApprovalRecord,
  type ExecutableApprovalStoreService,
  executableApprovalBindingMatches,
  type ToolAuthorityResolverService,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolIntent,
  type ToolInvocationStoreService,
  type ToolRuntimeError,
  type TransactionPortService,
  type WorkspacePermissionStoreService,
  type WorkspaceRepositoryService,
  type WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { actionDigestOf, matchApproval } from "../approval.js";
import { checkInvocationAuthority } from "../authority.js";
import { recoveryBindingIdentityMatches } from "../recovery-binding.js";
import { classifyShellCommand } from "../shell-risk-classifier.js";
import { findProtectedWriteToolViolation } from "../tools/protected-paths.js";
import {
  approvalDenialCode,
  executableApprovalTerminalDenial,
  operationalFailure,
} from "./errors.js";
import type { makeNoEffectSettlement } from "./no-effect-settlement.js";
import type { ToolExecutor } from "./types.js";

const extractShellCommand = (argumentsJson: string): string | null => {
  try {
    const parsed = JSON.parse(argumentsJson) as { readonly command?: unknown };
    return typeof parsed.command === "string" ? parsed.command : null;
  } catch {
    return null;
  }
};

const resolveEffectivePermissionAndRules = (input: {
  readonly context: ToolExecutionContext;
  readonly tx: TransactionPortService;
  readonly workspaces: Option.Option<WorkspaceRepositoryService>;
  readonly workspacePermissions: Option.Option<WorkspacePermissionStoreService>;
  readonly sandboxAuthorizations: Option.Option<WorkspaceSandboxAuthorizationStoreService>;
  readonly invocationId: string;
}) =>
  Effect.gen(function* () {
    const isSandboxRevokedFor = (wsId: WorkspaceId) =>
      Option.isNone(input.sandboxAuthorizations)
        ? Effect.succeed(false)
        : input.sandboxAuthorizations.value
            .findCurrent(input.context.projectId, wsId)
            .pipe(
              Effect.map(
                (found) =>
                  Option.isSome(found) && found.value.state === "Revoked",
              ),
            );
    if (Option.isNone(input.workspacePermissions)) {
      if (Option.isNone(input.sandboxAuthorizations)) {
        return {
          effectiveMode:
            DEFAULT_WORKSPACE_PERMISSION_MODE as WorkspacePermissionMode,
          rememberedShellPatterns: [] as ReadonlyArray<string>,
          rememberedToolNames: new Set<string>() as ReadonlySet<string>,
        };
      }
      const revoked = yield* input.tx
        .transact(
          Effect.gen(function* () {
            if (Option.isNone(input.workspaces)) {
              return yield* isSandboxRevokedFor(input.context.workspaceId);
            }
            const visited = new Set<WorkspaceId>();
            let cursor: WorkspaceId | null = input.context.workspaceId;
            while (cursor !== null && !visited.has(cursor)) {
              visited.add(cursor);
              if (yield* isSandboxRevokedFor(cursor)) {
                return true;
              }
              const ws: Option.Option<Workspace> =
                yield* input.workspaces.value.findById(cursor);
              if (Option.isNone(ws)) break;
              cursor = ws.value.parentWorkspaceId ?? null;
            }
            return false;
          }),
        )
        .pipe(
          Effect.mapError(
            operationalFailure("AuthorityResolution", input.invocationId),
          ),
        );
      return {
        effectiveMode: (revoked
          ? "Plan"
          : DEFAULT_WORKSPACE_PERMISSION_MODE) as WorkspacePermissionMode,
        rememberedShellPatterns: [] as ReadonlyArray<string>,
        rememberedToolNames: new Set<string>() as ReadonlySet<string>,
      };
    }
    const store = input.workspacePermissions.value;
    return yield* input.tx
      .transact(
        Effect.gen(function* () {
          const rules = yield* store.listRules(input.context.workspaceId);
          const rememberedShellPatterns = rules
            .filter(
              (rule) =>
                rule.revokedAt === null &&
                rule.toolName === "shell" &&
                rule.commandPattern !== null,
            )
            .map((rule) => rule.commandPattern as string);
          const rememberedToolNames = new Set(
            rules
              .filter(
                (rule) =>
                  rule.revokedAt === null &&
                  rule.commandPattern === null &&
                  isValidMcpRememberToolName(rule.toolName),
              )
              .map((rule) => rule.toolName),
          );
          if (Option.isNone(input.workspaces)) {
            const direct = yield* store.getMode(input.context.workspaceId);
            const revoked = yield* isSandboxRevokedFor(
              input.context.workspaceId,
            );
            return {
              effectiveMode: revoked
                ? ("Plan" as const)
                : Option.isSome(direct)
                  ? direct.value.mode
                  : DEFAULT_WORKSPACE_PERMISSION_MODE,
              rememberedShellPatterns,
              rememberedToolNames,
            };
          }
          const modeRecords = yield* store.listModesByProject(
            input.context.projectId,
          );
          const modesByWorkspace = new Map(
            modeRecords.map((record) => [record.workspaceId, record.mode]),
          );
          const lineage: Array<WorkspacePermissionLineageEntry> = [];
          const visited = new Set<WorkspaceId>();
          let cursor: WorkspaceId | null = input.context.workspaceId;
          while (cursor !== null && !visited.has(cursor)) {
            visited.add(cursor);
            const ws: Option.Option<Workspace> =
              yield* input.workspaces.value.findById(cursor);
            if (Option.isNone(ws)) break;
            const parentWorkspaceId: WorkspaceId | null =
              ws.value.parentWorkspaceId ?? null;
            const revoked = yield* isSandboxRevokedFor(ws.value.workspaceId);
            lineage.push({
              workspaceId: ws.value.workspaceId,
              parentWorkspaceId,
              mode:
                modesByWorkspace.get(ws.value.workspaceId) ??
                DEFAULT_WORKSPACE_PERMISSION_MODE,
              ...(revoked ? { sandboxRevoked: true } : {}),
            });
            cursor = parentWorkspaceId;
          }
          if (lineage.length === 0) {
            const revoked = yield* isSandboxRevokedFor(
              input.context.workspaceId,
            );
            return {
              effectiveMode: revoked
                ? ("Plan" as const)
                : (modesByWorkspace.get(input.context.workspaceId) ??
                  DEFAULT_WORKSPACE_PERMISSION_MODE),
              rememberedShellPatterns,
              rememberedToolNames,
            };
          }
          const resolved = resolveEffectiveWorkspacePermissionMode({
            projectId: input.context.projectId,
            workspaceId: input.context.workspaceId,
            lineage,
          });
          const revokedInLineage =
            resolved.sandboxRevoked ||
            lineage.some((entry) => entry.sandboxRevoked === true);
          return {
            effectiveMode: revokedInLineage
              ? ("Plan" as const)
              : resolved.effectiveMode,
            rememberedShellPatterns,
            rememberedToolNames,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          operationalFailure("AuthorityResolution", input.invocationId),
        ),
      );
  });

const HIGH_RISK_SHELL_TAGS: ReadonlySet<string> = new Set([
  "PrivilegeOrDestructive",
  "OutboundWrite",
  "PackagePublish",
  "NetworkTransfer",
]);

const resolveEffectiveNeedsApproval = (input: {
  readonly executor: ToolExecutor;
  readonly intent: ToolIntent;
  readonly context: ToolExecutionContext;
  readonly effectiveMode: WorkspacePermissionMode;
  readonly rememberedShellPatterns: ReadonlyArray<string>;
  readonly rememberedToolNames: ReadonlySet<string>;
}): boolean => {
  const {
    executor,
    intent,
    context,
    effectiveMode,
    rememberedShellPatterns,
    rememberedToolNames,
  } = input;
  const needsApproval = executor.requiresApproval(intent);
  // V3.1-D4: Align Ask mode with 02-system-design §3.1 — intra-workspace
  // fs:write tools within ResponsibilityScope execute directly across both
  // WorkEpisode and ConversationResponseEpisode; outbound/high-risk shell
  // commands remain gated by ExecutableApproval.
  if (
    !needsApproval ||
    context.executableApproval !== undefined ||
    intent.approvalId !== null
  ) {
    return needsApproval;
  }
  if (effectiveMode === "Bypass") {
    return false;
  }
  if (
    context.independentVerificationTarget !== undefined &&
    intent.toolName === "shell"
  ) {
    const command = extractShellCommand(intent.argumentsJson);
    if (command !== null) {
      const classified = classifyShellCommand(command, { mode: "Ask" });
      const isHighRisk = classified.riskTags.some((tag) =>
        HIGH_RISK_SHELL_TAGS.has(tag),
      );
      if (classified.decision !== "Deny" && !isHighRisk) {
        return false;
      }
    }
    return true;
  }
  if (
    effectiveMode === "Ask" &&
    intent.toolName === "shell" &&
    rememberedShellPatterns.length > 0
  ) {
    const command = extractShellCommand(intent.argumentsJson);
    if (
      command !== null &&
      classifyShellCommand(command, {
        mode: "Ask",
        rememberedPatterns: rememberedShellPatterns,
      }).decision === "Allow"
    ) {
      return false;
    }
  }
  if (
    effectiveMode === "Ask" &&
    isValidMcpRememberToolName(intent.toolName) &&
    rememberedToolNames.has(intent.toolName)
  ) {
    return false;
  }
  return needsApproval;
};

const VERIFIER_FORBIDDEN_SOURCE_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "delete",
  "move",
]);

/** Check existing invocation authority and approval, without consuming a new approval. */
export const resolveInvocationAuthority = (
  intent: ToolIntent,
  context: ToolExecutionContext,
  definition: ToolDefinition,
  executor: ToolExecutor,
  regions: ReadonlyArray<CanonicalResourceRegion>,
  now: string,
  options: { readonly maxDelegationDepth?: number },
  authorityResolver: Option.Option<ToolAuthorityResolverService>,
  executableApprovals: Option.Option<ExecutableApprovalStoreService>,
  tx: TransactionPortService,
  store: ToolInvocationStoreService,
  p39BindingEnabled: boolean,
  hasVerifiedReplayBinding: boolean,
  recordNoEffectDenial: ReturnType<
    typeof makeNoEffectSettlement
  >["recordNoEffectDenial"],
  workspaces: Option.Option<WorkspaceRepositoryService> = Option.none(),
  workspacePermissions: Option.Option<WorkspacePermissionStoreService> = Option.none(),
  sandboxAuthorizations: Option.Option<WorkspaceSandboxAuthorizationStoreService> = Option.none(),
  boundaryRegions: ReadonlyArray<CanonicalResourceRegion> = [],
  fallbackBoundaryRootPath?: string,
) =>
  Effect.gen(function* () {
    const resolvedAuthorityFromCurrent = Option.isSome(authorityResolver)
      ? yield* authorityResolver.value
          .resolve({
            intent,
            definition,
            context,
            regions,
            now,
          })
          .pipe(
            Effect.catchTag("ToolAuthorityDenied", () =>
              Effect.succeed(undefined),
            ),
            Effect.mapError(
              operationalFailure(
                "AuthorityResolution",
                String(intent.invocationId),
              ),
            ),
          )
      : context.authority;
    if (
      resolvedAuthorityFromCurrent === undefined &&
      !hasVerifiedReplayBinding
    ) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          regions,
          "InvocationAuthorityDenied",
        ),
      };
    }
    const resolvedAuthority =
      resolvedAuthorityFromCurrent ??
      context.authority ??
      ({
        principal: context.authenticatedPrincipal,
        workspaceId: context.workspaceId,
        executionId: context.executionId,
        toolName: intent.toolName,
        toolVersion: intent.toolVersion,
        resourceSpaceIds: regions.map((item) => item.resourceSpaceId),
        allowedCapabilities: definition.capabilityMetadata,
        controlBasisDigest: context.controlBasisDigest,
        expiresAt: context.requestedAt,
        delegationDepth: context.delegationDepth ?? 0,
      } as NonNullable<ToolExecutionContext["authority"]>);
    const authority = checkInvocationAuthority({
      authority: resolvedAuthority,
      definition,
      intent,
      context,
      regions,
      now,
      maxDelegationDepth: options.maxDelegationDepth ?? 1,
    });
    if (authority._tag === "Denied" && !hasVerifiedReplayBinding) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          regions,
          "InvocationAuthorityDenied",
        ),
      };
    }

    if (
      context.independentVerificationTarget !== undefined &&
      !hasVerifiedReplayBinding &&
      (VERIFIER_FORBIDDEN_SOURCE_WRITE_TOOLS.has(intent.toolName) ||
        (intent.toolName !== "shell" &&
          definition.capabilityMetadata.includes("fs:write")))
    ) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          regions,
          "InvocationAuthorityDenied",
        ),
      };
    }

    const { effectiveMode, rememberedShellPatterns, rememberedToolNames } =
      yield* resolveEffectivePermissionAndRules({
        context,
        tx,
        workspaces,
        workspacePermissions,
        sandboxAuthorizations,
        invocationId: String(intent.invocationId),
      });
    if (
      effectiveMode === "Plan" &&
      context.independentVerificationTarget === undefined &&
      !hasVerifiedReplayBinding &&
      (definition.sideEffectSemantics !== "ReadOnly" ||
        definition.capabilityMetadata.some(
          (capability) => capability !== "fs:read" && capability !== "net:read",
        ))
    ) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          regions,
          "InvocationAuthorityDenied",
        ),
      };
    }

    if (!hasVerifiedReplayBinding) {
      const protectedViolation = findProtectedWriteToolViolation({
        toolName: intent.toolName,
        argumentsJson: intent.argumentsJson,
        boundaryRegions,
        fallbackRootPath: fallbackBoundaryRootPath,
      });
      if (protectedViolation !== undefined) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            regions,
            "ResourceAdmissionDenied",
            false,
            `${WORKSPACE_PROTECTED_PATH_ERROR_CODE}: ${intent.toolName} cannot modify protected workspace path (${protectedViolation})`,
          ),
        };
      }
    }

    const needsApproval = resolveEffectiveNeedsApproval({
      executor,
      intent,
      context,
      effectiveMode,
      rememberedShellPatterns,
      rememberedToolNames,
    });
    let approvalAlreadyConsumedBySelf = false;
    let currentApprovalRecord: ExecutableApprovalRecord | undefined;
    if (hasVerifiedReplayBinding) {
      approvalAlreadyConsumedBySelf = needsApproval;
    }
    if (
      !hasVerifiedReplayBinding &&
      !needsApproval &&
      context.executableApproval !== undefined
    ) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          regions,
          "ApprovalMismatch",
        ),
      };
    }
    if (!hasVerifiedReplayBinding && needsApproval) {
      if (context.executableApproval === undefined) {
        const legacyApprovalId = intent.approvalId;
        if (p39BindingEnabled && legacyApprovalId !== null) {
          return {
            _tag: "Terminal" as const,
            observation: yield* recordNoEffectDenial(
              definition.sideEffectSemantics,
              regions,
              "ApprovalMismatch",
            ),
          };
        }
        if (legacyApprovalId === null) {
          return {
            _tag: "Terminal" as const,
            observation: {
              _tag: "ApprovalRequired" as const,
              authority: resolvedAuthority,
              targetResourceSpaceIds: regions.map(
                (region) => region.resourceSpaceId,
              ),
              actionDigest: actionDigestOf(intent),
              requestedCapabilities: definition.capabilityMetadata,
              sideEffectSemantics: definition.sideEffectSemantics,
              controlBasisDigest: context.controlBasisDigest,
            },
          };
        }
        const legacyApproval = yield* tx
          .transact(store.findApproval(legacyApprovalId))
          .pipe(
            Effect.mapError(
              operationalFailure("ApprovalLookup", String(intent.invocationId)),
            ),
          );
        if (Option.isNone(legacyApproval)) {
          return {
            _tag: "Terminal" as const,
            observation: yield* recordNoEffectDenial(
              definition.sideEffectSemantics,
              regions,
              "ApprovalNotFound",
            ),
          };
        }
        if (legacyApproval.value.consumedBy === intent.invocationId) {
          const priorInvocation = yield* tx
            .transact(store.findById(intent.invocationId))
            .pipe(
              Effect.mapError(
                operationalFailure(
                  "ApprovalLookup",
                  String(intent.invocationId),
                ),
              ),
            );
          if (Option.isNone(priorInvocation)) {
            return {
              _tag: "Terminal" as const,
              observation: yield* recordNoEffectDenial(
                definition.sideEffectSemantics,
                regions,
                "ApprovalConsumedByOtherInvocation",
              ),
            };
          }
          approvalAlreadyConsumedBySelf = true;
        }
        const matched = matchApproval({
          approval: legacyApproval.value,
          intent,
          definition,
          context,
          regions,
          now,
          replayOfRecordedInvocation: approvalAlreadyConsumedBySelf,
        });
        if (matched._tag === "Denied") {
          return {
            _tag: "Terminal" as const,
            observation: yield* recordNoEffectDenial(
              definition.sideEffectSemantics,
              regions,
              approvalDenialCode(matched.reason),
            ),
          };
        }
      } else {
        if (intent.approvalId !== context.executableApproval.approvalId) {
          return {
            _tag: "Terminal" as const,
            observation: yield* recordNoEffectDenial(
              definition.sideEffectSemantics,
              regions,
              "ApprovalMismatch",
            ),
          };
        }
        if (Option.isNone(executableApprovals)) {
          return yield* Effect.fail(
            operationalFailure(
              "ApprovalLookup",
              String(intent.invocationId),
            )({
              _tag: "ExecutableApprovalStoreUnavailable",
            }),
          );
        }
        const exactExecutableApproval = yield* tx
          .transact(
            executableApprovals.value.findById(
              context.executableApproval.approvalId,
            ),
          )
          .pipe(
            Effect.mapError(
              operationalFailure("ApprovalLookup", String(intent.invocationId)),
            ),
          );
        if (Option.isSome(exactExecutableApproval)) {
          const currentApproval = exactExecutableApproval.value;
          currentApprovalRecord = currentApproval;
          if (currentApproval.state === "Pending") {
            if (
              context.executableApproval.state !== "Pending" ||
              currentApproval.revision !==
                context.executableApproval.expectedRevision ||
              !executableApprovalBindingMatches(
                currentApproval,
                context.executableApproval.binding,
              )
            ) {
              return {
                _tag: "Terminal" as const,
                observation: yield* recordNoEffectDenial(
                  definition.sideEffectSemantics,
                  regions,
                  "ApprovalMismatch",
                ),
              };
            }
            return {
              _tag: "Terminal" as const,
              observation: {
                _tag: "ApprovalRequired" as const,
                authority: resolvedAuthority,
                targetResourceSpaceIds: regions.map(
                  (region) => region.resourceSpaceId,
                ),
                actionDigest: actionDigestOf(intent),
                requestedCapabilities: definition.capabilityMetadata,
                sideEffectSemantics: definition.sideEffectSemantics,
                controlBasisDigest: context.controlBasisDigest,
              },
            };
          }
          if (currentApproval.state === "Cancelled") {
            return {
              _tag: "Terminal" as const,
              observation: { _tag: "Interrupted" as const },
            };
          }
          const terminalDenial = executableApprovalTerminalDenial(
            currentApproval,
            now,
          );
          if (terminalDenial !== null) {
            return {
              _tag: "Terminal" as const,
              observation: yield* recordNoEffectDenial(
                definition.sideEffectSemantics,
                regions,
                terminalDenial,
                false,
                terminalDenial === "ApprovalRejected"
                  ? currentApproval.decisionReason
                  : undefined,
              ),
            };
          }
          if (
            currentApproval.state === "Consumed" &&
            currentApproval.consumedBy === intent.invocationId
          ) {
            const priorInvocation = yield* tx
              .transact(store.findById(intent.invocationId))
              .pipe(
                Effect.mapError(
                  operationalFailure(
                    "ApprovalLookup",
                    String(intent.invocationId),
                  ),
                ),
              );
            if (Option.isSome(priorInvocation)) {
              approvalAlreadyConsumedBySelf = true;
            }
          }
        }
        if (
          Option.isNone(exactExecutableApproval) ||
          exactExecutableApproval.value.routeKind !== "Executable" ||
          (exactExecutableApproval.value.state !==
            context.executableApproval.state &&
            !approvalAlreadyConsumedBySelf) ||
          !(
            (exactExecutableApproval.value.state === "Approved" &&
              exactExecutableApproval.value.revision ===
                context.executableApproval.expectedRevision) ||
            (approvalAlreadyConsumedBySelf &&
              exactExecutableApproval.value.state === "Consumed" &&
              exactExecutableApproval.value.revision ===
                context.executableApproval.expectedRevision + 1)
          ) ||
          exactExecutableApproval.value.expiresAt <= now ||
          !executableApprovalBindingMatches(
            exactExecutableApproval.value,
            context.executableApproval.binding,
          )
        ) {
          return {
            _tag: "Terminal" as const,
            observation: yield* recordNoEffectDenial(
              definition.sideEffectSemantics,
              regions,
              exactExecutableApproval._tag === "Some" &&
                exactExecutableApproval.value.expiresAt <= now
                ? "ApprovalExpired"
                : "ApprovalMismatch",
            ),
          };
        }
        if (intent.approvalId !== context.executableApproval.approvalId) {
          return {
            _tag: "Terminal" as const,
            observation: yield* recordNoEffectDenial(
              definition.sideEffectSemantics,
              regions,
              "ApprovalMismatch",
            ),
          };
        }
      }
    }
    if (
      p39BindingEnabled &&
      context.executableApproval !== undefined &&
      !recoveryBindingIdentityMatches({
        identity: context.recoveryBindingIdentity,
        executionId: context.executionId,
        invocationId: intent.invocationId,
        callRef: intent.callRef,
        approvalBinding: context.executableApproval.binding,
      })
    ) {
      return yield* Effect.fail<ToolRuntimeError>(
        operationalFailure(
          "RecoveryBinding",
          String(intent.invocationId),
        )({ _tag: "RecoveryBindingApprovalSourceMismatch" }),
      );
    }

    return {
      _tag: "Ready" as const,
      resolvedAuthority,
      needsApproval,
      approvalAlreadyConsumedBySelf,
      currentApprovalRecord,
    };
  });
