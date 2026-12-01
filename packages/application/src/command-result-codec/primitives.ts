import {
  ID_SCHEMAS,
  type IdTypeName,
  ORDINAL_SCHEMAS,
  VerificationVerdict,
} from "@arbor/domain";
import { Schema } from "effect";

export type Validator = (value: unknown) => boolean;
export type StringKeyedRecord = Readonly<Record<string, unknown>>;
export type OrdinalName = keyof typeof ORDINAL_SCHEMAS;

export const recordOf = (value: unknown): StringKeyedRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as StringKeyedRecord)
    : undefined;

export const hasExactKeys = (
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

export const objectWith = (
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

export const literal =
  (expected: string | number | boolean): Validator =>
  (value) =>
    value === expected;

export const stringValue: Validator = (value) => typeof value === "string";
export const booleanValue: Validator = (value) => typeof value === "boolean";
export const nonNegativeInteger: Validator = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const oneOf =
  (...values: ReadonlyArray<string>): Validator =>
  (value) =>
    typeof value === "string" && values.includes(value);
export const arrayOf =
  (validate: Validator, nonEmpty = false): Validator =>
  (value) =>
    Array.isArray(value) &&
    (!nonEmpty || value.length > 0) &&
    value.every(validate);

export const schemaValue =
  (schema: unknown): Validator =>
  (value) => {
    try {
      Schema.decodeUnknownSync(schema as never)(value);
      return true;
    } catch {
      return false;
    }
  };

export const id = (name: IdTypeName): Validator =>
  schemaValue(ID_SCHEMAS[name]);
export const ordinal = (name: OrdinalName): Validator =>
  schemaValue(ORDINAL_SCHEMAS[name]);
export const revision = ordinal("Revision");
export const workRevision = ordinal("WorkRevision");
export const dependencyRevision = ordinal("DependencyRevision");
export const verificationVerdict = schemaValue(VerificationVerdict);

export const tagged =
  (tag: string, fields: Readonly<Record<string, Validator>> = {}): Validator =>
  (value) =>
    objectWith(value, { _tag: literal(tag), ...fields });

export const taggedUnionMember = (
  value: unknown,
  tags: Readonly<Record<string, Validator>>,
): boolean => {
  const record = recordOf(value);
  if (record === undefined || typeof record._tag !== "string") return false;
  if (!Object.hasOwn(tags, record._tag)) return false;
  const validate = tags[record._tag];
  return validate?.(value) ?? false;
};
