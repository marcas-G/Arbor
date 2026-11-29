import { Schema } from "effect";
import {
  NonEmptyTrimmedString,
  ProjectIdSchema,
  StrictIsoTimestampSchema,
} from "./schemas.js";

const isLocalHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
};

export const isSafeServiceEndpoint = (value: string): value is string => {
  const trimmed = value.trim();
  const match = /^(https?):\/\/([^/?#\s]+?)(\/[^?#\s]*)?$/iu.exec(trimmed);
  if (match === null) return false;
  const protocol = (match[1] ?? "").toLowerCase();
  const authority = match[2] ?? "";
  if (
    authority.includes("@") ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return false;
  }
  const hostPortMatch =
    /^(\[[0-9a-f:]+\]|[^:[\]\s]+)(?::([0-9]{1,5}))?$/iu.exec(authority);
  if (hostPortMatch === null) return false;
  const hostname = hostPortMatch[1] ?? "";
  const portText = hostPortMatch[2];
  if (portText !== undefined) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return (
    protocol === "https" || (protocol === "http" && isLocalHostname(hostname))
  );
};

export const HttpsOrLocalHttpUrlSchema = Schema.Trim.pipe(
  Schema.refine(isSafeServiceEndpoint, {
    message:
      "Endpoint must be a valid https:// URL (or http:// on localhost/127.0.0.1) without embedded credentials",
  }),
);

export const ProviderProtocolFamilySchema = Schema.Literals([
  "openai-responses",
  "openai-chat-completions",
  "anthropic-messages",
  "gemini-generate-content",
]);
export type ProviderProtocolFamily = typeof ProviderProtocolFamilySchema.Type;

export const ModelQualificationBadgeSchema = Schema.Literals([
  "Verified",
  "Experimental",
]);
export type ModelQualificationBadge = typeof ModelQualificationBadgeSchema.Type;

export const ProviderReasoningConfigSchema = Schema.Struct({
  dialect: Schema.Literals([
    "openai",
    "deepseek",
    "qwen",
    "anthropic",
    "gemini",
  ]),
  effort: Schema.optional(
    Schema.Literals(["none", "low", "medium", "high", "xhigh"]),
  ),
  enabled: Schema.optional(Schema.Boolean),
});
export type ProviderReasoningConfigDto =
  typeof ProviderReasoningConfigSchema.Type;

export const ModelDeploymentDtoSchema = Schema.Struct({
  deploymentId: NonEmptyTrimmedString,
  protocolFamily: ProviderProtocolFamilySchema,
  modelRef: NonEmptyTrimmedString,
  endpoint: HttpsOrLocalHttpUrlSchema,
  wireModelName: Schema.optional(NonEmptyTrimmedString),
  secretConfigured: Schema.Boolean,
  secretHint: Schema.optional(NonEmptyTrimmedString),
  qualificationBadge: ModelQualificationBadgeSchema,
  isDefault: Schema.Boolean,
  reasoning: Schema.optional(ProviderReasoningConfigSchema),
});
export type ModelDeploymentDto = typeof ModelDeploymentDtoSchema.Type;

export const UpsertModelDeploymentInputSchema = Schema.Struct({
  deploymentId: Schema.optional(NonEmptyTrimmedString),
  protocolFamily: ProviderProtocolFamilySchema,
  modelRef: NonEmptyTrimmedString,
  endpoint: HttpsOrLocalHttpUrlSchema,
  wireModelName: Schema.optional(NonEmptyTrimmedString),
  apiKey: Schema.optional(NonEmptyTrimmedString),
  reasoning: Schema.optional(ProviderReasoningConfigSchema),
  setAsDefault: Schema.optional(Schema.Boolean),
});
export type UpsertModelDeploymentInput =
  typeof UpsertModelDeploymentInputSchema.Type;

export const TestModelDeploymentInputSchema = Schema.Struct({
  deploymentId: Schema.optional(NonEmptyTrimmedString),
  protocolFamily: Schema.optional(ProviderProtocolFamilySchema),
  modelRef: Schema.optional(NonEmptyTrimmedString),
  endpoint: Schema.optional(HttpsOrLocalHttpUrlSchema),
  wireModelName: Schema.optional(NonEmptyTrimmedString),
  apiKey: Schema.optional(NonEmptyTrimmedString),
  reasoning: Schema.optional(ProviderReasoningConfigSchema),
});
export type TestModelDeploymentInput =
  typeof TestModelDeploymentInputSchema.Type;

export const TestModelDeploymentResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  qualificationBadge: ModelQualificationBadgeSchema,
  bindingFingerprint: NonEmptyTrimmedString,
  checkedAt: StrictIsoTimestampSchema,
  problemCode: Schema.optional(NonEmptyTrimmedString),
});
export type TestModelDeploymentResponse =
  typeof TestModelDeploymentResponseSchema.Type;

export const WebSearchProviderKindSchema = Schema.Literals([
  "tavily",
  "brave",
  "custom-json",
]);
export type WebSearchProviderKind = typeof WebSearchProviderKindSchema.Type;

export const WebSearchSettingsDtoSchema = Schema.Struct({
  providerKind: WebSearchProviderKindSchema,
  endpoint: Schema.optional(HttpsOrLocalHttpUrlSchema),
  secretConfigured: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type WebSearchSettingsDto = typeof WebSearchSettingsDtoSchema.Type;

export const UpsertWebSearchSettingsInputSchema = Schema.Struct({
  providerKind: WebSearchProviderKindSchema,
  endpoint: Schema.optional(HttpsOrLocalHttpUrlSchema),
  apiKey: Schema.optional(NonEmptyTrimmedString),
  enabled: Schema.Boolean,
});
export type UpsertWebSearchSettingsInput =
  typeof UpsertWebSearchSettingsInputSchema.Type;

export const GitHttpsCredentialDtoSchema = Schema.Struct({
  projectId: ProjectIdSchema,
  host: NonEmptyTrimmedString,
  username: Schema.optional(NonEmptyTrimmedString),
  secretConfigured: Schema.Boolean,
});
export type GitHttpsCredentialDto = typeof GitHttpsCredentialDtoSchema.Type;

export const UpsertGitHttpsCredentialInputSchema = Schema.Struct({
  projectId: ProjectIdSchema,
  host: NonEmptyTrimmedString,
  username: Schema.optional(NonEmptyTrimmedString),
  token: Schema.optional(NonEmptyTrimmedString),
});
export type UpsertGitHttpsCredentialInput =
  typeof UpsertGitHttpsCredentialInputSchema.Type;

export const ExternalServiceDisclosureDtoSchema = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      deploymentId: NonEmptyTrimmedString,
      protocolFamily: ProviderProtocolFamilySchema,
      endpoint: NonEmptyTrimmedString,
      qualificationBadge: ModelQualificationBadgeSchema,
    }),
  ),
  webSearch: Schema.NullOr(
    Schema.Struct({
      providerKind: WebSearchProviderKindSchema,
      endpoint: Schema.optional(NonEmptyTrimmedString),
      enabled: Schema.Boolean,
    }),
  ),
  gitCredentials: Schema.Array(
    Schema.Struct({
      projectId: ProjectIdSchema,
      host: NonEmptyTrimmedString,
      secretConfigured: Schema.Boolean,
    }),
  ),
});
export type ExternalServiceDisclosureDto =
  typeof ExternalServiceDisclosureDtoSchema.Type;

export const UpsertModelDeploymentStandardSchema = Schema.toStandardSchemaV1(
  UpsertModelDeploymentInputSchema,
);
export const TestModelDeploymentStandardSchema = Schema.toStandardSchemaV1(
  TestModelDeploymentInputSchema,
);
export const UpsertWebSearchSettingsStandardSchema = Schema.toStandardSchemaV1(
  UpsertWebSearchSettingsInputSchema,
);
export const UpsertGitHttpsCredentialStandardSchema = Schema.toStandardSchemaV1(
  UpsertGitHttpsCredentialInputSchema,
);
