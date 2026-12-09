import type { Execution, ExecutionId } from "@arbor/domain";
import { executionEpisode, workEpisode } from "@arbor/domain";
import {
  ControlToolCatalogPort,
  type ControlToolCatalogPortService,
  type ModelFacingControlToolDefinition,
  type ModelFacingToolDefinition,
  sha256Hex,
  ToolCatalogPort,
  type ToolCatalogPortService,
  type TransactionOperationalFailure,
  TransactionPort,
  VerificationRepository,
  type VerificationRepositoryError,
} from "@arbor/ports";
import { Context, Effect, Layer, Option } from "effect";

export type ExecutionPurpose =
  | "RootConversation"
  | "WorkspaceWork"
  | "WorkspaceInput"
  | "WorkspaceDecision"
  | "LegacyAmbiguous"
  | "ExecutionBoundSpecialist"
  | "Verifier";

export interface ResolvedTurnProfile {
  readonly purpose: ExecutionPurpose;
  readonly profileVersion: "turn-profile-v1";
  readonly outputContractRef: string;
  readonly executableTools: ReadonlyArray<ModelFacingToolDefinition>;
  readonly controlTools: ReadonlyArray<ModelFacingControlToolDefinition>;
  readonly contextPolicyRef: string;
  readonly fingerprint: string;
}

export interface TurnProfileResolverService {
  readonly resolve: (input: {
    readonly execution: Execution;
    readonly conversation: boolean;
    readonly networkEnabled?: boolean;
  }) => Effect.Effect<
    ResolvedTurnProfile,
    | import("@arbor/ports").ToolCatalogError
    | VerificationRepositoryError
    | TransactionOperationalFailure
  >;
}

export class TurnProfileResolver extends Context.Service<
  TurnProfileResolver,
  TurnProfileResolverService
>()("arbor/TurnProfileResolver") {}

const purposeOf = (
  execution: Execution,
  conversation: boolean,
): ExecutionPurpose =>
  execution.binding._tag === "ExecutionBoundAgentBinding"
    ? "ExecutionBoundSpecialist"
    : executionEpisode(execution)?._tag === "ConversationResponseEpisode" ||
        conversation
      ? "RootConversation"
      : executionEpisode(execution)?._tag === "InboxEpisode"
        ? "WorkspaceInput"
        : executionEpisode(execution)?._tag === "DecisionEpisode"
          ? "WorkspaceDecision"
          : workEpisode(execution) !== null
            ? "WorkspaceWork"
            : "LegacyAmbiguous";

/** MAC-P4 owns any future runtime subagent surface. Historical
 * ExecutionBound specialists fail closed until that phase is authorized. */
const specialistControls = new Set<string>();

const verifierControls = new Set([
  "core.control.record-verification-evidence",
  "core.control.conclude-verification",
]);

/** BE-P0-13 / CONV-01: Independent Verifier is strictly restricted to read-only
 * inspection tools plus test `shell` — never source-write tools (`write`,
 * `edit`, `patch`, `delete`, `move`). */
const verifierExecutableTools = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "load_skill",
  "read_artifact",
  "fetch",
  "websearch",
  "shell",
]);

/** BE-P1-10 / Domain 04 §1.1: RootConversation exposes admitted read-only
 * inspection tools directly, plus network tools when Workspace network is
 * Enabled, without exposing write/mutation tools or shell. */
const rootConversationReadOnlyTools = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "load_skill",
  "read_artifact",
]);
const rootConversationNetworkTools = new Set(["fetch", "websearch"]);

/** BE-P1-10: WorkspaceInput (InboxEpisode) exposes read-only read@2 and list@2. */
const workspaceInputReadOnlyTools = new Set(["read", "list"]);

const decisionControls = new Set(["core.control.select-current-work"]);

const workControls = new Set([
  "core.control.allocate-workspace-sandbox",
  "core.control.assign-work",
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.escalate",
  "core.control.list-workspaces",
  "core.control.read-workspace",
  "core.control.wait",
  "core.control.update-plan",
  "core.control.claim-completion",
  "core.control.propose-workspace",
  "core.control.ask-question",
]);

/** W2W v1 2B surface: WorkspaceInput (InboxEpisode) exposes consistent
 * parent downward actions, child escalation, and read-only inspection. */
const inputControls = new Set([
  "core.control.allocate-workspace-sandbox",
  "core.control.assign-work",
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.escalate",
  "core.control.list-workspaces",
  "core.control.read-workspace",
]);

/** W2W v1 2B surface: RootConversation owns goal placement, parent downward
 * W2W controls (assign_work, guide_child, review_delivery, cancel_child_work),
 * formation proposals, sandbox ceiling allocation, and clarification. */
const conversationControls = new Set([
  "core.control.allocate-workspace-sandbox",
  "core.control.assign-work",
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.list-workspaces",
  "core.control.read-workspace",
  "core.control.propose-workspace",
  "core.control.ask-question",
]);

export const makeTurnProfileResolver = (dependencies: {
  readonly toolCatalog: ToolCatalogPortService;
  readonly controlCatalog?: ControlToolCatalogPortService;
  readonly verificationForExecution?: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<import("@arbor/domain").Verification>,
    VerificationRepositoryError | TransactionOperationalFailure
  >;
}): TurnProfileResolverService => ({
  resolve: ({ execution, conversation, networkEnabled = false }) =>
    Effect.gen(function* () {
      const verifier =
        execution.binding._tag === "ExecutionBoundAgentBinding" &&
        dependencies.verificationForExecution !== undefined
          ? yield* dependencies.verificationForExecution(execution.executionId)
          : Option.none();
      const purpose = Option.isSome(verifier)
        ? "Verifier"
        : purposeOf(execution, conversation);
      const executableTools: ModelFacingToolDefinition[] = [];
      if (purpose === "WorkspaceWork") {
        for (const ref of yield* dependencies.toolCatalog.visibleRefs()) {
          executableTools.push(
            yield* dependencies.toolCatalog.resolveForModel(ref),
          );
        }
      } else if (purpose === "RootConversation") {
        for (const ref of yield* dependencies.toolCatalog.visibleRefs()) {
          const allowed =
            rootConversationReadOnlyTools.has(ref.name) ||
            (networkEnabled && rootConversationNetworkTools.has(ref.name));
          if (!allowed) continue;
          const resolved = yield* dependencies.toolCatalog.resolveForModel(ref);
          if (resolved.sideEffectSemantics === "ReadOnly") {
            executableTools.push(resolved);
          }
        }
      } else if (purpose === "WorkspaceInput") {
        for (const ref of yield* dependencies.toolCatalog.visibleRefs()) {
          if (!workspaceInputReadOnlyTools.has(ref.name)) continue;
          const resolved = yield* dependencies.toolCatalog.resolveForModel(ref);
          if (resolved.sideEffectSemantics === "ReadOnly") {
            executableTools.push(resolved);
          }
        }
      } else if (purpose === "Verifier") {
        for (const ref of yield* dependencies.toolCatalog.visibleRefs()) {
          if (!verifierExecutableTools.has(ref.name)) continue;
          const resolved = yield* dependencies.toolCatalog.resolveForModel(ref);
          if (
            resolved.sideEffectSemantics === "ReadOnly" ||
            resolved.name === "shell"
          ) {
            executableTools.push(resolved);
          }
        }
      }
      const allControls =
        dependencies.controlCatalog === undefined
          ? []
          : yield* dependencies.controlCatalog.visibleDefinitions();
      const controlTools =
        purpose === "RootConversation"
          ? allControls.filter((tool) =>
              conversationControls.has(tool.stableId),
            )
          : purpose === "WorkspaceDecision"
            ? allControls.filter((tool) => decisionControls.has(tool.stableId))
            : purpose === "WorkspaceWork"
              ? allControls.filter((tool) => workControls.has(tool.stableId))
              : purpose === "WorkspaceInput"
                ? allControls.filter((tool) => inputControls.has(tool.stableId))
                : purpose === "ExecutionBoundSpecialist"
                  ? allControls.filter((tool) =>
                      specialistControls.has(tool.stableId),
                    )
                  : purpose === "Verifier"
                    ? allControls.filter((tool) =>
                        verifierControls.has(tool.stableId),
                      )
                    : [];
      const outputContractRef = "tool-invocation-v1";
      const contextPolicyRef =
        purpose === "RootConversation"
          ? "root-conversation-context-v1"
          : purpose === "WorkspaceWork"
            ? "workspace-work-context-v1"
            : purpose === "WorkspaceInput"
              ? "workspace-input-context-v1"
              : purpose === "WorkspaceDecision"
                ? "workspace-decision-context-v1"
                : purpose === "Verifier"
                  ? "verifier-context-v1"
                  : purpose === "LegacyAmbiguous"
                    ? "legacy-ambiguous-fail-closed-v1"
                    : "legacy-specialist-fail-closed-v1";
      const identity = {
        purpose,
        profileVersion: "turn-profile-v1" as const,
        outputContractRef,
        executableTools: executableTools.map(({ name, version, hash }) => ({
          name,
          version,
          hash,
        })),
        controlTools: controlTools.map(({ stableId, name, version, hash }) => ({
          stableId,
          name,
          version,
          hash,
        })),
        contextPolicyRef,
      };
      return {
        ...identity,
        executableTools,
        controlTools,
        fingerprint: `tpf_${sha256Hex(JSON.stringify(identity))}`,
      };
    }),
});

export const TurnProfileResolverLive: Layer.Layer<
  TurnProfileResolver,
  never,
  ToolCatalogPort | VerificationRepository | TransactionPort
> = Layer.effect(
  TurnProfileResolver,
  Effect.gen(function* () {
    const toolCatalog = yield* ToolCatalogPort;
    const controlCatalog = yield* Effect.serviceOption(ControlToolCatalogPort);
    const verifications = yield* VerificationRepository;
    const tx = yield* TransactionPort;
    return makeTurnProfileResolver({
      toolCatalog,
      verificationForExecution: (executionId) =>
        tx.transact(verifications.findByExecutionId(executionId)),
      ...(Option.isSome(controlCatalog)
        ? { controlCatalog: controlCatalog.value }
        : {}),
    });
  }),
);
