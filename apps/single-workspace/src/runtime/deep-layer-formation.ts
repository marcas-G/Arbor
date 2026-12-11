import type {
  AgentActionHandlerInput,
  AgentActionOutcome,
} from "@arbor/agent-runtime";
import {
  anchorDraftAddressesToParent,
  type CommandGatewayService,
  deriveFormationIds,
  formationAssignPlan,
  formationCreatePlan,
  formationInitialPromptPlan,
  isAnchoredBoundaryWithinParent,
  newFormationProposalId,
} from "@arbor/application";
import {
  Actor,
  admitFormationProposal,
  type ChildWorkspaceProposal,
  Principal,
  parse,
  regionContains,
  type Workspace,
} from "@arbor/domain";
import {
  type AgentLoopStepStoreService,
  type ClockService,
  type OwnershipWriteServiceService,
  type ProjectEnvironmentPortService,
  type ProviderTurnStoreService,
  resourceRegionComparator,
  type SessionRepositoryService,
  type TransactionPortService,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commitDurableControlActionEffect } from "./durable-control-action-effect.js";

export interface DeepLayerFormationDependencies {
  readonly gateway: CommandGatewayService;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly ownershipWrite?: Partial<
    Pick<OwnershipWriteServiceService, "activatePendingWorkspaceResource">
  >;
  readonly environment?: Pick<ProjectEnvironmentPortService, "resolve">;
  readonly loopSteps?: AgentLoopStepStoreService;
  readonly providerTurns?: Pick<
    ProviderTurnStoreService,
    "findManifestByTurn" | "findSettledResult"
  >;
  readonly sessions?: Pick<SessionRepositoryService, "appendItemIdempotent">;
}

const observationOutcome = (text: string): AgentActionOutcome => ({
  _tag: "Observation",
  source: "Runtime",
  observation: { text, truncated: false },
});

/** Bounded autonomous L1+ -> L2+ formation (H-ReAct Wave A):
 * anchors relative boundary drafts to the parent's isolated root, validates
 * containment, creates the child via CommandGateway, activates its resource,
 * dispatches initialPrompt/initialWork, and commits the durable P9 observation
 * outside any nested transaction. */
export const executeDeepLayerFormation = (input: {
  readonly handlerInput: AgentActionHandlerInput;
  readonly sender: Workspace;
  readonly proposal: ChildWorkspaceProposal;
  readonly rawActionProposal: unknown;
  readonly nextDepth: number;
  readonly dependencies: DeepLayerFormationDependencies;
}): Effect.Effect<AgentActionOutcome, unknown> =>
  Effect.gen(function* () {
    const {
      handlerInput,
      sender,
      proposal,
      rawActionProposal,
      nextDepth,
      dependencies,
    } = input;
    const { execution } = handlerInput;

    if (execution.stopRequestedAt !== null) {
      return observationOutcome(
        "ChildWorkspaceCreationDeferred: Execution is stopping; cannot create child workspace now.",
      );
    }

    const anchored = anchorDraftAddressesToParent(
      sender,
      proposal.resourceBoundaryDraft.addresses,
    );
    if (!anchored.ok) {
      return observationOutcome(
        `FormationBoundaryOutsideParentCeiling: ${anchored.reason}. Keep resourceBoundaryDraft paths inside the parent workspace root.`,
      );
    }

    if (dependencies.environment !== undefined) {
      const [resolvedParent, resolvedDraft] = yield* Effect.all(
        [
          dependencies.environment.resolve(
            execution.projectId,
            sender.resourceBoundary.addresses,
          ),
          dependencies.environment.resolve(
            execution.projectId,
            anchored.addresses,
          ),
        ],
        { concurrency: 1 },
      );
      const subsetVerified =
        resolvedParent.observedEnvironmentRevision ===
          resolvedDraft.observedEnvironmentRevision &&
        resolvedDraft.regions.every((draftRegion) =>
          resolvedParent.regions.some((parentRegion) =>
            regionContains(parentRegion, draftRegion, resourceRegionComparator),
          ),
        );
      if (!subsetVerified) {
        return observationOutcome(
          "FormationBoundaryOutsideParentCeiling: Proposed resourceBoundaryDraft escapes the parent workspace boundary.",
        );
      }
    } else if (
      anchored.parentBaseDir !== undefined &&
      !isAnchoredBoundaryWithinParent(
        sender,
        anchored.addresses,
        anchored.parentBaseDir,
      )
    ) {
      return observationOutcome(
        "FormationBoundaryOutsideParentCeiling: Proposed resourceBoundaryDraft escapes the parent workspace boundary.",
      );
    }

    const proposalId = newFormationProposalId(
      `${execution.executionId}:${JSON.stringify(rawActionProposal)}`,
    );
    const anchoredProposal: ChildWorkspaceProposal = {
      ...proposal,
      resourceBoundaryDraft: {
        ...proposal.resourceBoundaryDraft,
        addresses: anchored.addresses,
      },
    };
    const record = admitFormationProposal({
      proposalId,
      parentWorkspaceId: execution.workspaceId,
      proposal: anchoredProposal,
    });
    const formationIds = deriveFormationIds(proposalId, 1);
    const parentPrincipal = parse(Principal)(
      `workspace:${String(sender.workspaceId)}`,
    );
    const parentActor = parse(Actor)(`agent:${String(sender.workspaceId)}`);
    const causationRef = `deep-formation:${String(execution.executionId)}:${String(proposalId)}`;
    const now = yield* dependencies.clock.now();

    const create = formationCreatePlan({
      snapshot: record,
      ids: formationIds,
      projectId: execution.projectId,
      actor: parentActor,
      principal: parentPrincipal,
    });
    const createReceipt = yield* dependencies.gateway.execute(
      {
        commandType: "CreateChildWorkspace",
        commandId: formationIds.createCommandId,
        projectId: execution.projectId,
        actor: parentActor,
        issuedAt: now,
        causationRef,
        payload: create.payload,
      },
      {
        _tag: "System",
        principal: parentPrincipal,
        causationRef,
      },
      create.authority,
    );
    if (createReceipt.resolution._tag !== "Committed") {
      const detail =
        createReceipt.resolution._tag === "TerminalRejected"
          ? JSON.stringify(createReceipt.resolution.error)
          : JSON.stringify(createReceipt.resolution);
      return observationOutcome(
        `ChildWorkspaceCreationDenied(${formationIds.workspaceId}): ${detail}`,
      );
    }

    if (
      dependencies.ownershipWrite?.activatePendingWorkspaceResource !==
      undefined
    ) {
      const activatePending =
        dependencies.ownershipWrite.activatePendingWorkspaceResource;
      const createdChild = yield* Effect.match(
        dependencies.tx.transact(
          dependencies.workspaces.findById(formationIds.workspaceId),
        ),
        {
          onFailure: () => Option.none(),
          onSuccess: (value) => value,
        },
      );
      if (Option.isSome(createdChild)) {
        yield* Effect.match(
          activatePending(
            execution.projectId,
            formationIds.workspaceId,
            createdChild.value.resourceBoundaryRevision,
            createdChild.value.resourceBoundary.addresses,
          ),
          {
            onFailure: () => undefined,
            onSuccess: () => undefined,
          },
        );
      }
    }

    let dispatchSuffix = ".";
    const assign = formationAssignPlan({
      snapshot: record,
      ids: formationIds,
      projectId: execution.projectId,
      actor: parentActor,
      principal: parentPrincipal,
    });
    if (assign !== null) {
      const assignReceipt = yield* dependencies.gateway.execute(
        {
          commandType: "AssignWork",
          commandId: formationIds.assignCommandId,
          projectId: execution.projectId,
          actor: parentActor,
          issuedAt: yield* dependencies.clock.now(),
          causationRef,
          payload: assign.payload,
        },
        {
          _tag: "System",
          principal: parentPrincipal,
          causationRef,
        },
        assign.authority,
      );
      dispatchSuffix =
        assignReceipt.resolution._tag === "Committed"
          ? "; initial instructions dispatched."
          : `; initial work dispatch rejected: ${JSON.stringify(assignReceipt.resolution).slice(0, 240)}.`;
    } else {
      const initialPrompt = formationInitialPromptPlan({
        snapshot: record,
        ids: formationIds,
        projectId: execution.projectId,
      });
      if (initialPrompt !== null) {
        const promptReceipt = yield* dependencies.gateway.execute(
          {
            commandType: "SubmitHumanMessage",
            commandId: formationIds.initialPromptCommandId,
            projectId: execution.projectId,
            actor: initialPrompt.actor,
            issuedAt: yield* dependencies.clock.now(),
            causationRef,
            payload: initialPrompt.payload,
          },
          {
            _tag: "System",
            principal: initialPrompt.principal,
            causationRef,
          },
          initialPrompt.authority,
        );
        dispatchSuffix =
          promptReceipt.resolution._tag === "Committed"
            ? "; initial instructions dispatched."
            : `; initial prompt dispatch rejected: ${JSON.stringify(promptReceipt.resolution).slice(0, 240)}.`;
      }
    }

    const resultText = `ChildWorkspaceCreated(${formationIds.workspaceId}, name="${proposal.name}", depth=${nextDepth}, autonomous=true)${dispatchSuffix}`;

    if (
      dependencies.loopSteps !== undefined &&
      dependencies.sessions !== undefined &&
      dependencies.providerTurns !== undefined &&
      handlerInput.actionContext !== undefined &&
      handlerInput.loopStepFence !== undefined &&
      handlerInput.logicalActionId !== undefined
    ) {
      const committed = yield* commitDurableControlActionEffect({
        handlerInput,
        expectedToolName: "propose_workspace",
        tx: dependencies.tx,
        loopSteps: dependencies.loopSteps,
        providerTurns: dependencies.providerTurns,
        sessions: dependencies.sessions,
        clock: dependencies.clock,
        effect: () =>
          Effect.succeed({
            value: formationIds.workspaceId,
            result: {
              observation: {
                text: resultText,
                truncated: false as const,
              },
              canonicalRefs: [formationIds.workspaceId],
            },
          }),
      });
      return committed.outcome;
    }

    return observationOutcome(resultText);
  });
