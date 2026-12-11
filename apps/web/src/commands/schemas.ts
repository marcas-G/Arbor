/**
 * W-08 — Zod browser-input schemas mirroring the FROZEN command payloads
 * (validation only — they never redefine api-contracts semantics; the
 * server remains the sole authority on accepted shapes).
 */
import { z } from "zod";
import { formatMessage } from "../i18n/I18nProvider.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";
import type { TranslateFn } from "../i18n/types.js";

const defaultTranslate: TranslateFn = (key, params) =>
  formatMessage(zhCNMessages, key, params);

const isStrictIsoTimestamp = (value: string): boolean => {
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

const idSchemas = (t: TranslateFn) => ({
  workspaceId: z
    .string()
    .regex(/^ws_[A-Za-z0-9_-]+$/, t("governance.validation.wsId")),
  workId: z
    .string()
    .regex(/^wrk_[A-Za-z0-9_-]+$/, t("governance.validation.wrkId")),
  executionId: z
    .string()
    .regex(/^exe_[A-Za-z0-9_-]+$/, t("governance.validation.exeId")),
  proposalId: z
    .string()
    .regex(/^fpr_[A-Za-z0-9_-]+$/, t("governance.validation.fprId")),
  verificationId: z
    .string()
    .regex(/^ver_[A-Za-z0-9_-]+$/, t("governance.validation.verId")),
  grantId: z
    .string()
    .regex(/^pgr_[A-Za-z0-9_-]+$/, t("governance.validation.pgrId")),
});

export const makeCreateProjectSchema = (t: TranslateFn) =>
  z.object({
    name: z
      .string()
      .trim()
      .min(1, t("governance.validation.projectNameRequired")),
  });

export const makeRenameProjectSchema = (t: TranslateFn) =>
  z.object({
    name: z
      .string()
      .trim()
      .min(1, t("governance.validation.projectNameRequired"))
      .max(120, t("governance.validation.projectNameMax")),
  });

export const makeRecordDecisionSchema = (t: TranslateFn) => {
  const { proposalId } = idSchemas(t);
  return z.object({
    proposalId,
    expectedProposalRevision: z.number().int().min(1),
    outcome: z.enum(["Approve", "Reject", "Modify"]),
  });
};

export const makeSteerWorkSchema = (t: TranslateFn) => {
  const { workId, workspaceId } = idSchemas(t);
  return z
    .object({
      workId,
      workspaceId,
      guidance: z
        .string()
        .trim()
        .min(1, t("governance.validation.steerRequired")),
      severity: z.enum(["Normal", "Critical"]),
      criticalConfirmed: z.boolean(),
      expectedWorkRevision: z.number().int().min(0),
    })
    .refine(
      (value) => value.severity !== "Critical" || value.criticalConfirmed,
      {
        message: t("governance.validation.criticalConfirm"),
        path: ["criticalConfirmed"],
      },
    );
};

export const makeAcceptWorkOutcomeSchema = (t: TranslateFn) => {
  const { workId, verificationId } = idSchemas(t);
  return z.object({
    workId,
    targetWorkRevision: z.number().int().min(0),
    verificationId,
  });
};

export const makeRetryVerificationSchema = (t: TranslateFn) => {
  const { workId, verificationId, executionId } = idSchemas(t);
  return z.object({
    workId,
    verificationId,
    expectedWorkRevision: z.number().int().min(0),
    summaryContent: z
      .string()
      .trim()
      .min(1, t("governance.validation.reasonRequired"))
      .max(8192),
    successorVerificationId: verificationId,
    verifierExecutionId: executionId,
  });
};

export const makeStopExecutionSchema = (t: TranslateFn) => {
  const { executionId } = idSchemas(t);
  return z.object({
    executionId,
    confirmed: z.literal(true, {
      message: t("governance.validation.stopConfirmRequired"),
    }),
  });
};

export const makeGrantPermissionSchema = (t: TranslateFn) =>
  z.object({
    subjectKind: z.enum(["HumanPrincipal", "WorkspaceAgent", "Execution"]),
    subjectRef: z
      .string()
      .trim()
      .min(1, t("governance.validation.subjectRequired")),
    capability: z
      .string()
      .trim()
      .min(1, t("governance.validation.capabilityRequired")),
    target: z
      .string()
      .min(1, t("governance.validation.targetRequired"))
      .refine(
        (value) => value === value.trim(),
        t("governance.validation.targetTrim"),
      ),
    expiresAt: z
      .string()
      .min(1, t("governance.validation.expiresRequired"))
      .refine(isStrictIsoTimestamp, t("governance.validation.expiresIso"))
      .refine(
        (value) => Date.parse(value) > Date.now(),
        t("governance.validation.expiresFuture"),
      ),
  });

export const makeRevokePermissionSchema = (t: TranslateFn) => {
  const { grantId } = idSchemas(t);
  return z.object({
    permissionGrantId: grantId,
  });
};

/** Local deliberate-choice state only. The candidateId is used to identify an
 * option in the refreshed read model and is never sent in the P1 command. */
export const makeSandboxPolicySelectionSchema = (t: TranslateFn) =>
  z
    .object({
      candidateId: z.string().regex(/^spc2_[0-9a-f]{64}$/u),
      decisionExpiresAt: z
        .string()
        .min(1, t("governance.validation.policyExpiresRequired"))
        .refine(isStrictIsoTimestamp, t("governance.validation.expiresIso"))
        .refine(
          (value) => Date.parse(value) > Date.now(),
          t("governance.validation.policyExpiresFuture"),
        ),
      networkDestinations: z
        .array(z.string().trim().min(1))
        .max(64, t("governance.validation.tooManyDestinations")),
      trustedLocalConfirmed: z.boolean(),
    })
    .strict();

export const makeSubmitHumanMessageSchema = (
  t: TranslateFn,
  options?: { readonly allowEmptyBody?: boolean },
) =>
  z.object({
    bodyRef:
      options?.allowEmptyBody === true
        ? z.string().trim().max(8192, t("governance.validation.messageTooLong"))
        : z
            .string()
            .trim()
            .min(1, t("governance.validation.messageRequired"))
            .max(8192, t("governance.validation.messageTooLong")),
  });

export const createProjectSchema = makeCreateProjectSchema(defaultTranslate);
export const renameProjectSchema = makeRenameProjectSchema(defaultTranslate);
export const recordDecisionSchema = makeRecordDecisionSchema(defaultTranslate);
export const steerWorkSchema = makeSteerWorkSchema(defaultTranslate);
export const acceptWorkOutcomeSchema =
  makeAcceptWorkOutcomeSchema(defaultTranslate);
export const retryVerificationSchema =
  makeRetryVerificationSchema(defaultTranslate);
export const stopExecutionSchema = makeStopExecutionSchema(defaultTranslate);
export const grantPermissionSchema =
  makeGrantPermissionSchema(defaultTranslate);
export const revokePermissionSchema =
  makeRevokePermissionSchema(defaultTranslate);
export const sandboxPolicySelectionSchema =
  makeSandboxPolicySelectionSchema(defaultTranslate);
export const submitHumanMessageSchema =
  makeSubmitHumanMessageSchema(defaultTranslate);

/** RHF-compatible resolver built from a Zod schema (no extra dependency).
 * Loosely typed to satisfy RHF's Resolver variance across input/output. */
export const zodResolver =
  <Schema extends z.ZodType>(schema: Schema): unknown =>
  (values: unknown) => {
    const result = schema.safeParse(values);
    if (result.success) {
      return { values: result.data, errors: {} };
    }
    const errors: Record<string, { message: string }> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join(".") || "form";
      if (errors[key] === undefined) {
        errors[key] = { message: issue.message };
      }
    }
    return { values: {}, errors };
  };
