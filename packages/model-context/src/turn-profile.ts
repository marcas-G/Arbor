import type {
  Execution,
  ExecutionId,
  WorkspacePermissionMode,
} from "@arbor/domain";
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
    readonly permissionMode?: WorkspacePermissionMode;
    readonly isRootWorkspace?: boolean;
    readonly hasActiveChildren?: boolean;
    readonly workspaceDepth?: number;
    readonly maxWorkspaceDepth?: number;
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

/** Temporary read-only subagent (`spawn_agent` / `ReadOnlySubagent`)
 * strictly admits read-only inspection tools and exposes no control tools. */
const specialistControls = new Set<string>();

const readOnlySubagentTools = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "load_skill",
  "read_artifact",
  "code_intelligence",
  "memory_read",
]);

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
  "code_intelligence",
  "browser",
  "fetch",
  "websearch",
  "shell",
]);

/** Network executable tools filtered out of RootConversation when Workspace
 * network is Disabled. */
const rootConversationNetworkTools = new Set(["fetch", "websearch", "browser"]);

const isNetworkExecutableTool = (tool: ModelFacingToolDefinition): boolean =>
  rootConversationNetworkTools.has(tool.name) ||
  tool.capabilityMetadata.some(
    (capability) => capability === "net:read" || capability === "net:write",
  );

/** BE-P1-10: WorkspaceInput (InboxEpisode) exposes read-only read@2 and list@2. */
const workspaceInputReadOnlyTools = new Set(["read", "list"]);

const decisionControls = new Set(["core.control.select-current-work"]);

const workControls = new Set([
  "core.control.dispatch-executor",
  "core.control.mem",
  "core.control.workspace-memory-read",
  "core.control.wait-external",
  "core.control.allocate-workspace-sandbox",
  "core.control.assign-work",
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.merge-child",
  "core.control.escalate",
  "core.control.list-workspaces",
  "core.control.read-workspace",
  "core.control.wait",
  "core.control.update-plan",
  "core.control.claim-completion",
  "core.control.propose-workspace",
  "core.control.spawn-agent",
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
  "core.control.merge-child",
  "core.control.escalate",
  "core.control.list-workspaces",
  "core.control.read-workspace",
]);

/** W2W v1 2B surface: RootConversation owns goal placement, parent downward
 * W2W controls (assign_work, guide_child, review_delivery, cancel_child_work),
 * formation proposals, sandbox ceiling allocation, and clarification. */
const conversationControls = new Set([
  "core.control.dispatch-executor",
  "core.control.mem",
  "core.control.workspace-memory-read",
  "core.control.wait-external",
  "core.control.allocate-workspace-sandbox",
  "core.control.assign-work",
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.merge-child",
  "core.control.escalate",
  "core.control.list-workspaces",
  "core.control.read-workspace",
  "core.control.propose-workspace",
  "core.control.spawn-agent",
  "core.control.ask-question",
]);

const childManagementControls = new Set<string>([
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.merge-child",
  "core.control.allocate-workspace-sandbox",
]);

const mutatingControlsBlockedInPlan = new Set<string>([
  "core.control.assign-work",
  "core.control.allocate-workspace-sandbox",
  "core.control.accept-result",
  "core.control.guide-child",
  "core.control.review-delivery",
  "core.control.cancel-child-work",
  "core.control.merge-child",
  "core.control.claim-completion",
  "core.control.declare-dependency",
  "core.control.produce-deliverable",
  "core.control.deliver",
  "core.control.propose-workspace",
  "core.control.resolve-work-blocker",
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
  resolve: ({
    execution,
    conversation,
    networkEnabled = false,
    permissionMode,
    isRootWorkspace = false,
    hasActiveChildren = true,
    workspaceDepth,
    maxWorkspaceDepth,
  }) =>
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
      if (purpose === "WorkspaceWork" || purpose === "RootConversation") {
        // Arbor v3.0 Dual-LLM Semantic-CPU (V3-D1 / V3-D2): Frontend Planner
        // exposes ONLY its clean control surface (`dispatch_executor`, `mem`,
        // `workspace_memory_read`, `wait_external`, W2W controls, etc.) and
        // NEVER receives raw FS, shell, or MCP executable tools directly.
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
          if (!networkEnabled && isNetworkExecutableTool(resolved)) continue;
          if (
            resolved.sideEffectSemantics === "ReadOnly" ||
            resolved.name === "shell"
          ) {
            executableTools.push(resolved);
          }
        }
      } else if (purpose === "ExecutionBoundSpecialist") {
        for (const ref of yield* dependencies.toolCatalog.visibleRefs()) {
          if (!readOnlySubagentTools.has(ref.name)) continue;
          const resolved = yield* dependencies.toolCatalog.resolveForModel(ref);
          if (resolved.sideEffectSemantics === "ReadOnly") {
            executableTools.push(resolved);
          }
        }
      }
      const effectiveExecutableTools =
        permissionMode === "Plan" && purpose !== "Verifier"
          ? executableTools.filter(
              (tool) =>
                tool.sideEffectSemantics === "ReadOnly" &&
                tool.capabilityMetadata.every(
                  (capability) =>
                    capability === "fs:read" || capability === "net:read",
                ),
            )
          : executableTools;
      const allControls =
        dependencies.controlCatalog === undefined
          ? []
          : yield* dependencies.controlCatalog.visibleDefinitions();
      const maxDepthReached =
        workspaceDepth !== undefined &&
        maxWorkspaceDepth !== undefined &&
        workspaceDepth >= maxWorkspaceDepth;
      const controlTools = (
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
                    : []
      ).filter(
        (tool) =>
          (permissionMode !== "Plan" ||
            purpose === "Verifier" ||
            !mutatingControlsBlockedInPlan.has(tool.stableId)) &&
          !(
            isRootWorkspace &&
            (purpose === "WorkspaceWork" || purpose === "RootConversation") &&
            tool.stableId === "core.control.escalate"
          ) &&
          !(
            hasActiveChildren === false &&
            childManagementControls.has(tool.stableId)
          ) &&
          !(
            maxDepthReached &&
            tool.stableId === "core.control.propose-workspace"
          ),
      );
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
                    : "readonly-subagent-context-v1";
      const identity = {
        purpose,
        profileVersion: "turn-profile-v1" as const,
        outputContractRef,
        ...(permissionMode === "Plan" ? { permissionMode } : {}),
        executableTools: effectiveExecutableTools.map(
          ({ name, version, hash }) => ({
            name,
            version,
            hash,
          }),
        ),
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
        executableTools: effectiveExecutableTools,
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
