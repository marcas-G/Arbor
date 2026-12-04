import type {
  ExecutionId,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "./ids.js";
import type { WorkRevision } from "./ordinals.js";
import type { ChangesetDeliverable } from "./resources.js";

/** W2W (Workspace-to-Workspace) v1 strict-tree protocol constants & contracts.
 * Pure domain values/predicates with zero infrastructure dependencies. */
export const W2W_PROTOCOL_VERSION = "w2w/1" as const;

export const W2W_ENVELOPE_KINDS = [
  "Assign",
  "Guide",
  "Review",
  "Cancel",
  "Deliver",
  "Escalate",
  "Alert",
] as const;

export type W2WEnvelopeKind = (typeof W2W_ENVELOPE_KINDS)[number];

export type W2WDirection =
  | "Downward"
  | "Upward"
  | "SystemToParent"
  | "HumanToRoot";

export const W2W_ESCALATION_CATEGORIES = [
  "NeedClarification",
  "NeedDecision",
  "NeedAuthority",
  "ContractConflict",
  "TrialExhausted",
] as const;

export type W2WEscalationCategory = (typeof W2W_ESCALATION_CATEGORIES)[number];

export const W2W_ALERT_CATEGORIES = [
  "SandboxPolicyBlocked",
  "SandboxAuthExpired",
  "ProviderUnavailable",
  "VerificationUnknown",
  "OutcomeUnknown",
] as const;

export type W2WAlertCategory = (typeof W2W_ALERT_CATEGORIES)[number];

export type W2WGuideMode = "ReplyOrGuidance" | "ContractAmendment";

export type W2WReviewDecision = "Accept" | "Rework";

export type W2WPayload =
  | {
      readonly kind: "Assign";
      readonly workId: WorkId;
      readonly objective: string;
      readonly why: string;
    }
  | {
      readonly kind: "Guide";
      readonly workId: WorkId;
      readonly mode: W2WGuideMode;
      readonly guidance: string;
      readonly targetWorkRevision: WorkRevision;
    }
  | {
      readonly kind: "Review";
      readonly workId: WorkId;
      readonly targetWorkRevision: WorkRevision;
      readonly verificationId: VerificationId;
      readonly decision: W2WReviewDecision;
      readonly feedback?: string;
    }
  | {
      readonly kind: "Cancel";
      readonly workId: WorkId;
      readonly reason: string;
      readonly retireWorkspace: boolean;
    }
  | {
      readonly kind: "Deliver";
      readonly workId: WorkId;
      readonly targetWorkRevision: WorkRevision;
      readonly verificationId: VerificationId;
      readonly summary: string;
      readonly outOfScopePaths?: ReadonlyArray<string>;
      readonly changeset?: ChangesetDeliverable;
    }
  | {
      readonly kind: "Escalate";
      readonly workId: WorkId;
      readonly targetWorkRevision: WorkRevision;
      readonly category: W2WEscalationCategory;
      readonly summary: string;
      readonly triedSummary: string;
      readonly evidenceRefs?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "Alert";
      readonly category: W2WAlertCategory;
      readonly summary: string;
      readonly executionId?: ExecutionId;
      readonly workId?: WorkId;
      readonly verificationId?: VerificationId;
    };

export interface WorkspaceEnvelopeV1 {
  readonly envelopeId: string;
  readonly protocolVersion: typeof W2W_PROTOCOL_VERSION;
  readonly fromWorkspaceId: WorkspaceId;
  readonly toWorkspaceId: WorkspaceId;
  readonly direction: W2WDirection;
  readonly kind: W2WEnvelopeKind;
  readonly correlationId: string;
  readonly causationId: string;
  readonly workId?: WorkId;
  readonly workRevision?: WorkRevision;
  readonly payload: W2WPayload;
  readonly occurredAt: string;
}

export type W2WProtocolErrorCode =
  | "NotDirectParentChildEdge"
  | "SiblingCommunicationForbidden"
  | "SelfTargetForbidden"
  | "MissingParentWork"
  | "TargetWorkNotFound"
  | "TargetWorkTerminal"
  | "ResultNotDeliverReady"
  | "OutOfScopeIntegrationConfirmationRequired"
  | "InvalidSandboxExpiration"
  | "AuthorityBindingFailed";

export interface W2WProtocolError {
  readonly code: W2WProtocolErrorCode;
  readonly reason: string;
  readonly allowedNextActions: ReadonlyArray<string>;
  readonly doNotMutate?: ReadonlyArray<string>;
}

/** Format a structured W2W rejection into clear guidance so LLM callers do
 * not hallucinate destructive side-channel mutations (such as rewriting child
 * sandbox permissions with expired grants). */
export const formatW2WProtocolError = (error: W2WProtocolError): string => {
  const parts = [`[W2W:${error.code}] ${error.reason}`];
  if (error.allowedNextActions.length > 0) {
    parts.push(`Allowed next actions: ${error.allowedNextActions.join(", ")}`);
  }
  if (error.doNotMutate !== undefined && error.doNotMutate.length > 0) {
    parts.push(`Do NOT mutate: ${error.doNotMutate.join(", ")}`);
  }
  return parts.join(" | ");
};

export interface TreeEdgeValidationInput {
  readonly senderWorkspaceId: WorkspaceId;
  readonly recipientWorkspaceId: WorkspaceId;
  readonly senderParentWorkspaceId: WorkspaceId | null;
  readonly recipientParentWorkspaceId: WorkspaceId | null;
}

export type TreeEdgeValidationResult =
  | { readonly ok: true; readonly direction: "Downward" | "Upward" }
  | { readonly ok: false; readonly error: W2WProtocolError };

/** Enforce W2W v1 strict tree topology: only direct Parent -> Child (Downward)
 * and direct Child -> Parent (Upward) edges are permitted. Sibling edges and
 * self-targeted W2W envelopes are deterministically rejected. */
export const validateW2WTreeEdge = (
  input: TreeEdgeValidationInput,
): TreeEdgeValidationResult => {
  if (input.senderWorkspaceId === input.recipientWorkspaceId) {
    return {
      ok: false,
      error: {
        code: "SelfTargetForbidden",
        reason:
          "W2W protocol edges must cross a direct parent-child boundary, not target the same Workspace.",
        allowedNextActions: [
          "update_plan",
          "assign_work (to direct child or current Workspace via placement)",
        ],
      },
    };
  }
  if (input.recipientParentWorkspaceId === input.senderWorkspaceId) {
    return { ok: true, direction: "Downward" };
  }
  if (input.senderParentWorkspaceId === input.recipientWorkspaceId) {
    return { ok: true, direction: "Upward" };
  }
  const sameParent =
    input.senderParentWorkspaceId !== null &&
    input.senderParentWorkspaceId === input.recipientParentWorkspaceId;
  return {
    ok: false,
    error: {
      code: sameParent
        ? "SiblingCommunicationForbidden"
        : "NotDirectParentChildEdge",
      reason: sameParent
        ? "Direct sibling-to-sibling W2W communication is disabled under strict tree topology; escalate to your direct Parent Workspace instead."
        : "W2W communication requires a direct parent-child edge between sender and recipient.",
      allowedNextActions: ["escalate", "list_workspaces", "read_workspace"],
    },
  };
};

/** Resolve an inbox entry's typed W2W envelope kind without relying solely on
 * ad-hoc string prefixes on new writes, while keeping legacy prefixes
 * readable for older SQLite projections. */
export const resolveInboxEnvelopeKind = (entry: {
  readonly kind: string;
  readonly entryKey: string;
  readonly envelopeKind?: W2WEnvelopeKind | undefined;
}): W2WEnvelopeKind | null => {
  if (entry.envelopeKind !== undefined) {
    return entry.envelopeKind;
  }
  if (entry.entryKey.startsWith("child-result:")) return "Deliver";
  if (entry.entryKey.startsWith("w2w-alert:")) return "Alert";
  if (entry.entryKey.startsWith("w2w-guide:")) return "Guide";
  if (entry.kind === "WorkBlocked") return "Escalate";
  return null;
};
