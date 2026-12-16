import type { FailureReason, TransformOperatorName } from "@arbor/domain";

export const TRANSFORM_MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const TRANSFORM_MAX_WALL_MS = 5_000;
const MAX_REGEX_PATTERN_LENGTH = 256;
const MAX_GREP_MATCHES = 2_000;
const MAX_DIFF_LINES = 4_000;

export type TransformOutcome =
  | {
      readonly ok: true;
      readonly kind: string;
      readonly value: unknown;
    }
  | {
      readonly ok: false;
      readonly reason: Extract<
        FailureReason,
        "TRANSFORM_ERROR" | "OPERAND_TOO_LARGE"
      >;
      readonly detail: string;
    };

const encoder = new TextEncoder();

const toText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value, null, 2);
};

const checkByteLimit = (
  text: string,
  label: string,
): TransformOutcome | null => {
  const bytes = encoder.encode(text).byteLength;
  if (bytes > TRANSFORM_MAX_INPUT_BYTES) {
    return {
      ok: false,
      reason: "OPERAND_TOO_LARGE",
      detail: `${label} (${bytes} bytes) exceeds transform limit (${TRANSFORM_MAX_INPUT_BYTES} bytes)`,
    };
  }
  return null;
};

/**
 * Rejects nested quantifiers and backreferences that can trigger catastrophic
 * backtracking (ReDoS) when evaluating untrusted patterns.
 */
const assertSafeRegex = (
  pattern: string,
  flags: string,
):
  | { readonly ok: true; readonly regex: RegExp }
  | Extract<TransformOutcome, { readonly ok: false }> => {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      ok: false,
      reason: "TRANSFORM_ERROR",
      detail: `grep pattern length must be 1..${MAX_REGEX_PATTERN_LENGTH}`,
    };
  }
  if (/\\\d/u.test(pattern)) {
    return {
      ok: false,
      reason: "TRANSFORM_ERROR",
      detail: "grep rejects regex backreferences for linear-time safety",
    };
  }
  // Reject obvious nested quantifiers like (a+)+, (.*)*, ([a-z]+){2,}
  if (/\([^)]*[+*?]\)[+*?{]/u.test(pattern)) {
    return {
      ok: false,
      reason: "TRANSFORM_ERROR",
      detail: "grep rejects nested quantifiers for linear-time safety",
    };
  }
  const safeFlags = flags
    .split("")
    .filter((ch) => ch === "i" || ch === "m" || ch === "u")
    .filter((ch, idx, arr) => arr.indexOf(ch) === idx)
    .join("");
  try {
    return { ok: true, regex: new RegExp(pattern, safeFlags) };
  } catch (cause) {
    return {
      ok: false,
      reason: "TRANSFORM_ERROR",
      detail: `invalid regex: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
};

const runSlice = (
  text: string,
  args: Record<string, unknown>,
): TransformOutcome => {
  const lines = text.split(/\r?\n/u);
  const startRaw =
    typeof args.start_line === "number"
      ? args.start_line
      : typeof args.startLine === "number"
        ? args.startLine
        : 1;
  const endRaw =
    typeof args.end_line === "number"
      ? args.end_line
      : typeof args.endLine === "number"
        ? args.endLine
        : Math.min(lines.length, startRaw + 199);
  const start = Math.max(1, Math.floor(startRaw));
  const end = Math.max(start, Math.min(lines.length, Math.floor(endRaw)));
  const sliced = lines.slice(start - 1, end).join("\n");
  return {
    ok: true,
    kind: "code_text",
    value: {
      startLine: start,
      endLine: end,
      totalLines: lines.length,
      text: sliced,
    },
  };
};

const runGrep = (
  text: string,
  args: Record<string, unknown>,
  deadlineMs: number,
): TransformOutcome => {
  const pattern = typeof args.pattern === "string" ? args.pattern : "";
  const flags = typeof args.flags === "string" ? args.flags : "";
  const compiled = assertSafeRegex(pattern, flags);
  if (!compiled.ok) return compiled;

  const lines = text.split(/\r?\n/u);
  const matches: Array<{ readonly line: number; readonly text: string }> = [];
  let truncated = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    if ((idx & 0x3ff) === 0 && Date.now() > deadlineMs) {
      return {
        ok: false,
        reason: "TRANSFORM_ERROR",
        detail: `grep exceeded ${TRANSFORM_MAX_WALL_MS}ms wall-time budget`,
      };
    }
    const line = lines[idx] ?? "";
    if (compiled.regex.test(line)) {
      if (matches.length >= MAX_GREP_MATCHES) {
        truncated = true;
        break;
      }
      matches.push({ line: idx + 1, text: line });
    }
  }
  return {
    ok: true,
    kind: "json",
    value: {
      matchCount: matches.length,
      truncated,
      matches,
    },
  };
};

/**
 * Deterministic safe JSON path selector supporting:
 * - `.` (identity)
 * - `.foo.bar[0].baz`
 * - `.items[].name` (array projection)
 * - `length` / `keys` suffix helpers
 */
const evaluateJqPath = (root: unknown, expr: string): unknown => {
  const trimmed = expr.trim();
  if (trimmed === "" || trimmed === ".") return root;
  const tokens: Array<
    | { readonly kind: "key"; readonly key: string }
    | { readonly kind: "index"; readonly index: number }
    | { readonly kind: "each" }
  > = [];
  let cursor = trimmed.startsWith(".") ? 1 : 0;
  while (cursor < trimmed.length) {
    if (trimmed[cursor] === ".") {
      cursor += 1;
      continue;
    }
    if (trimmed[cursor] === "[") {
      const close = trimmed.indexOf("]", cursor);
      if (close < 0) {
        throw new Error(`unterminated bracket in jq path "${expr}"`);
      }
      const inside = trimmed.slice(cursor + 1, close).trim();
      if (inside === "") {
        tokens.push({ kind: "each" });
      } else {
        const index = Number(inside);
        if (!Number.isInteger(index) || index < 0) {
          throw new Error(`invalid array index "${inside}" in jq path`);
        }
        tokens.push({ kind: "index", index });
      }
      cursor = close + 1;
      continue;
    }
    let next = cursor;
    while (
      next < trimmed.length &&
      trimmed[next] !== "." &&
      trimmed[next] !== "["
    ) {
      next += 1;
    }
    const key = trimmed.slice(cursor, next);
    if (key.length > 0) tokens.push({ kind: "key", key });
    cursor = next;
  }

  const step = (current: unknown, tokenIndex: number): unknown => {
    if (tokenIndex >= tokens.length) return current;
    const token = tokens[tokenIndex];
    if (token === undefined) return current;
    if (token.kind === "each") {
      if (!Array.isArray(current)) return [];
      return current.map((item) => step(item, tokenIndex + 1));
    }
    if (token.kind === "index") {
      if (!Array.isArray(current)) return null;
      return step(current[token.index] ?? null, tokenIndex + 1);
    }
    if (
      typeof current === "object" &&
      current !== null &&
      !Array.isArray(current)
    ) {
      return step(
        (current as Record<string, unknown>)[token.key] ?? null,
        tokenIndex + 1,
      );
    }
    return null;
  };
  return step(root, 0);
};

const runJq = (
  input: unknown,
  args: Record<string, unknown>,
): TransformOutcome => {
  const pathExpr = typeof args.path === "string" ? args.path : ".";
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch (cause) {
      return {
        ok: false,
        reason: "TRANSFORM_ERROR",
        detail: `jq input is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      };
    }
  }
  try {
    return {
      ok: true,
      kind: "json",
      value: evaluateJqPath(parsed, pathExpr),
    };
  } catch (cause) {
    return {
      ok: false,
      reason: "TRANSFORM_ERROR",
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
};

const runDiff = (
  leftText: string,
  rightText: string,
  deadlineMs: number,
): TransformOutcome => {
  const leftLines = leftText.split(/\r?\n/u);
  const rightLines = rightText.split(/\r?\n/u);
  if (leftLines.length > MAX_DIFF_LINES || rightLines.length > MAX_DIFF_LINES) {
    return {
      ok: false,
      reason: "OPERAND_TOO_LARGE",
      detail: `diff inputs (${leftLines.length}/${rightLines.length} lines) exceed max ${MAX_DIFF_LINES} lines`,
    };
  }
  const out: string[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < leftLines.length || j < rightLines.length) {
    if (((i + j) & 0xff) === 0 && Date.now() > deadlineMs) {
      return {
        ok: false,
        reason: "TRANSFORM_ERROR",
        detail: `diff exceeded ${TRANSFORM_MAX_WALL_MS}ms wall-time budget`,
      };
    }
    const a = leftLines[i];
    const b = rightLines[j];
    if (a !== undefined && b !== undefined && a === b) {
      i += 1;
      j += 1;
      continue;
    }
    // Look ahead within a small window to realign shifted lines linearly
    let foundInRight = -1;
    let foundInLeft = -1;
    const windowSize = 12;
    if (a !== undefined) {
      for (let k = 1; k <= windowSize && j + k < rightLines.length; k += 1) {
        if (rightLines[j + k] === a) {
          foundInRight = k;
          break;
        }
      }
    }
    if (b !== undefined) {
      for (let k = 1; k <= windowSize && i + k < leftLines.length; k += 1) {
        if (leftLines[i + k] === b) {
          foundInLeft = k;
          break;
        }
      }
    }
    if (foundInRight > 0 && (foundInLeft < 0 || foundInRight <= foundInLeft)) {
      for (let k = 0; k < foundInRight; k += 1) {
        out.push(`+${rightLines[j + k] ?? ""}`);
        added += 1;
      }
      j += foundInRight;
    } else if (foundInLeft > 0) {
      for (let k = 0; k < foundInLeft; k += 1) {
        out.push(`-${leftLines[i + k] ?? ""}`);
        removed += 1;
      }
      i += foundInLeft;
    } else {
      if (a !== undefined) {
        out.push(`-${a}`);
        removed += 1;
        i += 1;
      }
      if (b !== undefined) {
        out.push(`+${b}`);
        added += 1;
        j += 1;
      }
    }
  }
  return {
    ok: true,
    kind: "diff",
    value: {
      added,
      removed,
      diff: out.join("\n"),
    },
  };
};

const runTemplate = (args: Record<string, unknown>): TransformOutcome => {
  const template =
    typeof args.template === "string"
      ? args.template
      : typeof args.input === "string"
        ? args.input
        : "";
  const vars =
    typeof args.variables === "object" &&
    args.variables !== null &&
    !Array.isArray(args.variables)
      ? (args.variables as Record<string, unknown>)
      : {};
  // Single-pass non-recursive substitution (immune to secondary injection)
  const rendered = template.replace(
    /\{\{([A-Za-z0-9_.-]+)\}\}/gu,
    (fullMatch, key: string) => {
      if (!(key in vars)) return fullMatch;
      return toText(vars[key]);
    },
  );
  return {
    ok: true,
    kind: "code_text",
    value: rendered,
  };
};

const runStats = (text: string): TransformOutcome => {
  const bytes = encoder.encode(text).byteLength;
  const lines = text.length === 0 ? 0 : text.split(/\r?\n/u).length;
  const words = text.trim().length === 0 ? 0 : text.trim().split(/\s+/u).length;
  return {
    ok: true,
    kind: "json",
    value: {
      bytes,
      chars: text.length,
      lines,
      words,
    },
  };
};

/**
 * Executes one of the 6 streaming-safe, 0-AI deterministic transform operators
 * (`slice` | `grep` | `jq` | `diff` | `template` | `stats`).
 */
export const runDeterministicTransform = (input: {
  readonly operator: TransformOperatorName;
  readonly args: Record<string, unknown>;
  readonly maxWallMs?: number;
}): TransformOutcome => {
  const deadlineMs = Date.now() + (input.maxWallMs ?? TRANSFORM_MAX_WALL_MS);
  const rawInput = input.args.input;
  const text = toText(rawInput);
  const sizeErr = checkByteLimit(text, "transform input");
  if (sizeErr !== null) return sizeErr;

  switch (input.operator) {
    case "slice":
      return runSlice(text, input.args);
    case "grep":
      return runGrep(text, input.args, deadlineMs);
    case "jq":
      return runJq(rawInput, input.args);
    case "diff": {
      const secondary = toText(
        input.args.secondary_input ?? input.args.secondaryInput ?? "",
      );
      const secErr = checkByteLimit(secondary, "diff secondary_input");
      if (secErr !== null) return secErr;
      return runDiff(text, secondary, deadlineMs);
    }
    case "template":
      return runTemplate(input.args);
    case "stats":
      return runStats(text);
  }
};
