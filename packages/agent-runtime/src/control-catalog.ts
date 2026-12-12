import type { ModelFacingControlToolDefinition } from "@arbor/ports";
import {
  ACCEPT_RESULT_SCHEMA,
  ALLOCATE_WORKSPACE_SANDBOX_SCHEMA,
  ASK_QUESTION_SCHEMA,
  ASSIGN_WORK_SCHEMA,
  CLAIM_COMPLETION_SCHEMA,
  CONCLUDE_VERIFICATION_SCHEMA,
  DECLARE_DEPENDENCY_SCHEMA,
  DELIVER_SCHEMA,
  LIST_WORKSPACES_SCHEMA,
  PRODUCE_DELIVERABLE_SCHEMA,
  PROPOSE_CHILD_WORKSPACE_SCHEMA,
  READ_WORKSPACE_SCHEMA,
  RECORD_VERIFICATION_EVIDENCE_SCHEMA,
  RESOLVE_WORK_BLOCKER_SCHEMA,
  SELECT_CURRENT_WORK_SCHEMA,
  SEND_MESSAGE_SCHEMA,
  SPAWN_AGENT_SCHEMA,
  SPAWN_SPECIALIST_SCHEMA,
  UPDATE_PLAN_SCHEMA,
  WAIT_SCHEMA,
} from "./control-catalog-schemas.js";
import {
  CANCEL_CHILD_WORK_SCHEMA,
  ESCALATE_SCHEMA,
  GUIDE_CHILD_SCHEMA,
  MERGE_CHILD_SCHEMA,
  REVIEW_DELIVERY_SCHEMA,
} from "./control-catalog-w2w-schemas.js";

const fnv = (input: string): string => {
  let value = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
};

export const controlToolDefinitions =
  (): ReadonlyArray<ModelFacingControlToolDefinition> => {
    const raw = [
      {
        stableId: "core.control.wait",
        name: "wait",
        description:
          "Register a durable wait condition and settle this execution.",
        schemaJson: WAIT_SCHEMA,
        version: "3",
        requiredCapability: "agent:wait",
        legacyNames: [
          { name: "wait", version: "2", hash: "6ab3a3c2" },
          { name: "arbor_wait", version: "1", hash: "3c84373e" },
        ],
      },
      {
        stableId: "core.control.resolve-work-blocker",
        name: "resolve_work_blocker",
        description:
          "Resolve exact open Work blockers only after later successful executable actions have repaired each denied action; Runtime verifies all action refs and manifest bindings.",
        schemaJson: RESOLVE_WORK_BLOCKER_SCHEMA,
        version: "1",
        requiredCapability: "agent:wait",
        legacyNames: [],
      },
      {
        stableId: "core.control.send-message",
        name: "send_message",
        description:
          "Send a durable coordination message through the owning workspace.",
        schemaJson: SEND_MESSAGE_SCHEMA,
        version: "2",
        requiredCapability: "agent:communicate",
        legacyNames: [
          { name: "arbor_send_message", version: "1", hash: "6fe7259a" },
        ],
      },
      {
        stableId: "core.control.assign-work",
        name: "assign_work",
        description:
          "Assign a new bounded Work outcome to a direct child Workspace (via targetWorkspaceRef) for cross-workspace delegation and independent delivery/acceptance. Single-workspace exploration, file edits, and shell commands execute directly in the current conversation turn without self-assigning a Work. Runtime binds identity, revisions, authority, and predecessor provenance.",
        schemaJson: ASSIGN_WORK_SCHEMA,
        version: "1",
        requiredCapability: "agent:assign-work",
        legacyNames: [],
      },
      {
        stableId: "core.control.list-workspaces",
        name: "list_workspaces",
        description:
          "List the current Workspace, active direct children, and in-flight formation summaries using scoped opaque refs.",
        schemaJson: LIST_WORKSPACES_SCHEMA,
        version: "1",
        requiredCapability: "agent:inspect-workspaces",
        legacyNames: [],
      },
      {
        stableId: "core.control.read-workspace",
        name: "read_workspace",
        description:
          "Read one current/direct-child Workspace responsibility and open-work summary by scoped opaque ref.",
        schemaJson: READ_WORKSPACE_SCHEMA,
        version: "1",
        requiredCapability: "agent:inspect-workspaces",
        legacyNames: [],
      },
      {
        stableId: "core.control.accept-result",
        name: "accept_result",
        description:
          "Accept one exact PASS result from an active direct-child Workspace using a scoped result ref. Runtime binds Work, revision and Verification identities.",
        schemaJson: ACCEPT_RESULT_SCHEMA,
        version: "1",
        requiredCapability: "agent:accept-result",
        legacyNames: [],
      },
      {
        stableId: "core.control.allocate-workspace-sandbox",
        name: "allocate_workspace_sandbox",
        description:
          "Explicitly allocate execution-environment capabilities to an active direct Child within this Workspace's current authorization. Does not share resources, authorize beyond the Parent ceiling, or undo a human revocation. Runtime binds provider, Workspace identities and revisions.",
        schemaJson: ALLOCATE_WORKSPACE_SANDBOX_SCHEMA,
        version: "1",
        requiredCapability: "agent:allocate-workspace-sandbox",
        legacyNames: [],
      },
      {
        stableId: "core.control.select-current-work",
        name: "select_current_work",
        description:
          "Select one candidate Work for the exact WorkSelection DecisionRequest bound to this execution.",
        schemaJson: SELECT_CURRENT_WORK_SCHEMA,
        version: "1",
        requiredCapability: "agent:select-work",
        legacyNames: [],
      },
      {
        stableId: "core.control.update-plan",
        name: "update_plan",
        description:
          "Create or revise the current Work plan. This records progress only; it does not execute steps or complete the Work.",
        schemaJson: UPDATE_PLAN_SCHEMA,
        version: "1",
        requiredCapability: "agent:plan",
        legacyNames: [],
      },
      {
        stableId: "core.control.claim-completion",
        name: "claim_completion",
        description:
          "Claim that the current Work is complete. The claim triggers independent verification; the Work itself is not completed by this action.",
        schemaJson: CLAIM_COMPLETION_SCHEMA,
        version: "2",
        requiredCapability: "agent:claim-completion",
        legacyNames: [
          {
            name: "arbor_claim_completion",
            version: "1",
            hash: "5d210f30",
          },
        ],
      },
      {
        stableId: "core.control.propose-workspace",
        name: "propose_workspace",
        description:
          "Create or propose one durable child workspace for an independent long-lived responsibility. First layer (L0 Root): proposes an L1 domain workspace awaiting human decision (Rule of 3–5 domains, hard cap 6 per layer; align an L1+L2 blueprint first for >= 2 domains; pass supersedesProposalIds to revise, split, or merge existing Pending proposals after human feedback). Below first layer (L1+): autonomously creates a bounded L2+ child workspace within Parent scope and depth ceiling (no human gate required). Keep arguments concise, omit optional draft arrays when empty, and emit exactly one valid JSON object with no trailing content.",
        schemaJson: PROPOSE_CHILD_WORKSPACE_SCHEMA,
        version: "2",
        requiredCapability: "agent:formation",
        legacyNames: [
          {
            name: "arbor_propose_child_workspace",
            version: "1",
            hash: "cae6dfcc",
          },
        ],
      },
      {
        stableId: "core.control.spawn-specialist",
        name: "spawn_specialist",
        description:
          "Spawn a temporary specialist execution for one bounded subtask. It ends with its execution and never creates a durable workspace or responsibility.",
        schemaJson: SPAWN_SPECIALIST_SCHEMA,
        version: "2",
        requiredCapability: "agent:delegate",
        legacyNames: [
          {
            name: "arbor_spawn_specialist",
            version: "1",
            hash: "9d7747cc",
          },
        ],
      },
      {
        stableId: "core.control.declare-dependency",
        name: "declare_dependency",
        description:
          "Declare that the current Work consumes an expected deliverable. Only the deterministic runtime matcher can later satisfy the dependency — declaring it never asserts satisfaction.",
        schemaJson: DECLARE_DEPENDENCY_SCHEMA,
        version: "2",
        requiredCapability: "agent:dependency",
        legacyNames: [
          {
            name: "arbor_declare_dependency",
            version: "1",
            hash: "f796095a",
          },
        ],
      },
      {
        stableId: "core.control.produce-deliverable",
        name: "produce_deliverable",
        description:
          "Record a formal deliverable from the exact current Work revision and versioned Artifact refs. This does not verify quality.",
        schemaJson: PRODUCE_DELIVERABLE_SCHEMA,
        version: "1",
        requiredCapability: "agent:produce-deliverable",
        legacyNames: [],
      },
      {
        stableId: "core.control.deliver",
        name: "deliver",
        description:
          "Deliver an existing formal deliverable from the current child Workspace to its direct parent. Delivery does not itself satisfy quality or acceptance.",
        schemaJson: DELIVER_SCHEMA,
        version: "1",
        requiredCapability: "agent:deliver",
        legacyNames: [],
      },
      {
        stableId: "core.control.record-verification-evidence",
        name: "record_verification_evidence",
        description:
          "Bind a visible executable ToolResult as evidence for one verification criterion. Canonical source identity is resolved by Runtime.",
        schemaJson: RECORD_VERIFICATION_EVIDENCE_SCHEMA,
        version: "2",
        requiredCapability: "agent:verify",
        legacyNames: [
          {
            name: "arbor_record_verification_evidence",
            version: "1",
            hash: "d40aabca",
          },
        ],
      },
      {
        stableId: "core.control.conclude-verification",
        name: "conclude_verification",
        description:
          "Conclude the exact Verification bound to this verifier execution. Runtime stores summary content and submits its BlobRef.",
        schemaJson: CONCLUDE_VERIFICATION_SCHEMA,
        version: "2",
        requiredCapability: "agent:verify",
        legacyNames: [
          {
            name: "arbor_conclude_verification",
            version: "1",
            hash: "45e7af3c",
          },
        ],
      },
      {
        stableId: "core.control.ask-question",
        name: "ask_question",
        description:
          "Ask the user 1–4 structured single-select or multi-select clarification questions (e.g., for /grill-me requirement alignment) and suspend until answered.",
        schemaJson: ASK_QUESTION_SCHEMA,
        version: "1",
        requiredCapability: "agent:communicate",
        legacyNames: [],
      },
      {
        stableId: "core.control.spawn-agent",
        name: "spawn_agent",
        description:
          "Spawn a temporary strictly read-only subagent to inspect files, search code, or answer a bounded research question in an isolated session, returning its findings directly. Subagents have read-only filesystem tools only and cannot modify files, run shell commands, or spawn nested subagents.",
        schemaJson: SPAWN_AGENT_SCHEMA,
        version: "1",
        requiredCapability: "agent:delegate",
        legacyNames: [],
      },
      {
        stableId: "core.control.guide-child",
        name: "guide_child",
        description:
          "Answer a child Workspace escalation or steer an Open child Work (ReplyOrGuidance preserves WorkRevision; ContractAmendment advances WorkRevision + 1) and wake the child with synced parent baseline.",
        schemaJson: GUIDE_CHILD_SCHEMA,
        version: "1",
        requiredCapability: "agent:steer-child",
        legacyNames: [],
      },
      {
        stableId: "core.control.review-delivery",
        name: "review_delivery",
        description:
          "Review a child PASS delivery (rref_ from readyResults): Accept merges the changeset into Parent and completes the Work atomically, or Rework sends concrete feedback and wakes the child to fix.",
        schemaJson: REVIEW_DELIVERY_SCHEMA,
        version: "1",
        requiredCapability: "agent:accept-result",
        legacyNames: [],
      },
      {
        stableId: "core.control.cancel-child-work",
        name: "cancel_child_work",
        description:
          "Cancel an Open or Blocked Work in a direct child Workspace (optionally retiring the isolated child directory).",
        schemaJson: CANCEL_CHILD_WORK_SCHEMA,
        version: "1",
        requiredCapability: "agent:cancel-child-work",
        legacyNames: [],
      },
      {
        stableId: "core.control.merge-child",
        name: "merge_child",
        description:
          "Merge an active direct child Workspace's isolated changes into Parent (scope guard, conflict staging, baseline sync).",
        schemaJson: MERGE_CHILD_SCHEMA,
        version: "1",
        requiredCapability: "agent:accept-result",
        legacyNames: [],
      },
      {
        stableId: "core.control.escalate",
        name: "escalate",
        description:
          "Escalate an unresolvable clarification, decision, authority gap, contract conflict, or exhausted local trial to your direct Parent Workspace and wait for guidance.",
        schemaJson: ESCALATE_SCHEMA,
        version: "1",
        requiredCapability: "agent:communicate",
        legacyNames: [],
      },
    ] as const;
    return raw.map((tool) => ({
      ...tool,
      hash: fnv(JSON.stringify(tool)),
    }));
  };
