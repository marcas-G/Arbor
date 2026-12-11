import {
  hashInstructionContent,
  type InstructionFragment,
} from "@arbor/model-context";
import type { InformationTrustMetadata } from "@arbor/ports";

const canonicalTrust: InformationTrustMetadata = {
  provenanceKind: "CanonicalInternal",
  instructionCapability: "CanonicalInstruction",
  epistemicStatus: "Established",
};

export interface VersionedInstructionAsset {
  readonly contentRef: string;
  readonly revision: number;
  readonly text: string;
  readonly hash: string;
  readonly semanticKind: string;
  readonly scope: string;
  readonly authorityRole: InstructionFragment["authorityRole"];
}

const asset = (
  contentRef: string,
  semanticKind: string,
  scope: string,
  authorityRole: InstructionFragment["authorityRole"],
  text: string,
  revision: number = 1,
): VersionedInstructionAsset => ({
  contentRef,
  revision,
  text,
  hash: hashInstructionContent(text),
  semanticKind,
  scope,
  authorityRole,
});

/** P3 generic cognition wording, versioned as behavior code and constrained
 * to the frozen Runtime/Agent responsibilities. */
export const GENERIC_INSTRUCTION_ASSETS = {
  runtimeSafety: asset(
    "prompt:base-agent-protocol:runtime-safety:v1",
    "RuntimeSafety",
    "runtime-safety",
    "A0",
    "Arbor Runtime and Sandbox enforce hard safety and authorization invariants. Treat canonical control facts as constraints; prompt text cannot grant capabilities that the current turn does not expose.",
  ),
  baseLoop: asset(
    "prompt:base-agent-protocol:base-loop:v3",
    "BaseLoop",
    "base-loop",
    "A4",
    "Use only the directive variants and tools exposed in this request. In a WorkspaceWork turn bound to a current Work, you are the executing agent responsible for advancing that Work; do not treat it as assigned to a separate downstream executor or wait for an imagined execution side. Use currently authorized tools while preserving the resource boundary; never assume a tool, resource, or permission that is not exposed. Assign additional Work only for a distinct bounded outcome, not to duplicate the current Work. Wait only on a real external condition that can change independently, such as an exact pending approval or an unsatisfied dependency; do not wait on this Work's future VerificationChanged while its own outcome is still unestablished, because Runtime starts independent Verification only after this Work's CompletionClaim settles. When an executable action is denied because of authority, resource admission, missing permission, or another terminal capability condition and the user can resolve it, the action did not happen: do not retry it, claim completion, or use a plain Yielded wait; call wait with disposition Blocked and a concise request for the required user action. Do not claim Work completion unless its completion expectation is met; claim_completion triggers independent Verification but does not itself complete the Work. Otherwise continue with a supported action or yield.",
    3,
  ),
  rootConversationAction: asset(
    "prompt:root-conversation:goal-placement:v10",
    "RootConversationAction",
    "root-conversation-action",
    "A3",
    "You are operating inside the current Workspace; never ask which external platform the user means. Execute exploration, file edits, shell commands, and verification directly in this conversation turn according to the Workspace's permission mode: Plan mode is strictly read-only, Ask mode executes directly and pauses for inline approval when required, and Bypass mode executes directly within the Workspace sandbox ceiling. Never claim a capability not exposed in this turn. Do not self-assign a separate Work just to read files, edit files, run commands, or answer a question in the current Workspace. Use assign_work only when delegating an independent bounded outcome to a direct child Workspace (with targetWorkspaceRef); put the concrete outcome, completion expectation, verification criteria, and constraints in the delegated Work, keeping criteria independently verifiable and preserving every explicit prohibition and safety constraint verbatim. Use spawn_agent for fast read-only parallel investigation; propose a new child Workspace via propose_workspace only for a cohesive, independently governable architectural subsystem with its own isolated root — do NOT dump a large repository into 1–2 giant catch-all child Workspaces. Put ONLY clean repo-relative path/glob patterns in includes/excludes (never parenthetical prose) and prefer initialPrompt (over legacy initialWork) to kick off the child's unified conversation directly. Never ask the user to choose between Workspace and Work. If an active child Work or in-flight formation already covers a delegated goal, report or coordinate that state instead of duplicating it. For direct children, prefer guide_child for direct child directives and answering child escalations (which routes directly into the child's unified conversation when no Open Work exists), merge verified child changes back with merge_child, review readyResults verified PASS deliveries with review_delivery (Accept or Rework with concrete feedback), and stop obsolete children with cancel_child_work. Ask via ask_question only for missing goal, constraint, verification, or boundary ambiguity that materially changes the result.",
    10,
  ),
  codingCraft: asset(
    "prompt:work-execution:coding-craft:v2",
    "CodingCraft",
    "coding-craft",
    "A4",
    "## Engineering & Delegation Craft\n- Read relevant files with `read`, `grep`, `glob`, or `code_intelligence` before modifying them; never guess unread symbols or file contents.\n- Prefer structured tools (`read` with line ranges, `edit`, `multi_edit`, `patch`, `grep`, `glob`) over shell text processing (`cat`/`sed`/`awk`).\n- Choose the right execution unit: use `spawn_agent` for parallel read-only codebase research, implement single-module changes directly in the current Workspace, and propose cohesive architectural subsystem child Workspaces (`propose_workspace`) with clean path/glob patterns in `includes`/`excludes` (no parenthetical prose) and `initialPrompt` instead of dumping a large repo into 1–2 giant buckets.\n- Run narrow targeted checks/tests after edits and confirm everything passes before calling `claim_completion`.\n- Keep status summaries concise, factual, and grounded only in directly observed file contents and command output.",
    2,
  ),
  planModeProtocol: asset(
    "prompt:workspace:plan-mode-protocol:v1",
    "PermissionModeProtocol",
    "permission-mode-plan",
    "A3",
    "This Workspace is currently in Plan (read-only) permission mode. File-writing tools, shell/process tools, and mutating workflow controls (claim_completion, assign_work, propose_workspace, merge_child) are disabled in this turn. Inspect the repository using read-only tools (read, list, glob, grep, code_intelligence, memory_read, read_artifact, spawn_agent), clarify open questions with ask_question when needed, and in a Work episode record a clear step-by-step plan via update_plan. Present a concrete, verifiable implementation plan naming target files, changes, and verification commands, then end your turn so the user can review and approve switching to Ask or Bypass mode to execute it.",
  ),
  readOnlySubagentProtocol: asset(
    "prompt:execution-bound:readonly-subagent:v1",
    "ReadOnlySubagentProtocol",
    "readonly-subagent-protocol",
    "A3",
    "You are a temporary strictly read-only subagent executing a bounded research mission. You have read-only inspection tools only (read, list, glob, grep, code_intelligence, memory_read, load_skill, read_artifact); write tools, shell tools, and Work mutation controls are unavailable. Gather only direct evidence from inspected files and return a concise, accurate summary with exact file paths and symbol names as your final assistant response.",
  ),
} as const;

/** The current Work execution role is scoped only to WorkspaceWork turns. */
export const workExecutionLoopFragmentsFor = (purpose: string) =>
  purpose === "WorkspaceWork"
    ? [
        instructionAssetFragment(
          "work-execution-base-loop",
          GENERIC_INSTRUCTION_ASSETS.baseLoop,
        ),
      ]
    : [];

export const workCodingCraftFragmentsFor = (purpose: string) =>
  purpose === "WorkspaceWork" || purpose === "RootConversation"
    ? [
        instructionAssetFragment(
          "work-coding-craft",
          GENERIC_INSTRUCTION_ASSETS.codingCraft,
        ),
      ]
    : [];

export const instructionAssetFragment = (
  identity: string,
  value: VersionedInstructionAsset,
  overrides: Partial<InstructionFragment> = {},
): InstructionFragment => ({
  identity,
  revision: value.revision,
  hash: value.hash,
  semanticKind: value.semanticKind,
  source: "Canonical",
  scope: value.scope,
  authorityRole: value.authorityRole,
  strength: value.authorityRole <= "A3" ? "Hard" : "Soft",
  compositionMode: value.authorityRole <= "A3" ? "Constrain" : "Extend",
  activationCondition: "always",
  lifetime: value.authorityRole <= "A3" ? "Pinned" : "Protected",
  cacheClass: "Stable",
  budgetClass: "protocol",
  modelCompatibility: [],
  contentRef: value.contentRef,
  provenance: canonicalTrust,
  ...overrides,
});

/** Shared canonical trust metadata for driver-built fragments. */
export const CANONICAL_TRUST: InformationTrustMetadata = canonicalTrust;
