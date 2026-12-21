import {
  type ContextEpochNumber,
  createProject,
  createSession,
  createWorkspace,
  err,
  normalizeProjectName,
  ok,
  Principal,
  type ProjectId,
  type ProjectPolicy,
  parse,
  type ResourceAddress,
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
  ProjectRepositoryError,
  ProjectRepositoryService,
  ProjectResourceProfilePortService,
  SessionRepositoryService,
  TransactionScope,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkspaceSandboxAuthorizationInitializationPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";

/** v2.0 BE-P1-02: ConversationOnly is retired for all new projects. */
export type CreateProjectResourceSelection = {
  readonly _tag: "Profile";
  readonly resourceProfileRef: string;
  readonly version: string;
};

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
  readonly existingProject?: boolean;
  readonly workspaceAuthorization?: import("@arbor/domain").WorkspaceSandboxAuthorization;
}

export interface ActiveDirectoryProjectMatch {
  readonly projectId: ProjectId;
  readonly rootWorkspaceId: WorkspaceId;
  readonly primarySessionId: SessionId;
}

export interface CreateProjectDependencies {
  readonly projects: ProjectRepositoryService & {
    readonly findActiveByDirectoryPath?: (
      path: string,
    ) => Effect.Effect<
      Option.Option<ActiveDirectoryProjectMatch>,
      ProjectRepositoryError,
      TransactionScope
    >;
  };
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
      const selection = payload.rootWorkspace.resourceSelection as {
        readonly _tag?: string;
        readonly resourceProfileRef?: string;
        readonly version?: string;
      };
      if (
        selection._tag !== "Profile" ||
        typeof selection.resourceProfileRef !== "string" ||
        typeof selection.version !== "string"
      ) {
        return commandErr({
          _tag: "ProjectResourceUnavailable",
          commandId: envelope.commandId,
        });
      }
      const profiles = dependencies.projectResourceProfiles;
      let canonicalPath = "";
      let trustedAddresses: ReadonlyArray<ResourceAddress> = [];
      let requiresActivation = false;
      if (profiles !== undefined) {
        const selected = yield* profiles.resolve(
          selection.resourceProfileRef,
          selection.version,
        );
        if (Option.isNone(selected)) {
          return commandErr({
            _tag: "ProjectResourceUnavailable",
            commandId: envelope.commandId,
          });
        }
        canonicalPath = selected.value.canonicalAddress.path;
        trustedAddresses = [selected.value.canonicalAddress];
        requiresActivation = true;
        if (selection.resourceProfileRef.startsWith("directory-")) {
          if (
            String(envelope.actor) !== "user:local" ||
            dependencies.projects.isDirectoryLinked === undefined
          ) {
            return commandErr({
              _tag: "ProjectResourceUnavailable",
              commandId: envelope.commandId,
            });
          }
          const alreadyLinked =
            yield* dependencies.projects.isDirectoryLinked(canonicalPath);
          if (alreadyLinked) {
            if (dependencies.projects.findActiveByDirectoryPath !== undefined) {
              const existingProject =
                yield* dependencies.projects.findActiveByDirectoryPath(
                  canonicalPath,
                );
              if (Option.isSome(existingProject)) {
                return ok({
                  result: {
                    projectId: existingProject.value.projectId,
                    rootWorkspaceId: existingProject.value.rootWorkspaceId,
                    primarySessionId: existingProject.value.primarySessionId,
                    existingProject: true,
                  },
                  events: [],
                });
              }
            }
            return commandErr({
              _tag: "ProjectResourceUnavailable",
              commandId: envelope.commandId,
            });
          }
        }
      } else if (dependencies.activations !== undefined) {
        // Production / activation-wired contexts must always supply ProjectResourceProfilePort.
        return commandErr({
          _tag: "ProjectResourceUnavailable",
          commandId: envelope.commandId,
        });
      }
      const resourceBoundary = {
        basisResponsibilityRevision:
          payload.rootWorkspace.responsibilityRevision,
        addresses: trustedAddresses,
      };
      const resourceBoundaryRevision = parse(ResourceBoundaryRevision)(0);
      const resourceSource = {
        _tag: "Profile" as const,
        resourceProfileRef: selection.resourceProfileRef,
        version: selection.version,
      };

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
      const isolationRoot = {
        _tag: "ProjectRootDirect" as const,
        hostRealPath: canonicalPath,
      };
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
          isolationRoot,
          depth: 0,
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
                  mode: "Restricted",
                  destinations: [],
                },
              },
            );

      const activationEvent: PendingDomainEvent | undefined = requiresActivation
        ? {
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
          }
        : undefined;
      if (activationEvent !== undefined) {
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
      }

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
        ...(activationEvent === undefined ? [] : [activationEvent]),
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
