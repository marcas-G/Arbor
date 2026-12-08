import { Schema } from "effect";
import {
  CANONICAL_ATTENTION_CODES,
  type CanonicalAttentionCode,
  CanonicalAttentionCodeSchema,
} from "./i18n-codes.js";

// --- Shared Primitive & Identifier Validators (Effect v4 Schema) ----------

export const NonEmptyTrimmedString = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(1)),
);

export const NonNegativeInt = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThanOrEqualTo(0)),
);

export const PositiveInt = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThanOrEqualTo(1)),
);

export const Sha256HexSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
);

const makePrefixedIdSchema = (prefix: string) =>
  Schema.String.pipe(
    Schema.check(
      Schema.isPattern(new RegExp(`^${prefix}[A-Za-z0-9_-]+$`, "u")),
    ),
  );

export const ProjectIdSchema = makePrefixedIdSchema("prj_");
export const WorkspaceIdSchema = makePrefixedIdSchema("ws_");
export const WorkIdSchema = makePrefixedIdSchema("wrk_");
export const ExecutionIdSchema = makePrefixedIdSchema("exe_");
export const VerificationIdSchema = makePrefixedIdSchema("ver_");
export const ProposalIdSchema = makePrefixedIdSchema("fpr_");
export const PermissionGrantIdSchema = makePrefixedIdSchema("pgr_");

export const isStrictIsoTimestamp = (value: string): value is string => {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(
      value,
    );
  if (match === null) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[7] === undefined ? 0 : Number(match[7]);
  const offsetMinute = match[8] === undefined ? 0 : Number(match[8]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];

  return (
    year > 0 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (daysInMonth[month - 1] ?? 0) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59 &&
    Number.isFinite(Date.parse(value))
  );
};

export const StrictIsoTimestampSchema = Schema.String.pipe(
  Schema.refine(isStrictIsoTimestamp, {
    message: "Expected a valid ISO-8601 timestamp with timezone offset or Z",
  }),
);

// --- Attention & Sealing Metadata -----------------------------------------

export const CANONICAL_ATTENTION_SOURCES = CANONICAL_ATTENTION_CODES;
export type CanonicalAttentionSource = CanonicalAttentionCode;
export const AttentionSourceSchema = CanonicalAttentionCodeSchema;

export const AttentionSeveritySchema = Schema.Literals([
  "Attention",
  "ActionRequired",
]);

export const SealedRecordReasonCodeSchema = Schema.Literals([
  "WorkIntegrityCorrupted",
  "OriginEvidenceMissing",
  "ProjectDirectoryUnbound",
  "SchemaUpgradeIncompatible",
]);
export type SealedRecordReasonCode = typeof SealedRecordReasonCodeSchema.Type;

export const SealedRecordInfoSchema = Schema.Struct({
  kind: Schema.Literals(["Work", "Project"]),
  sealedReadOnly: Schema.Boolean,
  reasonCode: SealedRecordReasonCodeSchema,
  sealedAt: StrictIsoTimestampSchema,
  replacedSealedWorkId: Schema.optional(WorkIdSchema),
  reboundRevision: Schema.optional(NonNegativeInt),
  auditSummary: NonEmptyTrimmedString,
});
export type SealedRecordInfo = typeof SealedRecordInfoSchema.Type;

export const RecoveryActionDescriptorSchema = Schema.Struct({
  actionId: NonEmptyTrimmedString,
  labelKey: NonEmptyTrimmedString,
  kind: Schema.Literals([
    "RetryVerification",
    "RetryWorkExecution",
    "CreateReplacementWork",
    "RebindProjectDirectory",
    "ResolveOutcomeUnknown",
    "InspectSealedRecord",
  ]),
  confirmRequired: Schema.Boolean,
  targetIds: Schema.Array(Schema.String),
});
export type RecoveryActionDescriptor =
  typeof RecoveryActionDescriptorSchema.Type;

// --- 3-Tier Workspace Permission Mode & OutcomeUnknown Recovery -----------

export const WorkspacePermissionModeSchema = Schema.Literals([
  "Plan",
  "Ask",
  "Bypass",
]);
export type WorkspacePermissionMode = typeof WorkspacePermissionModeSchema.Type;

export const SetWorkspacePermissionModeRequestSchema = Schema.Struct({
  permissionMode: WorkspacePermissionModeSchema,
  reason: Schema.optional(Schema.String),
});
export type SetWorkspacePermissionModeRequest =
  typeof SetWorkspacePermissionModeRequestSchema.Type;

export const WorkspacePermissionRuleDtoSchema = Schema.Struct({
  ruleId: NonEmptyTrimmedString,
  workspaceId: WorkspaceIdSchema,
  toolName: NonEmptyTrimmedString,
  commandPattern: Schema.optional(NonEmptyTrimmedString),
  createdAt: StrictIsoTimestampSchema,
});
export type WorkspacePermissionRuleDto =
  typeof WorkspacePermissionRuleDtoSchema.Type;

export const RevokeWorkspacePermissionRuleRequestSchema = Schema.Struct({
  ruleId: NonEmptyTrimmedString,
});
export type RevokeWorkspacePermissionRuleRequest =
  typeof RevokeWorkspacePermissionRuleRequestSchema.Type;

export const OutcomeUnknownDispositionSchema = Schema.Literals([
  "MarkCompleted",
  "Abandon",
  "ReExecute",
]);
export type OutcomeUnknownDisposition =
  typeof OutcomeUnknownDispositionSchema.Type;

export const ResolveOutcomeUnknownActionRequestSchema = Schema.Struct({
  workId: WorkIdSchema,
  executionId: ExecutionIdSchema,
  actionId: NonEmptyTrimmedString,
  disposition: OutcomeUnknownDispositionSchema,
  note: Schema.optional(Schema.String),
});
export type ResolveOutcomeUnknownActionRequest =
  typeof ResolveOutcomeUnknownActionRequestSchema.Type;

// --- Executable Approval Inspection Projection DTO --------------------------

export const SideEffectSemanticsSchema = Schema.Literals([
  "ReadOnly",
  "Idempotent",
  "Reconcilable",
  "NonIdempotent",
]);

export const ExecutableApprovalInspectionDtoSchema = Schema.Struct({
  approvalId: NonEmptyTrimmedString,
  revision: NonNegativeInt,
  executionId: NonEmptyTrimmedString,
  toolName: NonEmptyTrimmedString,
  toolVersion: NonEmptyTrimmedString,
  inspectable: Schema.Boolean,
  validatedArgumentsPreview: NonEmptyTrimmedString,
  command: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  outboundTargets: Schema.Array(Schema.String),
  riskTags: Schema.Array(Schema.String),
  maskedSummary: Schema.optional(Schema.String),
  capabilities: Schema.Array(Schema.String),
  sideEffectSemantics: SideEffectSemanticsSchema,
  expiresAt: StrictIsoTimestampSchema,
  actionDigest: NonEmptyTrimmedString,
});
export type ExecutableApprovalInspectionDto =
  typeof ExecutableApprovalInspectionDtoSchema.Type;

// --- Command & Operational Request Schemas --------------------------------

export const CreateProjectInputSchema = Schema.Struct({
  name: NonEmptyTrimmedString,
});
export type CreateProjectInput = typeof CreateProjectInputSchema.Type;

export const RenameProjectInputSchema = Schema.Struct({
  name: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  ),
});
export type RenameProjectInput = typeof RenameProjectInputSchema.Type;

export const RecordDecisionInputSchema = Schema.Struct({
  proposalId: ProposalIdSchema,
  expectedProposalRevision: NonNegativeInt,
  outcome: Schema.Literals(["Approve", "Reject", "Modify"]),
});
export type RecordDecisionInput = typeof RecordDecisionInputSchema.Type;

export const REASONING_EFFORT_LEVELS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export const ReasoningEffortSchema = Schema.Literals(REASONING_EFFORT_LEVELS);
export type ReasoningEffort = typeof ReasoningEffortSchema.Type;

export const SteerWorkIntentSchema = Schema.Literals([
  "DirectionGuidance",
  "ContractAmendment",
]);
export type SteerWorkIntent = typeof SteerWorkIntentSchema.Type;

export const SteerWorkUrgencySchema = Schema.Literals(["Normal", "Critical"]);
export type SteerWorkUrgency = typeof SteerWorkUrgencySchema.Type;

export const SteerWorkInputSchema = Schema.Struct({
  workId: WorkIdSchema,
  workspaceId: WorkspaceIdSchema,
  guidance: NonEmptyTrimmedString,
  severity: SteerWorkUrgencySchema,
  intent: Schema.optional(SteerWorkIntentSchema),
  urgency: Schema.optional(SteerWorkUrgencySchema),
  criticalConfirmed: Schema.Boolean,
  expectedWorkRevision: NonNegativeInt,
  reasoningEffort: Schema.optional(ReasoningEffortSchema),
}).pipe(
  Schema.refine(
    (
      value,
    ): value is {
      readonly workId: string;
      readonly workspaceId: string;
      readonly guidance: string;
      readonly severity: "Normal" | "Critical";
      readonly intent?: "DirectionGuidance" | "ContractAmendment" | undefined;
      readonly urgency?: "Normal" | "Critical" | undefined;
      readonly criticalConfirmed: boolean;
      readonly expectedWorkRevision: number;
      readonly reasoningEffort?: ReasoningEffort | undefined;
    } =>
      (value.urgency ?? value.severity) !== "Critical" ||
      value.criticalConfirmed,
    { message: "Critical steering requires explicit confirmation" },
  ),
);
export type SteerWorkInput = typeof SteerWorkInputSchema.Type;

export const RetryWorkExecutionInputSchema = Schema.Struct({
  workId: WorkIdSchema,
  workspaceId: WorkspaceIdSchema,
  expectedWorkRevision: NonNegativeInt,
  reason: Schema.optional(Schema.NullOr(Schema.String)),
});
export type RetryWorkExecutionInput = typeof RetryWorkExecutionInputSchema.Type;

export const AcceptWorkOutcomeInputSchema = Schema.Struct({
  workId: WorkIdSchema,
  targetWorkRevision: NonNegativeInt,
  verificationId: VerificationIdSchema,
});
export type AcceptWorkOutcomeInput = typeof AcceptWorkOutcomeInputSchema.Type;

export const RetryVerificationInputSchema = Schema.Struct({
  workId: WorkIdSchema,
  verificationId: VerificationIdSchema,
  expectedWorkRevision: NonNegativeInt,
  summaryContent: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  ),
  successorVerificationId: VerificationIdSchema,
  verifierExecutionId: ExecutionIdSchema,
});
export type RetryVerificationInput = typeof RetryVerificationInputSchema.Type;

export const StopExecutionInputSchema = Schema.Struct({
  executionId: ExecutionIdSchema,
  confirmed: Schema.Literal(true),
});
export type StopExecutionInput = typeof StopExecutionInputSchema.Type;

export const GrantPermissionInputSchema = Schema.Struct({
  subjectKind: Schema.Literals([
    "HumanPrincipal",
    "WorkspaceAgent",
    "Execution",
  ]),
  subjectRef: NonEmptyTrimmedString,
  capability: NonEmptyTrimmedString,
  target: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isTrimmed()),
  ),
  expiresAt: StrictIsoTimestampSchema,
});
export type GrantPermissionInput = typeof GrantPermissionInputSchema.Type;

export const RevokePermissionInputSchema = Schema.Struct({
  permissionGrantId: PermissionGrantIdSchema,
});
export type RevokePermissionInput = typeof RevokePermissionInputSchema.Type;

export const SandboxPolicySelectionInputSchema = Schema.Struct({
  candidateId: Schema.String.pipe(
    Schema.check(Schema.isPattern(/^spc2_[0-9a-f]{64}$/u)),
  ),
  decisionExpiresAt: StrictIsoTimestampSchema,
  networkDestinations: Schema.Array(NonEmptyTrimmedString).pipe(
    Schema.check(Schema.isMaxLength(64)),
  ),
  trustedLocalConfirmed: Schema.Boolean,
});
export type SandboxPolicySelectionInput =
  typeof SandboxPolicySelectionInputSchema.Type;

export const SubmitHumanMessageInputSchema = Schema.Struct({
  bodyRef: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  ),
  reasoningEffort: Schema.optional(ReasoningEffortSchema),
});
export type SubmitHumanMessageInput = typeof SubmitHumanMessageInputSchema.Type;

export const CreateReplacementWorkInputSchema = Schema.Struct({
  sealedWorkId: WorkIdSchema,
  objective: Schema.optional(NonEmptyTrimmedString),
  confirmFromSealed: Schema.Literal(true),
});
export type CreateReplacementWorkInput =
  typeof CreateReplacementWorkInputSchema.Type;

export const RebindProjectDirectoryInputSchema = Schema.Struct({
  directoryPath: NonEmptyTrimmedString,
  expectedRevision: NonNegativeInt,
  confirmRebind: Schema.Literal(true),
});
export type RebindProjectDirectoryInput =
  typeof RebindProjectDirectoryInputSchema.Type;

export const EnvironmentRecheckResponseSchema = Schema.Struct({
  processExecutionMode: Schema.Literals(["Disabled", "NativeOsSupportedOnly"]),
  sandboxStatus: Schema.Literals(["Available", "Unavailable", "Disabled"]),
  checkedAt: StrictIsoTimestampSchema,
  blockingReasons: Schema.Array(Schema.String),
});
export type EnvironmentRecheckResponse =
  typeof EnvironmentRecheckResponseSchema.Type;

export const toStandardSchema = <S extends Schema.Decoder<unknown>>(
  schema: S,
) => Schema.toStandardSchemaV1(schema);

export const SetWorkspacePermissionModeStandardSchema =
  Schema.toStandardSchemaV1(SetWorkspacePermissionModeRequestSchema);
export const CreateReplacementWorkStandardSchema = Schema.toStandardSchemaV1(
  CreateReplacementWorkInputSchema,
);
export const RebindProjectDirectoryStandardSchema = Schema.toStandardSchemaV1(
  RebindProjectDirectoryInputSchema,
);
export const ResolveOutcomeUnknownActionStandardSchema =
  Schema.toStandardSchemaV1(ResolveOutcomeUnknownActionRequestSchema);
export const RetryWorkExecutionStandardSchema = Schema.toStandardSchemaV1(
  RetryWorkExecutionInputSchema,
);
