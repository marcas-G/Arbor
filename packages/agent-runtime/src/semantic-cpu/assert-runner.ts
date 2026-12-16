import type {
  AssertionCheckerDescriptor,
  AssertionCheckerPortService,
  AssertionCheckResult,
} from "@arbor/ports";

export const BUILTIN_ASSERTION_CHECKERS: ReadonlyArray<AssertionCheckerDescriptor> =
  [
    {
      name: "file_exists",
      requiresShellExec: false,
      description:
        "Verify that a workspace-relative path exists via read-only probe.",
    },
    {
      name: "json_valid",
      requiresShellExec: false,
      description:
        "Verify that the target text or input is syntactically valid JSON.",
    },
    {
      name: "regex_match",
      requiresShellExec: false,
      description:
        "Verify that the target text matches a linear-time safe regular expression.",
    },
    {
      name: "contains_text",
      requiresShellExec: false,
      description:
        "Verify that the target text contains the expected substring.",
    },
    {
      name: "non_empty",
      requiresShellExec: false,
      description: "Verify that the target text or value is non-empty.",
    },
    {
      name: "shell_command",
      requiresShellExec: true,
      description:
        "Execute a self-check shell command behind Full Fence BARRIER (non_idempotent = 1, forbidden in Plan mode). Never replaces IndependentVerifier.",
    },
  ];

const resolveTargetText = (
  inputs: Record<string, unknown>,
  args?: Record<string, unknown>,
): string => {
  if (typeof args?.target === "string") return args.target;
  const firstInput = Object.values(inputs)[0];
  if (typeof firstInput === "string") return firstInput;
  if (firstInput !== undefined && firstInput !== null) {
    return JSON.stringify(firstInput);
  }
  return "";
};

export const makeBuiltinAssertionChecker = (options?: {
  readonly checkFileExists?: (
    relativePath: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}): AssertionCheckerPortService => ({
  listCheckers: () => BUILTIN_ASSERTION_CHECKERS,
  checkStatic: async ({
    checker,
    inputs,
    args,
    signal,
  }): Promise<AssertionCheckResult> => {
    switch (checker) {
      case "file_exists": {
        const targetPath =
          typeof args?.target === "string" ? args.target.trim() : "";
        if (targetPath.length === 0) {
          return {
            passed: false,
            summary: "file_exists requires a non-empty target path",
          };
        }
        if (options?.checkFileExists === undefined) {
          return {
            passed: false,
            summary: "file_exists probe is not wired in this runtime context",
          };
        }
        const exists = await options.checkFileExists(targetPath, signal);
        return {
          passed: exists,
          summary: exists
            ? `file exists: ${targetPath}`
            : `file not found: ${targetPath}`,
        };
      }
      case "json_valid": {
        const text = resolveTargetText(inputs, args);
        try {
          JSON.parse(text);
          return { passed: true, summary: "valid JSON" };
        } catch (cause) {
          return {
            passed: false,
            summary: `invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
          };
        }
      }
      case "regex_match": {
        const text = resolveTargetText(inputs, args);
        const pattern = typeof args?.pattern === "string" ? args.pattern : "";
        if (
          pattern.length === 0 ||
          pattern.length > 256 ||
          /\\\d/u.test(pattern) ||
          /\([^)]*[+*?]\)[+*?{]/u.test(pattern)
        ) {
          return {
            passed: false,
            summary:
              "regex_match pattern is empty or rejected by linear-time safety guard",
          };
        }
        try {
          const matched = new RegExp(pattern, "u").test(text);
          return {
            passed: matched,
            summary: matched
              ? `matched pattern /${pattern}/`
              : `pattern /${pattern}/ did not match`,
          };
        } catch (cause) {
          return {
            passed: false,
            summary: `invalid regex: ${cause instanceof Error ? cause.message : String(cause)}`,
          };
        }
      }
      case "contains_text": {
        const text = resolveTargetText(inputs, args);
        const expected =
          typeof args?.expected === "string" ? args.expected : "";
        const passed = expected.length > 0 && text.includes(expected);
        return {
          passed,
          summary: passed
            ? `contains expected substring (${expected.length} chars)`
            : `expected substring not found`,
        };
      }
      case "non_empty": {
        const text = resolveTargetText(inputs, args).trim();
        const passed = text.length > 0;
        return {
          passed,
          summary: passed
            ? `non-empty (${text.length} chars)`
            : "target is empty",
        };
      }
      default:
        return {
          passed: false,
          summary: `unknown or shell-gated static assertion checker "${checker}"`,
        };
    }
  },
});
