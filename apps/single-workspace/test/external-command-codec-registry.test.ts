import { readFileSync } from "node:fs";
import {
  CommandHandlerRegistry,
  CommandInputContractRegistry,
  type DecideSandboxPolicyPreparation,
  makeAcceptWorkOutcomeHandler,
  makeCancelConversationResponseHandler,
  makeCancelWorkHandler,
  makeCommandInputContractRegistry,
  makeCompleteWorkHandler,
  makeConcludeVerificationHandler,
  makeDecideSandboxPolicyHandler,
  makeDeclareDependencyHandler,
  makeDeliverMessageHandler,
  makeGrantPermissionHandler,
  makeProduceDeliverableHandler,
  makeProjectGovernanceCommandHandlers,
  makeRecordDecisionHandler,
  makeRecordVerificationEvidenceHandler,
  makeResolveControlApprovalHandler,
  makeResolveExecutableApprovalHandler,
  makeResolveOutcomeUnknownActionHandler,
  makeResumeConversationResponseHandler,
  makeRetryVerificationHandler,
  makeRevokePermissionHandler,
  makeRevokeWorkspacePermissionRuleHandler,
  makeSatisfyDependencyHandler,
  makeSelectCurrentWorkHandler,
  makeSendMessageHandler,
  makeSetWorkspacePermissionModeHandler,
  makeStartVerificationHandler,
  makeSteerWorkHandler,
  makeSubmitHumanMessageHandler,
  makeWorkspaceSandboxAuthorizationHandlers,
  makeWorkspaceWorkCommandHandlers,
} from "@arbor/application";
import { makeExecutionLifecycleCommandHandlers } from "@arbor/execution-runtime";
import {
  AcceptanceRepository,
  ControlApprovalStore,
  ConversationResponseJobStore,
  DeliverableRepository,
  DependencyRepository,
  EnvironmentRevisionStore,
  EvidenceRepository,
  ExecutionRepository,
  FormationProposalStore,
  HumanMessageStore,
  InboxProjectionStore,
  MessageStore,
  PermissionGrantRepository,
  ProjectRepository,
  ProjectResourceProfilePort,
  ResourceOwnershipRepository,
  SandboxPolicyDecisionStore,
  SessionRepository,
  VerificationRepository,
  WorkContractRevisionRepository,
  WorkReadmissionGateStore,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { makeSingleWorkspaceCommandHandlerRegistryLive } from "../src/registry.js";
import { buildRecoveryAndPermissionCommandHandlers } from "../src/registry-recovery-handlers.js";
import { makeProjectResourceProfilePort } from "../src/settings/project-resource-profiles.js";

describe("external command codec registry parity", () => {
  it("has exactly one descriptor for every composed production handler", () => {
    const legacyCommandTypes = [
      "CreateProject",
      "CreateChildWorkspace",
      "AssignWork",
      "RenameProject",
      "CloseProject",
      "SelectCurrentWork",
      "AdmitExecution",
      "StopExecution",
      "SettleExecution",
      "SendMessage",
      "DeclareDependency",
      "ProduceDeliverable",
      "SatisfyDependency",
      "RecordDecision",
      "ResolveControlApproval",
      "ResolveExecutableApproval",
      "SteerWork",
      "CancelWork",
      "AcceptWorkOutcome",
      "CompleteWork",
      "StartVerification",
      "RecordVerificationEvidence",
      "ConcludeVerification",
      "GrantPermission",
      "DecideSandboxPolicy",
      "AuthorizeWorkspaceSandbox",
      "RevokeWorkspaceSandboxAuthorization",
      "RevokePermission",
      "SubmitHumanMessage",
      "ResumeConversationResponse",
      "CancelConversationResponse",
      "SetWorkspacePermissionMode",
      "RevokeWorkspacePermissionRule",
      "ResolveOutcomeUnknownAction",
    ];
    const unused = {} as never;
    const productionSource = readFileSync(
      "apps/single-workspace/src/registry.ts",
      "utf8",
    );
    const arrayStart = productionSource.indexOf("const handlers:");
    const arrayEnd = productionSource.indexOf("];", arrayStart);
    if (arrayStart < 0 || arrayEnd < 0) {
      throw new Error("could not locate production command handler array");
    }
    const productionArray = productionSource.slice(arrayStart, arrayEnd);
    // BindWorkspaceSandboxPolicy is an internal System command. It is
    // deliberately present in the production handler registry but has no
    // external command codec descriptor.
    const directFactories = [
      ...productionArray.matchAll(/\b(make[A-Z]\w+Handler)\s*\(/g),
    ].map((match) => match[1] ?? "");
    const factories = {
      makeAcceptWorkOutcomeHandler,
      makeCancelConversationResponseHandler,
      makeCancelWorkHandler,
      makeCompleteWorkHandler,
      makeConcludeVerificationHandler,
      makeDeclareDependencyHandler,
      makeDecideSandboxPolicyHandler,
      makeDeliverMessageHandler,
      makeGrantPermissionHandler,
      makeProduceDeliverableHandler,
      makeRecordDecisionHandler,
      makeRecordVerificationEvidenceHandler,
      makeRetryVerificationHandler,
      makeResolveControlApprovalHandler,
      makeResolveExecutableApprovalHandler,
      makeResolveOutcomeUnknownActionHandler,
      makeResumeConversationResponseHandler,
      makeRevokePermissionHandler,
      makeRevokeWorkspacePermissionRuleHandler,
      makeSatisfyDependencyHandler,
      makeSelectCurrentWorkHandler,
      makeSendMessageHandler,
      makeSetWorkspacePermissionModeHandler,
      makeStartVerificationHandler,
      makeSteerWorkHandler,
      makeSubmitHumanMessageHandler,
    } as const;
    // BindWorkspaceSandboxPolicy and RetireChildWorkspace are internal domain
    // commands: deliberately present in the production handler registry without
    // an external command codec descriptor.
    const internalOnlyFactories = new Set([
      "makeBindWorkspaceSandboxPolicyHandler",
      "makeRetireChildWorkspaceHandler",
      "makeStartWorkspaceVerificationHandler",
    ]);
    const productionHandlerTypes = directFactories
      .filter((name) => !internalOnlyFactories.has(name))
      .map((name) => {
        const factory = factories[name as keyof typeof factories];
        if (factory === undefined) {
          throw new Error(`unhandled production command factory: ${name}`);
        }
        return factory(unused).commandType;
      });
    expect(directFactories).toContain("makeBindWorkspaceSandboxPolicyHandler");
    expect(directFactories).toContain("makeRetireChildWorkspaceHandler");
    expect(directFactories).toContain("makeStartWorkspaceVerificationHandler");
    expect(productionArray).toContain(
      "makeWorkspaceSandboxAuthorizationHandlers",
    );
    productionHandlerTypes.push(
      ...makeWorkspaceSandboxAuthorizationHandlers({
        workspaces: unused,
        executions: unused,
        authorizations: unused,
        clock: unused,
      }).map((handler) => handler.commandType),
    );
    if (productionArray.includes("...makeWorkspaceWorkCommandHandlers(")) {
      productionHandlerTypes.push(
        ...makeWorkspaceWorkCommandHandlers(unused).map(
          (handler) => handler.commandType,
        ),
      );
    }
    if (productionArray.includes("...makeProjectGovernanceCommandHandlers(")) {
      productionHandlerTypes.push(
        ...makeProjectGovernanceCommandHandlers(unused).map(
          (handler) => handler.commandType,
        ),
      );
    }
    if (
      productionArray.includes("...makeExecutionLifecycleCommandHandlers(") ||
      productionArray.includes("...executionLifecycleHandlers")
    ) {
      productionHandlerTypes.push(
        ...makeExecutionLifecycleCommandHandlers(unused).map(
          (handler) => handler.commandType,
        ),
      );
    }
    if (
      productionArray.includes("...buildRecoveryAndPermissionCommandHandlers(")
    ) {
      productionHandlerTypes.push(
        ...buildRecoveryAndPermissionCommandHandlers({
          readmissionGate: unused,
        } as never).map((handler) => handler.commandType),
      );
    }
    // Production wraps SteerWork with the Critical Steer/Stop composite before
    // placing it in the handler array, so the source inventory sees the bound
    // variable rather than a direct factory call.
    if (productionArray.includes("criticalSteerHandler")) {
      productionHandlerTypes.push(makeSteerWorkHandler(unused).commandType);
    }

    const registry = makeCommandInputContractRegistry(productionHandlerTypes);
    expect(registry.commandTypes).toHaveLength(38);
    expect(new Set(registry.commandTypes).size).toBe(38);
    expect(
      registry.commandTypes
        .filter(
          (commandType) =>
            commandType !== "DeliverMessage" &&
            commandType !== "RetryVerification" &&
            commandType !== "RetryWorkExecution" &&
            commandType !== "ResolveApproval",
        )
        .toSorted(),
    ).toEqual(legacyCommandTypes.toSorted());
    expect(registry.lookup("ResolveApproval")).toMatchObject({
      commandType: "ResolveApproval",
      externalOriginAllowed: true,
      externalOriginPolicy: "external human approval",
    });
    expect(registry.lookup("DeliverMessage")).toMatchObject({
      commandType: "DeliverMessage",
      externalWireCodecVersion: 1,
      externalOriginAllowed: false,
    });
    expect(registry.lookup("RetryVerification")).toMatchObject({
      commandType: "RetryVerification",
      externalOriginAllowed: true,
      externalOriginPolicy: "external authenticated human",
    });
    expect(registry.commandTypes.toSorted()).toEqual(
      productionHandlerTypes.toSorted(),
    );
    expect(registry.lookup("ReviseDependencyContract")).toBeUndefined();
    expect(registry.lookup("CreateWorktree")).toBeUndefined();
    expect(registry.lookup("BindWorkspaceSandboxPolicy")).toBeUndefined();
    expect(registry.lookup("RetireChildWorkspace")).toBeUndefined();
  });

  it("fails closed when the handler set has a missing, duplicate, or extra command", () => {
    const current = makeCommandInputContractRegistry().commandTypes;
    const first = current[0] ?? "CreateProject";
    expect(() => makeCommandInputContractRegistry(current.slice(1))).toThrow();
    expect(() =>
      makeCommandInputContractRegistry([...current, first]),
    ).toThrow();
    expect(() =>
      makeCommandInputContractRegistry([...current, "FactoryOnly"]),
    ).toThrow();
  });

  it("matches the actual production composition with ControlApprovalStore present or absent", () => {
    const actualTypes = (includeControlApprovalStore: boolean) => {
      const baseServices = [
        Layer.succeed(ProjectRepository, {} as never),
        Layer.succeed(
          ProjectResourceProfilePort,
          makeProjectResourceProfilePort([]),
        ),
        Layer.succeed(WorkspaceRepository, {} as never),
        Layer.succeed(ResourceOwnershipRepository, {} as never),
        Layer.succeed(SessionRepository, {} as never),
        Layer.succeed(WorkRepository, {} as never),
        Layer.succeed(WorkContractRevisionRepository, {} as never),
        Layer.succeed(ExecutionRepository, {} as never),
        Layer.succeed(WorkWaitStore, {} as never),
        Layer.succeed(WorkReadmissionGateStore, {
          hasBlockingSource: () => Effect.succeed(Option.none()),
        }),
        Layer.succeed(FormationProposalStore, {} as never),
        Layer.succeed(InboxProjectionStore, {} as never),
        Layer.succeed(MessageStore, {} as never),
        Layer.succeed(VerificationRepository, {} as never),
        Layer.succeed(AcceptanceRepository, {} as never),
        Layer.succeed(PermissionGrantRepository, {} as never),
        Layer.succeed(SandboxPolicyDecisionStore, {} as never),
        Layer.succeed(WorkspaceSandboxAuthorizationStore, {} as never),
        Layer.succeed(HumanMessageStore, {} as never),
        Layer.succeed(ConversationResponseJobStore, {} as never),
        Layer.succeed(DependencyRepository, {} as never),
        Layer.succeed(DeliverableRepository, {} as never),
        Layer.succeed(EnvironmentRevisionStore, {} as never),
        Layer.succeed(EvidenceRepository, {} as never),
        Layer.succeed(SqlClient, {} as never),
      ] as const;
      const services = includeControlApprovalStore
        ? Layer.mergeAll(
            ...baseServices,
            Layer.succeed(ControlApprovalStore, {} as never),
          )
        : Layer.mergeAll(...baseServices);
      const registryLayer = Layer.provide(
        makeSingleWorkspaceCommandHandlerRegistryLive(
          undefined,
          undefined,
          {} as DecideSandboxPolicyPreparation,
        ),
        services,
      );
      const registry = Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* CommandHandlerRegistry;
          }),
          registryLayer,
        ),
      );
      expect(Option.isSome(registry.lookup("BindWorkspaceSandboxPolicy"))).toBe(
        true,
      );
      expect(Option.isSome(registry.lookup("RetireChildWorkspace"))).toBe(true);
      expect(
        CommandInputContractRegistry.lookup("RetireChildWorkspace"),
      ).toBeUndefined();
      return CommandInputContractRegistry.commandTypes.filter((type) =>
        Option.isSome(registry.lookup(type)),
      );
    };

    const withApproval = actualTypes(true);
    const withoutApproval = actualTypes(false);
    const fullRegistry = makeCommandInputContractRegistry(withApproval);
    const reducedRegistry = makeCommandInputContractRegistry(withoutApproval);

    expect(withApproval).toHaveLength(38);
    expect(fullRegistry.commandTypes).toHaveLength(38);
    expect(withoutApproval).toHaveLength(37);
    expect(reducedRegistry.commandTypes).toHaveLength(37);
    expect(reducedRegistry.lookup("ResolveControlApproval")).toBeUndefined();
    expect(withApproval.toSorted()).toEqual(
      CommandInputContractRegistry.commandTypes.toSorted(),
    );
    expect(withoutApproval.toSorted()).toEqual(
      CommandInputContractRegistry.commandTypes
        .filter((type) => type !== "ResolveControlApproval")
        .toSorted(),
    );
    for (const factoryOnly of [
      "ReviseDependencyContract",
      "WithdrawDependency",
      "MarkDependencyUnfulfillable",
      "RegisterProjectTool",
      "CreateWorktree",
      "RetireWorktree",
    ]) {
      expect(fullRegistry.lookup(factoryOnly)).toBeUndefined();
      expect(reducedRegistry.lookup(factoryOnly)).toBeUndefined();
    }
  });

  it("keeps codec acceptance separate from external-origin policy", () => {
    const registry = makeCommandInputContractRegistry();
    expect(registry.lookup("AssignWork")?.externalOriginAllowed).toBe(false);
    expect(registry.lookup("AssignWork")?.externalOriginPolicy).toBe(
      "reject external; agent-originated",
    );
    expect(registry.lookup("CreateProject")?.externalOriginAllowed).toBe(true);
    for (const projectCommand of ["RenameProject", "CloseProject"] as const) {
      expect(registry.lookup(projectCommand)?.externalOriginAllowed).toBe(true);
      expect(registry.lookup(projectCommand)?.externalOriginPolicy).toBe(
        "authenticated local human external governance; exact actor/principal and ProjectGovernanceAuthority; no Agent origin",
      );
    }
    expect(registry.lookup("SubmitHumanMessage")?.externalOriginAllowed).toBe(
      true,
    );
    expect(registry.lookup("AdmitExecution")?.externalOriginAllowed).toBe(
      false,
    );
  });

  it("accepts only the v2 Profile/ConversationOnly resource selector for CreateProject", () => {
    const workspaceId = "ws_018f2b3c-4d5e-7abc-8def-0123456789ab";
    const sessionId = "ses_018f2b3c-4d5e-7abc-8def-0123456789ab";
    const base = {
      name: "Project",
      revision: 0,
      projectPolicy: { delegationCeiling: 1 },
      projectPolicyRevision: 0,
      defaultConfiguration: {},
      environmentRef: "local",
      rootWorkspaceId: workspaceId,
      primarySession: { sessionId, contextEpoch: 0 },
      rootWorkspace: {
        name: "root",
        responsibilityDefinition: {
          purpose: "Project",
          ownedResponsibilities: [],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: 0,
        agentBinding: {
          _tag: "ResponsibilityBoundAgentBinding",
          workspaceId,
        },
        workspacePolicy: { delegationCeiling: 1 },
        workspacePolicyRevision: 0,
        revision: 0,
      },
    };
    const contract = CommandInputContractRegistry.lookup("CreateProject");
    expect(contract).toBeDefined();
    const profileSelection = contract?.decodePayload({
      ...base,
      rootWorkspace: {
        ...base.rootWorkspace,
        resourceSelection: {
          _tag: "Profile",
          resourceProfileRef: "project-root",
          version: "v-test",
        },
      },
    });
    expect(profileSelection?.ok).toBe(true);
    expect(
      contract?.decodePayload({
        ...base,
        rootWorkspace: {
          ...base.rootWorkspace,
          resourceSelection: { _tag: "ConversationOnly" },
        },
      }).ok,
    ).toBe(true);
    const legacy = contract?.decodePayload({
      ...base,
      rootWorkspace: {
        ...base.rootWorkspace,
        resourceBoundary: { basisResponsibilityRevision: 0, addresses: [] },
        resourceBoundaryRevision: 0,
      },
    });
    expect(legacy?.ok).toBe(false);
    const mixed = contract?.decodePayload({
      ...base,
      rootWorkspace: {
        ...base.rootWorkspace,
        resourceSelection: { _tag: "ConversationOnly" },
        resourceBoundary: { basisResponsibilityRevision: 0, addresses: [] },
        resourceBoundaryRevision: 0,
      },
    });
    expect(mixed?.ok).toBe(false);
  });
});
