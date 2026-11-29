export interface ReviewSchema {
  readonly type?: string | ReadonlyArray<string>;
  readonly required?: ReadonlyArray<string>;
  readonly properties?: Readonly<Record<string, ReviewSchema>>;
  readonly items?: ReviewSchema;
  readonly enum?: ReadonlyArray<unknown>;
  readonly additionalProperties?: boolean;
  readonly format?: string;
  readonly writeOnly?: boolean;
  readonly secret?: boolean;
  readonly "x-sensitive"?: boolean;
}

const SENSITIVE_NAME =
  /password|passphrase|secret|token|credential|authorization|private[-_]?key|api[-_]?key|auth[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token|session[-_]?id|cookie|bearer|jwt/iu;
const REDACTED = "[redacted]";
const TRUNCATED_SUFFIX = "... [truncated]";
export const MAX_PREVIEW_CHARS = 1024;
export const MAX_PREVIEW_ITEMS = 16;
const STRING_PREVIEW_BUDGETS = [512, 256, 128, 64, 32] as const;

const schemaIsSensitive = (schema: ReviewSchema): boolean =>
  schema.writeOnly === true ||
  schema.secret === true ||
  schema["x-sensitive"] === true ||
  schema.format === "password";

export const truncatePreview = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATED_SUFFIX.length) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return `${text.slice(0, maxChars - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
};

const QUOTED_OR_TOKEN_VALUE =
  '(?:\\\\"(?:\\\\\\\\|\\\\[^"\\\\]|[^"\\\\])*\\\\"|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|[^\\s\'"`,;]+)';
const CLI_VALUE_PATTERN =
  '(?:\\\\"(?:\\\\\\\\|\\\\[^"\\\\]|[^"\\\\])*\\\\"|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|\\S+)';
const ENV_SECRET_KEY_PATTERN =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_KEY|AUTH_KEY|CREDENTIAL|PRIVATE_KEY)/iu;
const DANGEROUS_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const hasDangerousOwnKeys = (value: unknown, depth = 0): boolean => {
  if (depth > 16) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasDangerousOwnKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_OWN_KEYS.has(key)) {
      return true;
    }
    if (
      hasDangerousOwnKeys((value as Record<string, unknown>)[key], depth + 1)
    ) {
      return true;
    }
  }
  return false;
};

export const maskInlineSecrets = (text: string): string => {
  let masked = text;
  // HTTP auth/API headers (supports quoted and escaped-quote values)
  masked = masked.replace(
    new RegExp(
      `(\\bAuthorization\\s*:\\s*(?:Bearer|Basic|Token|ApiKey)\\s+)${QUOTED_OR_TOKEN_VALUE}`,
      "giu",
    ),
    `$1${REDACTED}`,
  );
  masked = masked.replace(
    new RegExp(`(\\bX-Api-Key\\s*:\\s*)${QUOTED_OR_TOKEN_VALUE}`, "giu"),
    `$1${REDACTED}`,
  );
  masked = masked.replace(
    /(\bCookie:[ \t]*)(?:\\"(?:\\\\|\\[^"\\]|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n'"]+)/giu,
    `$1${REDACTED}`,
  );
  // Standalone Bearer token
  masked = masked.replace(
    /\b(Bearer\s+)(?:\\"(?:\\\\|\\[^"\\]|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z0-9._~+/=-]{6,})/giu,
    `$1${REDACTED}`,
  );
  // CLI secret flags (--flag value / --flag=value, including underscore-prefixed flags, excluding --no-auth)
  masked = masked.replace(
    new RegExp(
      `((?:^|\\s)--(?!no[-_]auth(?:\\s|=|$))[a-z0-9_-]*?(?:token|api[-_]?key|auth[-_]?key|private[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token|passphrase|password|passwd|secret|auth|bearer|credential)(?:\\s*=\\s*|\\s+))${CLI_VALUE_PATTERN}`,
      "giu",
    ),
    `$1${REDACTED}`,
  );
  // Short CLI password flag (-p=secret / -P=secret) without false-positive on mkdir -p
  masked = masked.replace(
    new RegExp(`((?:^|\\s)-[pP]=)${CLI_VALUE_PATTERN}`, "gu"),
    `$1${REDACTED}`,
  );
  // Env var secret assignments (case-insensitive, excluding URL query params)
  masked = masked.replace(
    new RegExp(`(?<=^|[\\s;(])([A-Za-z0-9_]+)=${CLI_VALUE_PATTERN}`, "gu"),
    (fullMatch, name: string) =>
      ENV_SECRET_KEY_PATTERN.test(name) ? `${name}=${REDACTED}` : fullMatch,
  );
  // URL embedded credentials and sensitive query parameters
  masked = masked.replace(
    /(\bhttps?:\/\/)([^/\s:@'"]+:[^/\s@'"]+|[^/\s:@'"]+)@/giu,
    `$1${REDACTED}@`,
  );
  masked = masked.replace(
    /([?&](?:token|api_?key|access_?token|secret|password|auth|key|signature|sig)=)([^&\s'"]+)/giu,
    `$1${REDACTED}`,
  );
  // Known provider/service token literals
  masked = masked.replace(
    /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/gu,
    REDACTED,
  );
  return masked;
};

const previewValue = (
  value: unknown,
  schema: ReviewSchema,
  propertyName: string,
  depth: number,
  maxStringChars: number,
): unknown => {
  if (
    depth > 8 ||
    schemaIsSensitive(schema) ||
    SENSITIVE_NAME.test(propertyName)
  ) {
    return REDACTED;
  }

  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "string") {
    if (schema.enum?.includes(value) === true) {
      return value;
    }
    return truncatePreview(maskInlineSecrets(value), maxStringChars);
  }

  if (Array.isArray(value)) {
    if (schema.items === undefined) {
      return REDACTED;
    }
    return value
      .slice(0, MAX_PREVIEW_ITEMS)
      .map((item) =>
        previewValue(
          item,
          schema.items as ReviewSchema,
          propertyName,
          depth + 1,
          maxStringChars,
        ),
      );
  }

  if (typeof value === "object") {
    const properties = schema.properties;
    if (properties === undefined) return REDACTED;
    const result = Object.create(null) as Record<string, unknown>;
    for (const [key, item] of Object.entries(value)) {
      const childSchema = Object.hasOwn(properties, key)
        ? properties[key]
        : undefined;
      if (childSchema === undefined) {
        if (schema.additionalProperties === true) {
          result[key] = REDACTED;
          continue;
        }
        return REDACTED;
      }
      result[key] = previewValue(
        item,
        childSchema,
        key,
        depth + 1,
        maxStringChars,
      );
    }
    return result;
  }

  return REDACTED;
};

const extractUrls = (text: string): ReadonlyArray<string> => {
  const matches = text.match(/\bhttps?:\/\/[^\s'"`<>]+/giu) ?? [];
  return matches.map((raw) => maskInlineSecrets(raw));
};

const extractOutboundTargets = (
  args: Record<string, unknown>,
  command: string | undefined,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const targets: string[] = [];
  const add = (value: string) => {
    const sanitized = maskInlineSecrets(value).replace(
      /(\bhttps?:\/\/)\[redacted\]@/giu,
      "$1",
    );
    if (!seen.has(sanitized)) {
      seen.add(sanitized);
      targets.push(sanitized);
    }
  };

  for (const key of ["url", "uri", "endpoint"]) {
    const candidate = args[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      add(candidate.trim());
    }
  }
  if (command !== undefined) {
    for (const url of extractUrls(command)) {
      add(url);
    }
  }
  return targets;
};

const formatTargetPath = (value: unknown): string | undefined => {
  if (typeof value === "string" && value.length > 0) {
    return truncatePreview(maskInlineSecrets(value), 512);
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.mount === "string" && typeof record.path === "string") {
      return truncatePreview(
        maskInlineSecrets(`${record.mount}:${record.path}`),
        512,
      );
    }
    if (typeof record.path === "string") {
      return truncatePreview(maskInlineSecrets(record.path), 512);
    }
  }
  return undefined;
};

const matchesJsonType = (value: unknown, expected: string): boolean => {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    default:
      return false;
  }
};

const matchesReviewSchema = (
  value: unknown,
  schema: ReviewSchema,
  depth = 0,
): boolean => {
  if (depth > 16) return false;
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((expected) => matchesJsonType(value, expected))) {
      return false;
    }
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    return false;
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    const itemSchema = schema.items;
    return value.every((item) =>
      matchesReviewSchema(item, itemSchema, depth + 1),
    );
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    schema.properties !== undefined
  ) {
    const record = value as Record<string, unknown>;
    const properties = schema.properties;
    if (
      (schema.required ?? []).some(
        (key) => !Object.hasOwn(record, key) || record[key] === undefined,
      )
    ) {
      return false;
    }
    for (const [key, item] of Object.entries(record)) {
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === true) continue;
        return false;
      }
      const childSchema = properties[key];
      if (
        childSchema === undefined ||
        !matchesReviewSchema(item, childSchema, depth + 1)
      ) {
        return false;
      }
    }
  }
  return true;
};

const deriveRiskTags = (
  toolName: string,
  sideEffectSemantics: string,
  command: string | undefined,
  outboundTargets: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const tags = new Set<string>();
  if (toolName === "shell") tags.add("shell-exec");
  if (
    outboundTargets.length > 0 ||
    toolName === "fetch" ||
    toolName === "websearch"
  ) {
    tags.add("outbound-network");
  }
  if (command !== undefined) {
    if (/\bgit\s+push\b/iu.test(command)) tags.add("git-push");
    if (/\b(?:npm|pnpm|yarn|cargo|twine|gem)\s+publish\b/iu.test(command)) {
      tags.add("package-publish");
    }
    if (/\brm\s+-[a-z]*r[a-z]*\b/iu.test(command)) tags.add("file-delete");
    if (/\b(?:curl|wget|scp|rsync)\b/iu.test(command)) {
      tags.add("outbound-network");
    }
  }
  if (toolName === "delete") tags.add("file-delete");
  if (sideEffectSemantics === "NonIdempotent") tags.add("non-idempotent");
  return [...tags];
};

export interface ApprovalInspectionResult {
  readonly inspectable: boolean;
  readonly validatedArgumentsPreview: string;
  readonly command?: string | undefined;
  readonly cwd?: string | undefined;
  readonly outboundTargets: ReadonlyArray<string>;
  readonly riskTags: ReadonlyArray<string>;
  readonly maskedSummary?: string | undefined;
}

export const inspectApprovalArguments = (
  argumentsJson: string,
  schemaJson: string,
  metadata: {
    readonly toolName: string;
    readonly toolVersion: string;
    readonly sideEffectSemantics: string;
  },
): ApprovalInspectionResult | null => {
  let schema: ReviewSchema;
  try {
    schema = JSON.parse(schemaJson) as ReviewSchema;
  } catch {
    return null;
  }
  if (schema.type !== "object" || schema.properties === undefined) {
    return null;
  }

  let value: unknown;
  try {
    value = JSON.parse(argumentsJson) as unknown;
  } catch {
    return {
      inspectable: false,
      validatedArgumentsPreview: "[uninspectable: malformed arguments JSON]",
      outboundTargets: [],
      riskTags: ["uninspectable-arguments"],
      maskedSummary: `${metadata.toolName}@${metadata.toolVersion}: uninspectable arguments`,
    };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      inspectable: false,
      validatedArgumentsPreview:
        "[uninspectable: arguments must be a JSON object]",
      outboundTargets: [],
      riskTags: ["uninspectable-arguments"],
      maskedSummary: `${metadata.toolName}@${metadata.toolVersion}: uninspectable arguments`,
    };
  }

  const argumentsObject = value as Record<string, unknown>;
  if (hasDangerousOwnKeys(argumentsObject)) {
    return {
      inspectable: false,
      validatedArgumentsPreview:
        "[uninspectable: arguments contain disallowed keys or exceed maximum nesting depth]",
      outboundTargets: [],
      riskTags: ["uninspectable-arguments"],
      maskedSummary: `${metadata.toolName}@${metadata.toolVersion}: uninspectable arguments`,
    };
  }
  if (!matchesReviewSchema(argumentsObject, schema)) {
    return {
      inspectable: false,
      validatedArgumentsPreview:
        "[uninspectable: arguments do not match tool schema]",
      outboundTargets: [],
      riskTags: ["uninspectable-arguments"],
      maskedSummary: `${metadata.toolName}@${metadata.toolVersion}: schema mismatch`,
    };
  }

  let serialized: string | null = null;
  for (const budget of STRING_PREVIEW_BUDGETS) {
    const preview = previewValue(
      argumentsObject,
      schema,
      "arguments",
      0,
      budget,
    );
    if (typeof preview === "object" && preview !== null) {
      const candidate = JSON.stringify(preview);
      serialized = candidate;
      if (candidate.length <= MAX_PREVIEW_CHARS) {
        break;
      }
    }
  }
  if (serialized === null) {
    return {
      inspectable: false,
      validatedArgumentsPreview:
        "[uninspectable: failed to render argument preview]",
      outboundTargets: [],
      riskTags: ["uninspectable-arguments"],
    };
  }
  const validatedArgumentsPreview =
    serialized.length <= MAX_PREVIEW_CHARS
      ? serialized
      : truncatePreview(serialized, MAX_PREVIEW_CHARS);

  const command =
    typeof argumentsObject.command === "string"
      ? truncatePreview(maskInlineSecrets(argumentsObject.command), 512)
      : undefined;
  const cwd = formatTargetPath(argumentsObject.cwd);
  const outboundTargets = extractOutboundTargets(argumentsObject, command);
  const riskTags = deriveRiskTags(
    metadata.toolName,
    metadata.sideEffectSemantics,
    command,
    outboundTargets,
  );
  const targetDisplay = formatTargetPath(argumentsObject.target);
  const maskedSummary =
    command !== undefined
      ? `${metadata.toolName}: ${truncatePreview(command, 160)}`
      : targetDisplay !== undefined
        ? `${metadata.toolName}: ${targetDisplay}`
        : outboundTargets[0] !== undefined
          ? `${metadata.toolName}: ${outboundTargets[0]}`
          : `${metadata.toolName}@${metadata.toolVersion}`;

  return {
    inspectable: true,
    validatedArgumentsPreview,
    ...(command !== undefined ? { command } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    outboundTargets,
    riskTags,
    maskedSummary,
  };
};
