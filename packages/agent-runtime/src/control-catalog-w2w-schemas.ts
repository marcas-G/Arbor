import { W2W_ESCALATION_CATEGORIES } from "@arbor/domain";

export const GUIDE_CHILD_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    targetWorkspaceRef: {
      type: "string",
      minLength: 1,
      description:
        "Opaque wref_ scoped ref of the direct child Workspace to guide or unblock.",
    },
    mode: {
      type: "string",
      enum: ["ReplyOrGuidance", "ContractAmendment"],
      description:
        "Use ReplyOrGuidance to send a direct directive into the child Workspace's unified conversation (when no Open Work exists) or answer an escalation / give hints on an Open Work without incrementing WorkRevision; use ContractAmendment when modifying an Open Work's objective, constraints, or verificationMission.",
    },
    guidance: {
      type: "string",
      minLength: 1,
      maxLength: 8192,
      description:
        "Direct directive, answer, unblocking decision, or guidance for the child Workspace (routed into the child's unified conversation when no Open Work exists).",
    },
    workId: {
      type: "string",
      minLength: 1,
      description:
        "Optional child WorkId when targeting a specific Open Work (defaults to the child's current or sole Open Work).",
    },
    objective: {
      type: "string",
      minLength: 1,
      description: "Required when mode is ContractAmendment.",
    },
    why: {
      type: "string",
      minLength: 1,
      description: "Required when mode is ContractAmendment.",
    },
    constraints: {
      type: "array",
      items: { type: "string" },
      description: "Required when mode is ContractAmendment.",
    },
    completionExpectation: {
      type: "string",
      minLength: 1,
      description: "Required when mode is ContractAmendment.",
    },
    verificationMission: {
      type: "object",
      additionalProperties: false,
      description: "Required when mode is ContractAmendment.",
      properties: {
        goal: { type: "string", minLength: 1 },
        criteria: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              criterionId: { type: "string", minLength: 1 },
              requirement: { type: "string", minLength: 1 },
              required: { type: "boolean" },
            },
            required: ["criterionId", "requirement", "required"],
          },
        },
        riskRequirements: { type: "array", items: { type: "string" } },
      },
      required: ["goal", "criteria", "riskRequirements"],
    },
  },
  required: ["targetWorkspaceRef", "mode", "guidance"],
});

export const REVIEW_DELIVERY_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    resultRef: {
      type: "string",
      minLength: 1,
      description:
        "Scoped rref_ resultRef from readyResults representing the child PASS delivery to accept or send back for rework.",
    },
    decision: {
      type: "string",
      enum: ["Accept", "Rework"],
      description:
        "Accept merges the child changeset into Parent and completes the Work atomically; Rework rejects integration with concrete feedback and wakes the child to fix.",
    },
    feedback: {
      type: "string",
      minLength: 1,
      maxLength: 8192,
      description:
        "Required when decision is Rework: explain the concrete gaps or defects the child must fix.",
    },
    allowOutOfScopeIntegration: {
      type: "boolean",
      description:
        "Optional when decision is Accept and the child delivery includes out-of-scope changes.",
    },
  },
  required: ["resultRef", "decision"],
});

export const CANCEL_CHILD_WORK_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    targetWorkspaceRef: {
      type: "string",
      minLength: 1,
      description:
        "Opaque wref_ scoped ref of the direct child Workspace whose Open Work should be cancelled.",
    },
    workId: {
      type: "string",
      minLength: 1,
      description:
        "Optional child WorkId (defaults to the child's current or sole Open Work).",
    },
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 4096,
      description: "Concise reason for cancelling the child Work.",
    },
    retireWorkspace: {
      type: "boolean",
      description:
        "Optional: if true, also retire and clean up the isolated child workspace directory when idle.",
    },
  },
  required: ["targetWorkspaceRef", "reason"],
});

export const MERGE_CHILD_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    childWorkspaceId: {
      type: "string",
      pattern: "^ws_",
      description:
        "WorkspaceId (ws_...) of the active direct child Workspace whose verified changes should be merged into this Parent Workspace.",
    },
    allowOutOfScope: {
      type: "boolean",
      description:
        "Optional: set true only after explicit review when merging child changes outside its assigned ResponsibilityScope.",
    },
  },
  required: ["childWorkspaceId"],
});

export const ESCALATE_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    category: {
      type: "string",
      enum: [...W2W_ESCALATION_CATEGORIES],
      description:
        "Structured escalation category: NeedClarification, NeedDecision, NeedAuthority, ContractConflict, or TrialExhausted.",
    },
    summary: {
      type: "string",
      minLength: 1,
      maxLength: 2000,
      description:
        "Concise summary of the blocking question, conflict, or missing authority for your direct Parent.",
    },
    triedSummary: {
      type: "string",
      minLength: 1,
      maxLength: 2000,
      description:
        "Summary of the local verification, investigation, or distinct attempts already tried before escalating.",
    },
    evidenceRefs: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "Optional callRef / file / observation references.",
    },
  },
  required: ["category", "summary", "triedSummary"],
});
