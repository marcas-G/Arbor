import {
  type ContextEpochNumber,
  createProject,
  createSession,
  createWorkspace,
  err,
  type NewProjectResourceSource,
  normalizeProjectName,
  ok,
  Principal,
  type ProjectId,
  type ProjectPolicy,
  parse,
  ResourceBoundaryRevision,
  type ResponsibilityBoundAgentBinding,
  type ResponsibilityDefinition,
  type ResponsibilityRevision,
  type Revision,
  type SessionId,
  type WorkspaceId,
  type WorkspacePolicy,
} from "@arbor/domain";
import type {
  PendingDomainEvent,
  ProjectRepositoryService,
  ProjectResourceProfilePortService,
  SessionRepositoryService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkspaceSandboxAuthorizationInitializationPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";

export type CreateProjectResourceSelection = NewProjectResourceSource;

export interface CreateProjectPayload {
  readonly name: string;
  readonly revision: Revision;
  readonly projectPolicy: ProjectPolicy;
  readonly projectPolicyRevision: Revision;
  readonly defaultConfiguration: Readonly<Record<string, unknown>>;
  readonly environmentRef: string;
  readonly rootWorkspaceId: WorkspaceId;
  readonly primarySession: {
    readonly sessionId: SessionId;
    readonly contextEpoch: ContextEpochNumber;
  };
  readonly rootWorkspace: {
    readonly name: string;
    readonly responsibilityDefinition: ResponsibilityDefinition;
    readonly responsibilityRevision: ResponsibilityRevision;
    readonly resourceSelection: CreateProjectResourceSelection;
    readonly agentBinding: ResponsibilityBoundAgentBinding;
    readonly workspacePolicy: WorkspacePolicy;
    readonly workspacePolicyRevision: Revision;
    readonly revision: Revision;
  };
}

export interface CreateProjectResult {
  readonly projectId: ProjectId;
  readonly rootWorkspaceId: WorkspaceId;
  readonly primarySessionId: SessionId;
  readonly workspaceAuthorization?: import("@arbor/domain").WorkspaceSandboxAuthorization;
}

export interface CreateProjectDependencies {
  readonly projects: ProjectRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly sessions: SessionRepositoryService;
  readonly projectResourceProfiles?: ProjectResourceProfilePortService;
  readonly activations?: WorkspaceResourceActivationStoreService;
  readonly workspaceAuthorizationInitialization?: WorkspaceSandboxAuthorizationInitializationPortService;
}

export const makeCreateProjectHandler = (
  dependencies: CreateProjectDependencies,
): CommandHandler<CreateProjectPayload, CreateProjectResult> => ({
  commandType: "CreateProject",
  schemaVersion: "2",
  authority: { tag: "CreateProjectAuthority", targetMatches: () => true },
  stopAdmission: { _tag: "Unclassified" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const projectName = normalizeProjectName(payload.name);
      if (!projectName.ok) {
        return err(projectName.error);
      }
      const resourceSource = payload.rootWorkspace.resourceSelection;
      const profiles = dependencies.projectResourceProfiles;
      const selected =
        profiles === undefined
          ? Option.none()
          : yield* profiles.resolve(
              resourceSource.resourceProfileRef,
              resourceSource.version,
            );
      if (Option.isNone(selected)) {
        return commandErr({
          _tag: "ProjectResourceUnavailable",
          commandId: envelope.commandId,
        });
      }

      if (
        resourceSource.resourceProfileRef.startsWith("directory-") &&
        (String(envelope.actor) !== "user:local" ||
          dependencies.projects.isDirectoryLinked === undefined ||
          (yield* dependencies.projects.isDirectoryLinked(
            selected.value.canonicalAddress.path,
          )))
      ) {
        return commandErr({
          _tag: "ProjectResourceUnavailable",
          commandId: envelope.commandId,
        });
      }
      const resourceBoundary = {
        basisResponsibilityRevision:
          payload.rootWorkspace.responsibilityRevision,
        addresses: [selected.value.canonicalAddress],
      };
      const resourceBoundaryRevision = parse(ResourceBoundaryRevision)(0);

      yield* dependencies.projects.create(
        createProject({
          projectId: envelope.projectId,
          name: projectName.value,
          rootWorkspaceId: payload.rootWorkspaceId,
          projectPolicy: payload.projectPolicy,
          projectPolicyRevision: payload.projectPolicyRevision,
          revision: payload.revision,
          defaultConfiguration: payload.defaultConfiguration,
          environmentRef: payload.environmentRef,
          resourceSource,
        }),
      );
      yield* dependencies.workspaces.create(
        createWorkspace({
          workspaceId: payload.rootWorkspaceId,
          projectId: envelope.projectId,
          parentWorkspaceId: null,
          name: payload.rootWorkspace.name,
          responsibilityDefinition:
            payload.rootWorkspace.responsibilityDefinition,
          responsibilityRevision: payload.rootWorkspace.responsibilityRevision,
          resourceBoundary,
          resourceBoundaryRevision,
          agentBinding: payload.rootWorkspace.agentBinding,
          primarySessionId: payload.primarySession.sessionId,
          workspacePolicy: payload.rootWorkspace.workspacePolicy,
          workspacePolicyRevision:
            payload.rootWorkspace.workspacePolicyRevision,
          revision: payload.rootWorkspace.revision,
        }),
      );
      yield* dependencies.sessions.create(
        createSession({
          sessionId: payload.primarySession.sessionId,
          binding: {
            _tag: "WorkspacePrimary",
            workspaceId: payload.rootWorkspaceId,
          },
          contextEpoch: payload.primarySession.contextEpoch,
        }),
      );
      const initialization =
        dependencies.workspaceAuthorizationInitialization === undefined
          ? undefined
          : yield* dependencies.workspaceAuthorizationInitialization.initialize(
              {
                projectId: envelope.projectId,
                workspaceId: payload.rootWorkspaceId,
                commandId: envelope.commandId,
                actorPrincipal: parse(Principal)(String(envelope.actor)),
                resourceBoundaryRevision,
                workspacePolicyRevision:
                  payload.rootWorkspace.workspacePolicyRevision,
                recordedAt: envelope.issuedAt,
                providerId: "linux-bwrap",
                networkPolicy: {
                  version: 1,
                  mode: "Enabled",
                  destinations: [],
                },
              },
            );

      const activationEvent: PendingDomainEvent = {
        projectId: envelope.projectId,
        eventType: "WorkspaceResourceActivationChanged",
        eventVersion: 1,
        occurredAt: envelope.issuedAt,
        aggregateRef: payload.rootWorkspaceId,
        actor: envelope.actor,
        causedByCommandId: envelope.commandId,
        payload: {
          _tag: "WorkspaceResourceActivationChanged",
          workspaceId: payload.rootWorkspaceId,
          resourceBoundaryRevision,
          status: "Pending",
        },
      };
      if (dependencies.activations === undefined) {
        return yield* Effect.die(
          new Error(
            "CreateProject Profile requires the activation intent store",
          ),
        );
      }
      yield* dependencies.activations.insertPending({
        projectId: envelope.projectId,
        workspaceId: payload.rootWorkspaceId,
        resourceBoundaryRevision,
        status: "Pending",
        createdAt: envelope.issuedAt,
        updatedAt: envelope.issuedAt,
        activatedAt: null,
      });

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "ProjectCreated",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: envelope.projectId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            projectId: envelope.projectId,
            name: projectName.value,
            rootWorkspaceId: payload.rootWorkspaceId,
          },
        },
        {
          projectId: envelope.projectId,
          eventType: "WorkspaceCreated",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.rootWorkspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workspaceId: payload.rootWorkspaceId,
            projectId: envelope.projectId,
            parentWorkspaceId: null,
            name: payload.rootWorkspace.name,
          },
        },
        activationEvent,
        ...(initialization?._tag === "Initialized"
          ? [
              {
                projectId: envelope.projectId,
                eventType: "WorkspaceSandboxAuthorizationChanged" as const,
                eventVersion: 1,
                occurredAt: envelope.issuedAt,
                aggregateRef: payload.rootWorkspaceId,
                actor: envelope.actor,
                causedByCommandId: envelope.commandId,
                payload: {
                  workspaceId: payload.rootWorkspaceId,
                  authorizationRevision:
                    initialization.authorization.authorizationRevision,
                  state: initialization.authorization.state,
                },
              },
            ]
          : []),
      ];

      return ok({
        result: {
          projectId: envelope.projectId,
          rootWorkspaceId: payload.rootWorkspaceId,
          primarySessionId: payload.primarySession.sessionId,
          ...(initialization?._tag === "Initialized"
            ? { workspaceAuthorization: initialization.authorization }
            : {}),
        },
        events,
      });
    }),
});
