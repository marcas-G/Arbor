const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const isOpenAIReasoningModel = (modelRef: string): boolean => {
  const normalized = modelRef.trim().toLowerCase();
  const base = normalized.includes("/")
    ? (normalized.split("/").pop() ?? normalized)
    : normalized;
  return /^(?:o1|o3|o4|gpt-5)(?:$|-|\.)/u.test(base);
};

export const normalizeTopLevelToolSchema = (schema: unknown): unknown => {
  const obj = asRecord(schema);
  if (obj === undefined) return schema;
  if (
    !Array.isArray(obj.oneOf) &&
    !Array.isArray(obj.anyOf) &&
    !Array.isArray(obj.allOf)
  ) {
    return schema;
  }
  const { oneOf, anyOf, allOf, ...rest } = obj;
  const properties: Record<string, unknown> = {
    ...(asRecord(rest.properties) ?? {}),
  };
  const required = new Set<string>(
    Array.isArray(rest.required)
      ? rest.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const mergeBranches = (branches: unknown, unionRequired: boolean): void => {
    if (!Array.isArray(branches)) return;
    for (const branch of branches) {
      const rec = asRecord(branch);
      if (rec === undefined) continue;
      const props = asRecord(rec.properties);
      if (props !== undefined) {
        for (const [k, v] of Object.entries(props)) {
          if (!(k in properties)) properties[k] = v;
        }
      }
      if (unionRequired && Array.isArray(rec.required)) {
        for (const reqKey of rec.required) {
          if (typeof reqKey === "string") required.add(reqKey);
        }
      }
    }
  };
  mergeBranches(allOf, true);
  mergeBranches(oneOf, false);
  mergeBranches(anyOf, false);
  return {
    ...rest,
    type: "object",
    properties,
    ...(required.size > 0 ? { required: [...required] } : {}),
  };
};
