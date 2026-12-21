import type {
  CommandId,
  InboxEntry,
  ProjectId,
  VerificationId,
  WorkId,
} from "@arbor/domain";

export type InboxEntryKind = InboxEntry["kind"];

/** Read-only, route-specific review details for a Domain egress approval (`dap:`). */
export interface DomainApprovalInboxTarget {
  readonly kind: "DomainApproval";
  readonly approvalId: string;
  readonly revision: number;
  readonly executionId: string | null;
  readonly targetDomain: string;
  readonly port: number;
  readonly initiator: "sandbox-proxy" | "fetch";
  readonly expiresAt: string;
  readonly riskTags?: ReadonlyArray<string> | undefined;
}

/** Read-only, route-specific review details for an Executable approval.
 * This display projection is not authority and must never be posted back as a
 * decision binding. Control approvals retain their separate `cap:` route. */
export interface ExecutableApprovalInboxTarget {
  readonly kind: "ExecutableApproval";
  readonly approvalId: string;
  readonly revision: number;
  readonly executionId: string;
  readonly toolName: string;
  readonly toolVersion: string;
  /** Bounded preview produced from validated arguments and the exact tool
   * version schema. Free-form values and paths are redacted. */
  readonly validatedArgumentsPreview: string;
  readonly targetResourceSpaceIds: ReadonlyArray<string>;
  readonly capabilities: ReadonlyArray<string>;
  readonly sideEffectSemantics:
    | "ReadOnly"
    | "Idempotent"
    | "Reconcilable"
    | "NonIdempotent";
  readonly expiresAt: string;
  readonly actionDigest: string;
  readonly inspectable?: boolean | undefined;
  readonly command?: string | undefined;
  readonly cwd?: string | undefined;
  readonly outboundTargets?: ReadonlyArray<string> | undefined;
  readonly riskTags?: ReadonlyArray<string> | undefined;
  readonly maskedSummary?: string | undefined;
}

export interface RetryVerificationUnboundLegacyInboxTarget {
  readonly kind: "RetryVerificationUnboundLegacy";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly sourceWorkId: WorkId;
  readonly sourceVerificationId: VerificationId;
  readonly disposition: "UnboundLegacy";
  readonly reasonCode: "OriginEvidenceIncomplete";
  readonly createdAt: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface InboxUnconsumedEntry {
  readonly entryKey: string;
  readonly kind: InboxEntryKind;
  readonly summary: string;
  readonly watermark: number;
  readonly target?:
    | ExecutableApprovalInboxTarget
    | DomainApprovalInboxTarget
    | RetryVerificationUnboundLegacyInboxTarget
    | undefined;
}

export interface InboxViewRes {
  readonly unconsumed: ReadonlyArray<InboxUnconsumedEntry>;
}
