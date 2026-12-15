/** P4 `02` §2 step 1. Minimal deterministic JSON-schema subset used to validate
 * tool arguments against the frozen `inputSchemaJson` (G6). */

export type ValidationResult =
  | { readonly _tag: "Ok" }
  | { readonly _tag: "Invalid"; readonly reason: string };

interface JsonSchemaNode {
  readonly type?: string;
  readonly required?: ReadonlyArray<string>;
  readonly properties?: Record<string, JsonSchemaNode>;
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchemaNode;
}

const validateValueAgainstSchema = (
  node: JsonSchemaNode,
  value: unknown,
  path: string,
): ValidationResult => {
  if (node.type !== undefined) {
    if (node.type === "string" && typeof value !== "string") {
      return { _tag: "Invalid", reason: `${path} must be a string` };
    }
    if (
      node.type === "number" &&
      (typeof value !== "number" || !Number.isFinite(value))
    ) {
      return { _tag: "Invalid", reason: `${path} must be a finite number` };
    }
    if (
      node.type === "integer" &&
      (typeof value !== "number" || !Number.isInteger(value))
    ) {
      return { _tag: "Invalid", reason: `${path} must be an integer` };
    }
    if (node.type === "boolean" && typeof value !== "boolean") {
      return { _tag: "Invalid", reason: `${path} must be a boolean` };
    }
    if (node.type === "array") {
      if (!Array.isArray(value)) {
        return { _tag: "Invalid", reason: `${path} must be an array` };
      }
      if (node.items !== undefined) {
        for (let i = 0; i < value.length; i += 1) {
          const itemCheck = validateValueAgainstSchema(
            node.items,
            value[i],
            `${path}[${i}]`,
          );
          if (itemCheck._tag === "Invalid") return itemCheck;
        }
      }
    }
    if (
      node.type === "object" &&
      (typeof value !== "object" || value === null || Array.isArray(value))
    ) {
      return { _tag: "Invalid", reason: `${path} must be an object` };
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of node.required ?? []) {
      if (record[key] === undefined) {
        return {
          _tag: "Invalid",
          reason:
            path === "arguments"
              ? `missing required field ${key}`
              : `missing required field ${path}.${key}`,
        };
      }
    }
    if (node.properties !== undefined) {
      if (node.additionalProperties === false) {
        const allowedKeys = Object.keys(node.properties);
        for (const key of Object.keys(record)) {
          if (!Object.hasOwn(node.properties, key)) {
            const allowedSuffix =
              allowedKeys.length > 0
                ? ` (allowed: ${allowedKeys.join(", ")})`
                : "";
            return {
              _tag: "Invalid",
              reason:
                path === "arguments"
                  ? `unknown property ${key}${allowedSuffix}`
                  : `unknown property ${key} inside ${path}${allowedSuffix}`,
            };
          }
        }
      }
      for (const [key, propSchema] of Object.entries(node.properties)) {
        if (record[key] !== undefined && propSchema !== undefined) {
          const propCheck = validateValueAgainstSchema(
            propSchema,
            record[key],
            path === "arguments" ? key : `${path}.${key}`,
          );
          if (propCheck._tag === "Invalid") return propCheck;
        }
      }
    }
  }
  return { _tag: "Ok" };
};

export const validateToolInput = (
  schemaJson: string,
  argumentsJson: string,
): ValidationResult => {
  let schema: JsonSchemaNode;
  let args: unknown;
  try {
    schema = JSON.parse(schemaJson) as JsonSchemaNode;
  } catch {
    return { _tag: "Invalid", reason: "schema is not valid JSON" };
  }
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return { _tag: "Invalid", reason: "arguments are not valid JSON" };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { _tag: "Invalid", reason: "arguments must be an object" };
  }
  return validateValueAgainstSchema(schema, args, "arguments");
};
