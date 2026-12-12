import {
  type ExecutionSettlement,
  executionEpisode,
  type ProviderTurnId,
  type Work,
  type Workspace,
} from "@arbor/domain";
import type { ControlBasis, InstructionFragment } from "@arbor/model-context";
import type {
  AgentLoopStepRecord,
  ExecutionDriverError,
  PortableInputItem,
} from "@arbor/ports";
import { DecisionRequestStore } from "@arbor/ports";
import { Effect, Option } from "effect";
import type { ModelDecisionOutcome } from "../../agent-loop-policy.js";
import type { AgentPreferenceFragmentSpec } from "../../agent-preferences.js";
import type { SummaryCompactionInput } from "../../compaction-coordinator.js";
import {
  GENERIC_INSTRUCTION_ASSETS,
  instructionAssetFragment,
} from "../../prompt-assets.js";
import {
  assembleWorkContext,
  type WorkContextAssembly,
  type WorkspaceHierarchyContext,
} from "../../work-context.js";
import type { ModelDecisionDependencies } from "../contract.js";
import {
  classifySubmittedDecisionBindingFailure,
  isPinnedSubmittedDecisionReplay,
} from "../submitted-replay.js";
import type { DecisionInstructionError } from "./errors.js";

type InstructionDependencies = Pick<
  ModelDecisionDependencies,
  "input" | "tx" | "loopSteps" | "providerTurns"
>;

export type CompactionWorkPinning = Pick<
  SummaryCompactionInput,
  "pinnedInstructions" | "pinnedInstructionFragments" | "controlBasis"
>;

type InstructionAssembly =
  | ModelDecisionOutcome
  | {
      readonly _tag: "Assembled";
      readonly workContext: WorkContextAssembly;
      readonly compactionWorkPinning: CompactionWorkPinning;
      readonly conversationActionFragments: ReadonlyArray<InstructionFragment>;
      readonly workExecutionLoopAsset: typeof GENERIC_INSTRUCTION_ASSETS.baseLoop;
      readonly instructionContents: Map<string, string>;
    };

/** Assemble canonical instruction fragments and the exact decision request
 * context. Input arrays belong to the current decision attempt. */
export const assembleDecisionInstructions = (
  dependencies: InstructionDependencies,
  phase: {
    readonly workspace: Option.Some<Workspace>;
    readonly currentWork: Work | null;
    readonly hierarchy?: WorkspaceHierarchyContext;
    readonly controlBasis: ControlBasis;
    readonly conversationExecution: boolean;
    readonly loopStep: AgentLoopStepRecord | undefined;
    readonly providerTurnId: ProviderTurnId;
    readonly inputItems: PortableInputItem[];
    readonly messageContextRefs: string[];
    readonly languagePreferenceFragment?: AgentPreferenceFragmentSpec;
    readonly proposeSettlement: (
      settlement: ExecutionSettlement,
    ) => Effect.Effect<ModelDecisionOutcome, ExecutionDriverError>;
  },
): Effect.Effect<
  InstructionAssembly,
  DecisionInstructionError,
  DecisionRequestStore
> => {
  const { input, tx, loopSteps, providerTurns } = dependencies;
  const {
    workspace,
    currentWork,
    controlBasis,
    conversationExecution,
    loopStep,
    providerTurnId,
    inputItems,
    messageContextRefs,
    proposeSettlement,
  } = phase;
  return Effect.gen(function* () {
    const decisionRequests = yield* DecisionRequestStore;
    const workContext = assembleWorkContext(
      workspace.value,
      currentWork,
      input.execution,
      phase.hierarchy,
    );
    const languagePin = phase.languagePreferenceFragment;
    const compactionWorkPinning =
      executionEpisode(input.execution)?._tag === "WorkEpisode"
        ? {
            pinnedInstructions: [
              ...workContext.fragments.map((fragment) => ({
                slotId: fragment.scope,
                authorityRole: fragment.authorityRole,
                text:
                  workContext.contents.get(fragment.contentRef) ??
                  fragment.contentRef,
              })),
              ...(languagePin === undefined
                ? []
                : [
                    {
                      slotId: "agent-response-language",
                      authorityRole: "A3" as const,
                      text: languagePin.text,
                    },
                  ]),
            ],
            pinnedInstructionFragments: [
              ...workContext.fragments.map((fragment) => ({
                identity: fragment.identity,
                revision: fragment.revision,
                hash: fragment.hash,
                source: fragment.source,
                scope: fragment.scope,
              })),
              ...(languagePin === undefined
                ? []
                : [
                    {
                      identity: languagePin.fragment.identity,
                      revision: languagePin.fragment.revision,
                      hash: languagePin.fragment.hash,
                      source: languagePin.fragment.source,
                      scope: languagePin.fragment.scope,
                    },
                  ]),
            ],
            controlBasis,
          }
        : {};
    const isRootWorkspace = workspace.value.parentWorkspaceId === null;
    const conversationActionAsset = isRootWorkspace
      ? GENERIC_INSTRUCTION_ASSETS.rootConversationAction
      : GENERIC_INSTRUCTION_ASSETS.childConversationAction;
    const conversationActionFragments = conversationExecution
      ? [
          instructionAssetFragment(
            isRootWorkspace
              ? "root-conversation-action"
              : "child-conversation-action",
            conversationActionAsset,
          ),
        ]
      : [];
    const workExecutionLoopAsset = GENERIC_INSTRUCTION_ASSETS.baseLoop;
    const instructionContents = new Map(workContext.contents);
    if (conversationExecution) {
      instructionContents.set(
        conversationActionAsset.contentRef,
        conversationActionAsset.text,
      );
    }
    const boundEpisode = executionEpisode(input.execution);
    if (boundEpisode?._tag === "DecisionEpisode") {
      const request = yield* tx.transact(
        decisionRequests.findById(boundEpisode.decisionId),
      );
      if (Option.isNone(request)) {
        return yield* proposeSettlement({
          _tag: "Failed",
          failure: {
            _tag: "ExecutionFailure",
            reason: "DecisionRequestMissingOrSettled",
          },
        });
      }
      let requestContextRevision = request.value.revision;
      if (request.value.state._tag !== "Pending") {
        const pinnedActions =
          loopStep !== undefined && loopSteps !== undefined
            ? yield* tx.transact(loopSteps.listActions(loopStep.identity))
            : [];
        const pendingSelectionAction = pinnedActions.find(
          (action) =>
            action.actionIndex === loopStep?.nextActionIndex &&
            action.routeKind === "Control" &&
            action.actionKind === "select_current_work" &&
            action.state === "Pending",
        );
        const pinnedProviderResult =
          loopStep !== undefined && providerTurns !== undefined
            ? yield* tx.transact(
                providerTurns.findSettledResult(loopStep.providerTurnId),
              )
            : undefined;
        const replayingPinnedSelection = isPinnedSubmittedDecisionReplay({
          executionWorkspaceId: String(input.execution.workspaceId),
          episode: boundEpisode,
          request: request.value,
          workspace: Option.isSome(workspace)
            ? {
                currentWorkId:
                  workspace.value.currentWorkId === null
                    ? null
                    : String(workspace.value.currentWorkId),
                revision: Number(workspace.value.revision),
              }
            : undefined,
          step: loopStep,
          pendingAction: pendingSelectionAction,
          providerTurnId: String(providerTurnId),
          providerResult:
            pinnedProviderResult?._tag === "SettledSuccess"
              ? {
                  _tag: "SettledSuccess",
                  manifestId: String(pinnedProviderResult.manifestId),
                }
              : undefined,
        });
        const bindingFailure = classifySubmittedDecisionBindingFailure({
          executionWorkspaceId: String(input.execution.workspaceId),
          episode: boundEpisode,
          request: request.value,
          workspace: Option.isSome(workspace)
            ? {
                currentWorkId:
                  workspace.value.currentWorkId === null
                    ? null
                    : String(workspace.value.currentWorkId),
                revision: Number(workspace.value.revision),
              }
            : undefined,
          step: loopStep,
          pendingAction: pendingSelectionAction,
          providerTurnId: String(providerTurnId),
          providerResult:
            pinnedProviderResult?._tag === "SettledSuccess"
              ? {
                  _tag: "SettledSuccess",
                  manifestId: String(pinnedProviderResult.manifestId),
                }
              : undefined,
        });
        if (
          bindingFailure !== undefined &&
          loopStep !== undefined &&
          pendingSelectionAction !== undefined
        ) {
          return {
            _tag: "SubmittedDecisionBindingMismatch" as const,
            failureCode: bindingFailure,
            logicalStepNo: loopStep.identity.logicalStepNo,
            repairAttempt: loopStep.identity.repairAttempt,
            providerTurnId: loopStep.providerTurnId,
            logicalActionId: pendingSelectionAction.logicalActionId,
          };
        }
        if (!replayingPinnedSelection) {
          return yield* proposeSettlement({
            _tag: "Failed",
            failure: {
              _tag: "ExecutionFailure",
              reason: "DecisionRequestMissingOrSettled",
            },
          });
        }
        // The submitted canonical request is the result of this exact
        // pinned SelectCurrentWork Action. Rebuild its original decision
        // context only long enough to replay the settled Provider result;
        // no new Provider request or action is admitted from this snapshot.
        requestContextRevision = boundEpisode.requestRevision;
      }
      inputItems.push({
        _tag: "ContextUpdate",
        sourceRef: `decision-request:${boundEpisode.decisionId}`,
        revision: requestContextRevision,
        updateKind: "Full",
        text: JSON.stringify({
          decisionKind: "SelectCurrentWork",
          candidateWorkIds: request.value.candidateWorkIds,
          workspaceRevision: request.value.workspaceRevision,
        }),
      });
      messageContextRefs.push(
        `decision-request:${boundEpisode.decisionId}:${String(requestContextRevision)}`,
      );
    }
    return {
      _tag: "Assembled" as const,
      workContext,
      compactionWorkPinning,
      conversationActionFragments,
      workExecutionLoopAsset,
      instructionContents,
    };
  });
};
