import { ID_SCHEMAS, type IdTypeName } from "@arbor/domain";
import { Schema } from "effect";

type Validator = (value: unknown) => boolean;
type StringKeyedRecord = Readonly<Record<string, unknown>>;

const recordOf = (value: unknown): StringKeyedRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as StringKeyedRecord)
    : undefined;

const hasExactKeys = (
  value: unknown,
  required: ReadonlyArray<string>,
  optional: ReadonlyArray<string> = [],
): value is StringKeyedRecord => {
  const record = recordOf(value);
  if (record === undefined) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(record);
  return (
    required.every((key) => Object.hasOwn(record, key)) &&
    keys.every((key) => allowed.has(key))
  );
};

const objectWith = (
  value: unknown,
  required: Readonly<Record<string, Validator>>,
  optional: Readonly<Record<string, Validator>> = {},
): boolean => {
  const requiredKeys = Object.keys(required);
  const optionalKeys = Object.keys(optional);
  if (!hasExactKeys(value, requiredKeys, optionalKeys)) return false;
  const record = value as StringKeyedRecord;
  for (const [key, validate] of Object.entries(required)) {
    if (!validate(record[key])) return false;
  }
  for (const [key, validate] of Object.entries(optional)) {
    if (Object.hasOwn(record, key) && !validate(record[key])) return false;
  }
  return true;
};

const schemaValue =
  (schema: unknown): Validator =>
  (value) => {
    try {
      Schema.decodeUnknownSync(schema as never)(value);
      return true;
    } catch {
      return false;
    }
  };

const id = (name: IdTypeName): Validator => schemaValue(ID_SCHEMAS[name]);
const stringValue: Validator = (value) => typeof value === "string";
const booleanValue: Validator = (value) => typeof value === "boolean";
const nonNegativeInteger: Validator = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const oneOf =
  (...values: ReadonlyArray<string>): Validator =>
  (value) =>
    typeof value === "string" && values.includes(value);
const literal =
  (expected: string | number | boolean): Validator =>
  (value) =>
    value === expected;

export const workspaceModeResultDecoders = {
  SetWorkspacePermissionMode: {
    "1": (value: unknown) =>
      objectWith(value, {
        workspaceId: id("WorkspaceId"),
        permissionMode: oneOf("Plan", "Ask", "Bypass"),
        effectiveMode: oneOf("Plan", "Ask", "Bypass"),
        humanLocked: booleanValue,
        revision: nonNegativeInteger,
      }),
  },
  RevokeWorkspacePermissionRule: {
    "1": (value: unknown) =>
      objectWith(value, {
        workspaceId: id("WorkspaceId"),
        ruleId: stringValue,
        revoked: literal(true),
      }),
  },
  ResolveOutcomeUnknownAction: {
    "1": (value: unknown) =>
      objectWith(value, {
        dispositionId: stringValue,
        workId: id("WorkId"),
        executionId: id("ExecutionId"),
        actionId: stringValue,
        disposition: oneOf("MarkCompleted", "Abandon", "ReExecute"),
      }),
  },
} as const;
