import {
  isWorkspacePermissionMode,
  permissionModeWithinCeiling,
  resolveEffectiveWorkspacePermissionMode,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import type {
  ClockService,
  PendingDomainEvent,
  WorkspacePermissionStoreService,
  WorkspaceRepositoryService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";
import { isHumanOriginatedPrincipal } from "../human-intervention.js";

export interface SetWorkspacePermissionModePayload {
  readonly workspaceId: WorkspaceId;
  readonly permissionMode: WorkspacePermissionMode;
  readonly expectedRevision?: number;
  readonly reason?: string | null;
}

export interface SetWorkspacePermissionModeResult {
  readonly workspaceId: WorkspaceId;
  readonly permissionMode: WorkspacePermissionMode;
  readonly effectiveMode: WorkspacePermissionMode;
  readonly humanLocked: boolean;
  readonly revision: number;
}

export interface SetWorkspacePermissionModeDependencies {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly workspacePermissions: Pick<
    WorkspacePermissionStoreService,
    "getMode" | "listModesByProject" | "setMode"
  >;
  readonly authorizations?: Pick<
    WorkspaceSandboxAuthorizationStoreService,
    "findCurrent"
  >;
  readonly clock: Pick<ClockService, "now">;
}

export const makeSetWorkspacePermissionModeHandler = (
  dependencies: SetWorkspacePermissionModeDependencies,
): CommandHandler<
  SetWorkspacePermissionModePayload,
  SetWorkspacePermissionModeResult
> => ({
  commandType: "SetWorkspacePermissionMode",
  schemaVersion: "1",
  authority: {
    tag: "SetWorkspacePermissionModeAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "SetWorkspacePermissionModeAuthority" &&
      authority.workspaceId === payload.workspaceId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (!isWorkspacePermissionMode(payload.permissionMode)) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "permission/mode-denied: invalid workspace permission mode",
        });
      }
      const workspaceOpt = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (
        Option.isNone(workspaceOpt) ||
        workspaceOpt.value.projectId !== envelope.projectId
      ) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      if (workspaceOpt.value.lifecycle !== "Active") {
        return commandErr({
          _tag: "WorkspaceNotActive",
          workspaceId: payload.workspaceId,
          lifecycle: "Retired",
        });
      }

      const lineageWorkspaces: Array<{
        readonly workspaceId: WorkspaceId;
        readonly parentWorkspaceId: WorkspaceId | null;
      }> = [];
      const visited = new Set<WorkspaceId>();
      let cursor = Option.some(workspaceOpt.value);
      while (Option.isSome(cursor) && !visited.has(cursor.value.workspaceId)) {
        visited.add(cursor.value.workspaceId);
        lineageWorkspaces.push({
          workspaceId: cursor.value.workspaceId,
          parentWorkspaceId: cursor.value.parentWorkspaceId,
        });
        cursor =
          cursor.value.parentWorkspaceId === null
            ? Option.none()
            : yield* dependencies.workspaces.findById(
                cursor.value.parentWorkspaceId,
              );
      }

      const projectModes =
        yield* dependencies.workspacePermissions.listModesByProject(
          envelope.projectId,
        );
      const modesByWs = new Map(
        projectModes.map((item) => [item.workspaceId, item]),
      );
      const currentRecord = modesByWs.get(payload.workspaceId);
      const sandboxRevokedByWs = new Map<WorkspaceId, boolean>();
      if (dependencies.authorizations !== undefined) {
        for (const entry of lineageWorkspaces) {
          const auth = yield* dependencies.authorizations.findCurrent(
            envelope.projectId,
            entry.workspaceId,
          );
          if (Option.isSome(auth) && auth.value.state === "Revoked") {
            sandboxRevokedByWs.set(entry.workspaceId, true);
          }
        }
      }
      const anySandboxRevoked = lineageWorkspaces.some(
        (entry) => sandboxRevokedByWs.get(entry.workspaceId) === true,
      );

      const isHuman = isHumanOriginatedPrincipal(context.principal);
      if (
        (currentRecord?.humanLocked === true || anySandboxRevoked) &&
        !isHuman
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "permission/mode-denied: human revocation lock remains in force until reversed by a human",
        });
      }

      const resolution = resolveEffectiveWorkspacePermissionMode({
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        lineage: lineageWorkspaces.map((entry) => {
          const rec = modesByWs.get(entry.workspaceId);
          return {
            workspaceId: entry.workspaceId,
            parentWorkspaceId: entry.parentWorkspaceId,
            ...(rec === undefined
              ? {}
              : { mode: rec.mode, humanLocked: rec.humanLocked }),
            ...(sandboxRevokedByWs.get(entry.workspaceId) === true
              ? { sandboxRevoked: true }
              : {}),
          };
        }),
      });

      if (
        !permissionModeWithinCeiling(
          payload.permissionMode,
          resolution.parentEffectiveCeiling,
        )
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "permission/ceiling-exceeded: requested permissionMode exceeds parent workspace ceiling",
        });
      }

      const currentRevision = currentRecord?.revision ?? 0;
      const expectedRevision = payload.expectedRevision ?? currentRevision;
      if (expectedRevision !== currentRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: expectedRevision,
          actual: currentRevision,
        });
      }

      const updatedAt = yield* dependencies.clock.now();
      const humanLocked = isHuman && payload.permissionMode !== "Bypass";
      const next = yield* dependencies.workspacePermissions.setMode({
        record: {
          workspaceId: payload.workspaceId,
          projectId: envelope.projectId,
          mode: payload.permissionMode,
          humanLocked,
          revision: expectedRevision + 1,
          updatedAt,
          updatedBy: context.principal,
          reason: payload.reason ?? null,
        },
        expectedRevision,
      });
      if (Option.isNone(next)) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: expectedRevision,
          actual: currentRevision,
        });
      }

      const effectiveResolution = resolveEffectiveWorkspacePermissionMode({
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        lineage: lineageWorkspaces.map((entry) => {
          const rec =
            entry.workspaceId === payload.workspaceId
              ? next.value
              : modesByWs.get(entry.workspaceId);
          return {
            workspaceId: entry.workspaceId,
            parentWorkspaceId: entry.parentWorkspaceId,
            ...(rec === undefined
              ? {}
              : { mode: rec.mode, humanLocked: rec.humanLocked }),
            ...(sandboxRevokedByWs.get(entry.workspaceId) === true
              ? { sandboxRevoked: true }
              : {}),
          };
        }),
      });
      const effectiveMode = anySandboxRevoked
        ? ("Plan" as const)
        : effectiveResolution.effectiveMode;

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkspacePermissionModeChanged",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workspaceId: payload.workspaceId,
            mode: next.value.mode,
            humanLocked: next.value.humanLocked,
            revision: next.value.revision,
            reason: next.value.reason,
          },
        },
      ];

      return commandOk({
        events,
        result: {
          workspaceId: payload.workspaceId,
          permissionMode: next.value.mode,
          effectiveMode,
          humanLocked: next.value.humanLocked,
          revision: next.value.revision,
        },
      });
    }),
});
