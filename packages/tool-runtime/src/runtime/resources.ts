import {
  type ResourceAddress,
  WORKSPACE_PROTECTED_PATH_ERROR_CODE,
  type Workspace,
} from "@arbor/domain";
import type {
  CanonicalToolObservation,
  EnvironmentRevisionStoreService,
  ProjectEnvironmentPortService,
  ResourceAdmissionService,
  ToolDefinition,
  ToolExecutionContext,
  ToolIntent,
  ToolInvocationRecord,
  ToolRuntimeError,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  type FilesystemAddress,
  legacyResourceArguments,
  primaryFilesystemAddress,
  requestedFilesystemTargets,
  requestedMountRefs,
} from "../requested-resources.js";
import {
  extractWriteToolRelativeTargets,
  FS_WRITE_TOOL_NAMES,
  findProtectedWorkspacePathViolation,
} from "../tools/protected-paths.js";
import {
  isV39ResourceResolutionStale,
  operationalFailure,
  V39_RESOURCE_RESOLUTION_STALE,
} from "./errors.js";
import type { makeNoEffectSettlement } from "./no-effect-settlement.js";
import type { ToolExecutor } from "./types.js";

/**
 * When a Workspace runs inside an isolated child root (`IsolatedGitWorktree` or
 * `IsolatedSnapshotCopy`), always bind filesystem tool admission to that
 * isolated root — including for pre-existing DB rows whose persisted
 * `resourceBoundary.addresses` still contains `{ _tag: "GitWorktree", path: "." }`.
 */
export const effectiveWorkspaceBoundaryAddresses = (
  workspace: Workspace,
): ReadonlyArray<ResourceAddress> => {
  const iso = workspace.isolationRoot;
  const isolationTreePath =
    iso?._tag === "IsolatedGitWorktree"
      ? iso.worktreePath
      : iso?._tag === "IsolatedSnapshotCopy"
        ? iso.copyPath
        : undefined;
  if (isolationTreePath === undefined || isolationTreePath.length === 0) {
    return workspace.resourceBoundary.addresses;
  }
  const nonFsAddresses = workspace.resourceBoundary.addresses.filter(
    (addr) => addr._tag !== "FileTree" && addr._tag !== "GitWorktree",
  );
  return [{ _tag: "FileTree", path: isolationTreePath }, ...nonFsAddresses];
};

/** Capture workspace/environment resource identity and return scoped revalidation functions. */
export const resolveInvocationResources = (
  intent: ToolIntent,
  context: ToolExecutionContext,
  definition: ToolDefinition,
  executor: ToolExecutor,
  tx: TransactionPortService,
  workspaces: Option.Option<WorkspaceRepositoryService>,
  environment: ProjectEnvironmentPortService,
  environmentRevisions: Option.Option<EnvironmentRevisionStoreService>,
  admission: ResourceAdmissionService,
  p39BindingEnabled: boolean,
  priorModelIdentityMatches: boolean,
  priorRecord: ToolInvocationRecord | undefined,
  hasVerifiedReplayBinding: boolean,
  recordNoEffectDenial: ReturnType<
    typeof makeNoEffectSettlement
  >["recordNoEffectDenial"],
  refreshAfterStale: (
    cause: unknown,
  ) => Effect.Effect<CanonicalToolObservation, ToolRuntimeError>,
) =>
  Effect.gen(function* () {
    const mountRefs = [...new Set(requestedMountRefs(intent.argumentsJson))];
    let address: FilesystemAddress | undefined;
    let addresses: ReadonlyArray<ResourceAddress>;
    let boundaryWorkspace: Workspace | undefined;
    if (mountRefs.length > 0) {
      if (
        mountRefs.length !== 1 ||
        mountRefs.some((mount) => mount !== "workspace")
      ) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      if (Option.isNone(workspaces)) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      const workspace = yield* tx
        .transact(workspaces.value.findById(context.workspaceId))
        .pipe(
          Effect.mapError(
            operationalFailure("WorkspaceLookup", String(intent.invocationId)),
          ),
        );
      if (Option.isNone(workspace)) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      boundaryWorkspace = workspace.value;
      address = primaryFilesystemAddress(
        effectiveWorkspaceBoundaryAddresses(workspace.value),
      );
      if (address === undefined) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      const exactTargets =
        executor.processCapability !== "SandboxProcess" &&
        [
          "read",
          "list",
          "patch",
          "write",
          "glob",
          "grep",
          "edit",
          "multi_edit",
          "delete",
          "move",
        ].includes(intent.toolName)
          ? requestedFilesystemTargets(intent.argumentsJson, address)
          : [];
      if (exactTargets.some((target) => target._tag === "Invalid")) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      addresses = [
        ...(exactTargets.length === 0
          ? [address as FilesystemAddress]
          : exactTargets.map((target) =>
              target._tag === "Address"
                ? target.address
                : (address as FilesystemAddress),
            )),
      ];
    } else {
      addresses = legacyResourceArguments(intent.argumentsJson);
    }
    if (boundaryWorkspace === undefined) {
      if (Option.isNone(workspaces)) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      const workspace = yield* tx
        .transact(workspaces.value.findById(context.workspaceId))
        .pipe(
          Effect.mapError(
            operationalFailure("WorkspaceLookup", String(intent.invocationId)),
          ),
        );
      if (
        Option.isNone(workspace) ||
        workspace.value.projectId !== context.projectId
      ) {
        return {
          _tag: "Terminal" as const,
          observation: yield* recordNoEffectDenial(
            definition.sideEffectSemantics,
            [],
            "ResourceResolutionDenied",
          ),
        };
      }
      boundaryWorkspace = workspace.value;
    }
    if (
      mountRefs.length === 0 &&
      (intent.toolName === "load_skill" ||
        intent.toolName === "read_artifact" ||
        intent.toolName === "background_process" ||
        intent.toolName === "browser" ||
        intent.toolName === "code_intelligence" ||
        intent.toolName === "memory_read" ||
        intent.toolName === "memory_write")
    ) {
      const primary = primaryFilesystemAddress(
        effectiveWorkspaceBoundaryAddresses(boundaryWorkspace),
      );
      if (primary !== undefined) {
        address = primary;
        addresses = [primary];
      }
    }
    const capturedWorkspace = boundaryWorkspace;
    if (capturedWorkspace.projectId !== context.projectId) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          [],
          "ResourceResolutionDenied",
        ),
      };
    }
    const resolved = yield* environment
      .resolve(context.projectId, addresses)
      .pipe(
        Effect.mapError(
          operationalFailure(
            "EnvironmentResolution",
            String(intent.invocationId),
          ),
        ),
      );
    const capturedBoundaryAddresses =
      effectiveWorkspaceBoundaryAddresses(capturedWorkspace);
    const resolvedBoundary = yield* environment
      .resolve(context.projectId, capturedBoundaryAddresses)
      .pipe(
        Effect.mapError(
          operationalFailure(
            "EnvironmentResolution",
            String(intent.invocationId),
          ),
        ),
      );
    if (
      resolved.observedEnvironmentRevision !==
      resolvedBoundary.observedEnvironmentRevision
    ) {
      return {
        _tag: "Terminal" as const,
        observation: yield* refreshAfterStale({
          _tag: "ResourceResolutionStale",
          observed: resolved.observedEnvironmentRevision,
          boundaryObserved: resolvedBoundary.observedEnvironmentRevision,
        }),
      };
    }
    const regions =
      priorModelIdentityMatches &&
      priorRecord !== undefined &&
      ((priorRecord.settlement === null &&
        priorRecord.effectAdmissionState === "NotAdmitted") ||
        priorRecord.settlement?._tag === "Interrupted")
        ? priorRecord.resolvedRegions
        : resolved.regions;
    const boundaryRegions = resolvedBoundary.regions;
    const validateCapturedSnapshot = () =>
      Effect.gen(function* () {
        if (Option.isNone(workspaces)) {
          return yield* Effect.fail(V39_RESOURCE_RESOLUTION_STALE);
        }
        const currentWorkspace = yield* workspaces.value.findById(
          context.workspaceId,
        );
        if (
          Option.isNone(currentWorkspace) ||
          currentWorkspace.value.projectId !== context.projectId ||
          currentWorkspace.value.resourceBoundaryRevision !==
            capturedWorkspace.resourceBoundaryRevision ||
          JSON.stringify(
            effectiveWorkspaceBoundaryAddresses(currentWorkspace.value),
          ) !== JSON.stringify(capturedBoundaryAddresses)
        ) {
          return yield* Effect.fail(V39_RESOURCE_RESOLUTION_STALE);
        }
        if (p39BindingEnabled) {
          if (Option.isNone(environmentRevisions)) {
            return yield* Effect.fail<ToolRuntimeError>(
              operationalFailure(
                "RecoveryBinding",
                String(intent.invocationId),
              )({ _tag: "EnvironmentRevisionStoreUnavailable" }),
            );
          }
          const currentEnvironment = yield* environmentRevisions.value
            .current(context.projectId)
            .pipe(
              Effect.mapError(
                operationalFailure(
                  "RecoveryBinding",
                  String(intent.invocationId),
                ),
              ),
            );
          if (
            (Option.isSome(currentEnvironment) &&
              currentEnvironment.value !==
                resolved.observedEnvironmentRevision) ||
            (Option.isNone(currentEnvironment) &&
              resolved.observedEnvironmentRevision !== "0")
          ) {
            return yield* Effect.fail(V39_RESOURCE_RESOLUTION_STALE);
          }
        }
        return undefined;
      });
    const validateCapturedSnapshotAndAdmit = () =>
      Effect.gen(function* () {
        yield* validateCapturedSnapshot();
        return yield* admission.admit({
          workspaceId: context.workspaceId,
          regions,
          resolvedBoundaryRegions: boundaryRegions,
          write: executor.write,
        });
      });
    const checkCapturedSnapshotAndAdmit = () =>
      tx
        .transact(validateCapturedSnapshotAndAdmit())
        .pipe(
          Effect.mapError((cause) =>
            isV39ResourceResolutionStale(cause)
              ? cause
              : operationalFailure(
                  "ResourceAdmission",
                  String(intent.invocationId),
                )(cause),
          ),
        );
    const region = regions[0];
    const allowsDualFilesystemTargets =
      intent.toolName === "move" && regions.length === 2;
    if (
      address !== undefined &&
      (region === undefined ||
        (regions.length !== 1 && !allowsDualFilesystemTargets)) &&
      !hasVerifiedReplayBinding
    ) {
      return {
        _tag: "Terminal" as const,
        observation: yield* recordNoEffectDenial(
          definition.sideEffectSemantics,
          [],
          "ResourceResolutionDenied",
        ),
      };
    }

    if (!hasVerifiedReplayBinding && FS_WRITE_TOOL_NAMES.has(intent.toolName)) {
      const boundaryFsRegion = boundaryRegions.find(
        (candidate) =>
          candidate.resourceSpaceId === "filesystem" &&
          typeof candidate.normalizedRegion === "object" &&
          candidate.normalizedRegion !== null &&
          typeof (candidate.normalizedRegion as { readonly path?: unknown })
            .path === "string",
      );
      const workspaceBoundaryPath =
        (
          boundaryFsRegion?.normalizedRegion as
            | { readonly path?: string }
            | undefined
        )?.path ?? address?.path;
      if (typeof workspaceBoundaryPath === "string") {
        const blockAncestors =
          intent.toolName === "delete" || intent.toolName === "move";
        for (const rawTarget of extractWriteToolRelativeTargets(
          intent.toolName,
          intent.argumentsJson,
        )) {
          const violation = findProtectedWorkspacePathViolation(
            workspaceBoundaryPath,
            rawTarget,
            { blockAncestors },
          );
          if (violation !== undefined) {
            return {
              _tag: "Terminal" as const,
              observation: yield* recordNoEffectDenial(
                definition.sideEffectSemantics,
                regions,
                "ResourceAdmissionDenied",
                false,
                `${WORKSPACE_PROTECTED_PATH_ERROR_CODE}: ${intent.toolName} cannot modify protected workspace path (${violation})`,
              ),
            };
          }
        }
      }
    }

    return {
      _tag: "Ready" as const,
      address,
      capturedWorkspace,
      resolved,
      regions,
      boundaryRegions,
      validateCapturedSnapshot,
      validateCapturedSnapshotAndAdmit,
      checkCapturedSnapshotAndAdmit,
      region,
    };
  });
