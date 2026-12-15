import {
  matchesShellRememberPattern,
  normalizeShellRememberPattern,
  normalizeShellRememberPrefixPattern,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import {
  hasUnsafeSortFlag,
  hasUnsafeUniqOutputFile,
  SIMPLE_READ_ONLY_EXECUTABLES,
  splitSafeReadOnlyPipeline,
} from "./shell-readonly-pipeline.js";

export {
  matchesShellRememberPattern,
  normalizeShellRememberPattern,
  normalizeShellRememberPrefixPattern,
};

export type ShellPolicyDecision = "Allow" | "RequireApproval" | "Deny";

export type ShellRiskTag =
  | "ReadOnly"
  | "LocalBuildOrTest"
  | "OutboundWrite"
  | "PackagePublish"
  | "NetworkTransfer"
  | "CompoundOrSubshell"
  | "PrivilegeOrDestructive"
  | "FileMutationOrUnknown";

export interface ShellRiskClassification {
  readonly decision: ShellPolicyDecision;
  readonly riskTags: ReadonlyArray<ShellRiskTag>;
  readonly outboundTargets: ReadonlyArray<string>;
  readonly normalizedPattern: string | null;
}

const UNSAFE_ENV_NAMES = new Set([
  "BASH_ENV",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "EDITOR",
  "ENV",
  "GIT_ASKPASS",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_SYSTEM",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_TEMPLATE_DIR",
  "IFS",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "NPM_CONFIG_GLOBALCONFIG",
  "NPM_CONFIG_SCRIPT_SHELL",
  "NPM_CONFIG_USERCONFIG",
  "PAGER",
  "PATH",
  "PERL5OPT",
  "PROMPT_COMMAND",
  "PS4",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "RUSTC_WRAPPER",
  "SHELLOPTS",
  "VISUAL",
]);

const isUnsafeEnvName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return (
    UNSAFE_ENV_NAMES.has(upper) ||
    upper.startsWith("GIT_CONFIG_KEY_") ||
    upper.startsWith("GIT_CONFIG_VALUE_")
  );
};

const UNSAFE_NODE_LONG_FLAGS = new Set([
  "--eval",
  "--print",
  "--import",
  "--require",
  "--loader",
  "--experimental-loader",
  "--input-type",
  "--interactive",
  "--env-file",
  "--env-file-if-exists",
]);

const hasUnsafeNodeArg = (args: ReadonlyArray<string>): boolean =>
  args.some((arg) => {
    if (arg === "-") return true;
    const eq = arg.indexOf("=");
    const flagName = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
    if (UNSAFE_NODE_LONG_FLAGS.has(flagName)) return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      return /[epri]/u.test(arg.slice(1).toLowerCase());
    }
    return false;
  });

const UNSAFE_FIND_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-ok",
  "-okdir",
]);

const HARD_DENIED_EXECUTABLES = new Set([
  "sudo",
  "doas",
  "su",
  "runas",
  "pkexec",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "mkfs",
]);

const SAFE_READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
]);

const SAFE_GIT_BRANCH_SOLO_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--show-current",
  "--merged",
  "--no-merged",
  "--abbrev",
  "--no-abbrev",
  "--color",
  "--no-color",
  "--column",
  "--no-column",
  "-l",
  "--list",
]);

const SAFE_GIT_BRANCH_VALUE_FLAGS = new Set([
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
  "--abbrev",
  "--color",
  "--column",
]);

const SAFE_TEST_RUNNERS = new Set([
  "vitest",
  "jest",
  "pytest",
  "tsc",
  "biome",
  "eslint",
  "prettier",
]);

const SAFE_PKG_MANAGERS = new Set(["pnpm", "npm", "yarn"]);
const SAFE_PKG_SCRIPTS = new Set([
  "test",
  "build",
  "typecheck",
  "lint",
  "check",
]);

const SAFE_READ_ONLY_EXACT_PATTERNS: ReadonlyArray<RegExp> = [
  /^echo(?: [A-Za-z0-9 .,!?:_-]+)?$/i,
  /^Write-Output(?: '[^'\r\n]*')?$/i,
  /^git status(?: --short)?$/i,
  /^command -[vV] [A-Za-z0-9._-]+$/i,
  /^Get-Command [A-Za-z0-9._-]+$/i,
  /^exit [0-9]{1,3}$/i,
  /^Get-ChildItem \| ForEach-Object \{ \$_\.LastWriteTime\.ToString\('yyyy-MM-dd HH:mm:ss\.fff'\) \}$/,
];

const executableName = (value: string): string => {
  const basename = value.replaceAll("\\", "/").split("/").at(-1) ?? value;
  return basename.replace(/\.(?:exe|com|cmd|bat)$/i, "").toLowerCase();
};

const isEnvAssignmentToken = (token: string): string | null => {
  const eq = token.indexOf("=");
  if (eq <= 0) return null;
  const name = token.slice(0, eq);
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? name : null;
};

/** Split a shell string into individual command segments across newlines, `;`,
 * `&&`, `||`, `|`, and nested `$(...)` / backtick subshells. Linear-time scan. */
const splitCommandSegments = (command: string): ReadonlyArray<string> => {
  const segments: string[] = [];
  const queue: string[] = [command];
  let processed = 0;
  while (queue.length > 0 && processed < 64) {
    processed += 1;
    const text = queue.shift() as string;
    let current = "";
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i] as string;
      if (quote === "'") {
        current += ch;
        if (ch === "'") quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < text.length) {
        current += ch + (text[i + 1] as string);
        i += 1;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        let depth = 1;
        let j = i + 2;
        let inner = "";
        while (j < text.length && depth > 0) {
          const next = text[j] as string;
          if (next === "(") depth += 1;
          else if (next === ")") depth -= 1;
          if (depth > 0) inner += next;
          j += 1;
        }
        if (inner.trim().length > 0) queue.push(inner);
        current += " ";
        i = j - 1;
        continue;
      }
      if (ch === "`") {
        let j = i + 1;
        let inner = "";
        while (j < text.length && text[j] !== "`") {
          inner += text[j] as string;
          j += 1;
        }
        if (inner.trim().length > 0) queue.push(inner);
        current += " ";
        i = j;
        continue;
      }
      if (quote === '"') {
        current += ch;
        if (ch === '"') quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "\r" || ch === "\n" || ch === ";") {
        if (current.trim().length > 0) segments.push(current.trim());
        current = "";
        continue;
      }
      if (
        (ch === "&" && text[i + 1] === "&") ||
        (ch === "|" && text[i + 1] === "|")
      ) {
        if (current.trim().length > 0) segments.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (ch === "|" || ch === "&") {
        if (current.trim().length > 0) segments.push(current.trim());
        current = "";
        continue;
      }
      current += ch;
    }
    if (current.trim().length > 0) segments.push(current.trim());
  }
  return segments;
};

const tokenizeSegment = (segment: string): ReadonlyArray<string> | null => {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < segment.length) {
        current += segment[i + 1] as string;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens;
};

const isHardDeniedSegment = (segment: string): boolean => {
  const tokens = tokenizeSegment(segment);
  const rawTokens =
    tokens ??
    (segment.match(/'[^']*'|"[^"]*"|[^\s]+/gu) ?? []).map((argument) =>
      argument.replace(/^(['"])(.*)\1$/u, "$2"),
    );
  let index = 0;
  while (
    index < rawTokens.length &&
    isEnvAssignmentToken(rawTokens[index] as string) !== null
  ) {
    index += 1;
  }
  const head = rawTokens[index];
  if (head === undefined) return false;
  const name = executableName(head);
  if (HARD_DENIED_EXECUTABLES.has(name) || name.startsWith("mkfs.")) {
    return true;
  }
  if (name !== "rm") return false;
  const args = rawTokens.slice(index + 1);
  if (args.length === 0) return false;
  const optionEnd = args.indexOf("--");
  const options = optionEnd < 0 ? args : args.slice(0, optionEnd);
  const targets =
    optionEnd < 0
      ? options.filter((argument) => !argument.startsWith("-"))
      : args.slice(optionEnd + 1);
  const recursive = options.some(
    (argument) =>
      argument === "--recursive" ||
      (argument.startsWith("-") &&
        !argument.startsWith("--") &&
        /r/i.test(argument.slice(1))),
  );
  const force = options.some(
    (argument) =>
      argument === "--force" ||
      (argument.startsWith("-") &&
        !argument.startsWith("--") &&
        /f/i.test(argument.slice(1))),
  );
  return (
    recursive &&
    force &&
    targets.some(
      (target) => target.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(target),
    )
  );
};

const isHardDenied = (command: string): boolean =>
  splitCommandSegments(command).some(isHardDeniedSegment);

const hasPathTraversal = (value: string): boolean =>
  value.split("/").includes("..") || value.split("\\").includes("..");

/** Tokenize a single simple command (no pipes/redirections/substitutions) and
 * strip leading safe env assignments. Returns null if unsafe shell syntax is
 * present. */
const parseSafeSimpleCommand = (
  command: string,
): {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
} | null => {
  if (/[\r\n;&|><`]/u.test(command)) return null;
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "$" || ch === "`") return null;
      else if (ch === "\\") {
        if (i + 1 >= command.length) return null;
        const escaped = command[i + 1] as string;
        if (escaped === "$" || escaped === "`") return null;
        current +=
          escaped === '"' || escaped === "\\" ? escaped : `\\${escaped}`;
        i += 1;
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "$" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  let index = 0;
  while (index < tokens.length) {
    const envName = isEnvAssignmentToken(tokens[index] as string);
    if (envName === null) break;
    if (isUnsafeEnvName(envName)) return null;
    index += 1;
  }
  const head = tokens[index];
  if (head === undefined || head.includes("/") || head.includes("\\")) {
    return null;
  }
  const args = tokens.slice(index + 1);
  if (args.some(hasPathTraversal)) return null;
  return { executable: head.toLowerCase(), args };
};

const isSafeReadOnlyGitBranch = (
  branchArgs: ReadonlyArray<string>,
): boolean => {
  let sawListFlag = false;
  for (let i = 0; i < branchArgs.length; i += 1) {
    const arg = branchArgs[i] as string;
    if (arg === "--list" || arg === "-l") {
      sawListFlag = true;
      continue;
    }
    if (SAFE_GIT_BRANCH_SOLO_FLAGS.has(arg)) {
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      const flag = arg.slice(0, eq);
      if (SAFE_GIT_BRANCH_VALUE_FLAGS.has(flag)) {
        continue;
      }
      return false;
    }
    if (SAFE_GIT_BRANCH_VALUE_FLAGS.has(arg)) {
      const next = branchArgs[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return false;
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return false;
    }
    // Positional argument without --list/-l creates a new branch (mutating).
    if (!sawListFlag) {
      return false;
    }
  }
  return true;
};

const isSafeReadOnlyGitCommand = (args: ReadonlyArray<string>): boolean => {
  const subcommand = args[0];
  if (subcommand === undefined) return false;
  if (
    args.some(
      (arg) =>
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "--ext-diff" ||
        arg === "-c" ||
        arg.startsWith("-c") ||
        arg === "--config-env" ||
        arg.startsWith("--config-env="),
    )
  ) {
    return false;
  }
  if (subcommand === "branch") {
    return isSafeReadOnlyGitBranch(args.slice(1));
  }
  return SAFE_READ_ONLY_GIT_SUBCOMMANDS.has(subcommand);
};

const isSafeReadOnlySingleCommand = (command: string): boolean => {
  if (SAFE_READ_ONLY_EXACT_PATTERNS.some((pattern) => pattern.test(command))) {
    return true;
  }
  const parsed = parseSafeSimpleCommand(command);
  if (parsed === null) return false;
  const { executable, args } = parsed;
  if (executable === "git") {
    return isSafeReadOnlyGitCommand(args);
  }
  if (!SIMPLE_READ_ONLY_EXECUTABLES.has(executable)) return false;
  if (executable === "find") {
    return !args.some((arg) => UNSAFE_FIND_FLAGS.has(arg.toLowerCase()));
  }
  if (executable === "rg") {
    return !args.some((arg) => arg === "--pre" || arg.startsWith("--pre="));
  }
  if (executable === "sort") {
    return !hasUnsafeSortFlag(args);
  }
  if (executable === "uniq") {
    return !hasUnsafeUniqOutputFile(args);
  }
  return true;
};

const isSafeReadOnlyCommand = (command: string): boolean => {
  if (isSafeReadOnlySingleCommand(command)) {
    return true;
  }
  const stages = splitSafeReadOnlyPipeline(command);
  if (stages === null || stages.length === 0) return false;
  return stages.every(isSafeReadOnlySingleCommand);
};

const isSafeLocalBuildOrTestCommand = (command: string): boolean => {
  const parsed = parseSafeSimpleCommand(command);
  if (parsed === null) return false;
  const { executable, args } = parsed;
  if (SAFE_PKG_MANAGERS.has(executable)) {
    let idx = 0;
    if (args[idx] === "--filter" && args[idx + 1] !== undefined) {
      idx += 2;
    }
    if (args[idx] === "run") {
      idx += 1;
    }
    if (args[idx] === "exec") {
      const target = args[idx + 1]?.toLowerCase();
      return target !== undefined && SAFE_TEST_RUNNERS.has(target);
    }
    const script = args[idx];
    return (
      script !== undefined &&
      (SAFE_PKG_SCRIPTS.has(script) || SAFE_TEST_RUNNERS.has(script))
    );
  }
  if (executable === "npx") {
    const target = args[0]?.toLowerCase();
    return target !== undefined && SAFE_TEST_RUNNERS.has(target);
  }
  if (SAFE_TEST_RUNNERS.has(executable)) {
    return true;
  }
  if (executable === "cargo") {
    return (
      args[0] !== undefined &&
      ["test", "check", "build", "clippy"].includes(args[0])
    );
  }
  if (executable === "go") {
    return args[0] !== undefined && ["test", "build", "vet"].includes(args[0]);
  }
  if (executable === "node") {
    return args[0] === "--test" && !hasUnsafeNodeArg(args);
  }
  return false;
};

const extractOutboundTargets = (command: string): ReadonlyArray<string> => {
  const targets = new Set<string>();
  for (const match of command.matchAll(/https?:\/\/[^\s'"]+/giu)) {
    targets.add(match[0]);
  }
  for (const match of command.matchAll(
    /(?:^|\s)([A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s'"]+)/gu,
  )) {
    const candidate = match[1];
    if (candidate !== undefined) targets.add(candidate);
  }
  return [...targets];
};

const isCompoundOrSubshell = (command: string): boolean =>
  /[\r\n;&|><`]/u.test(command) || /\$\(|\$\{/u.test(command);

const inspectOutboundRisk = (
  command: string,
): {
  readonly riskTags: ReadonlyArray<ShellRiskTag>;
  readonly outboundTargets: ReadonlyArray<string>;
} => {
  const outboundTargets = extractOutboundTargets(command);
  const tags = new Set<ShellRiskTag>();
  const normalized = command.trim().replace(/[ \t]+/gu, " ");
  if (isCompoundOrSubshell(command)) {
    tags.add("CompoundOrSubshell");
  }
  if (/^(?:npm|pnpm|yarn|cargo)\s+publish(?:\s|$)/iu.test(normalized)) {
    tags.add("PackagePublish");
    tags.add("OutboundWrite");
  } else if (
    /^git\s+(?:push|remote)(?:\s|$)/iu.test(normalized) ||
    /^gh\s+(?:pr\s+(?:create|merge)|release)(?:\s|$)/iu.test(normalized) ||
    /^(?:scp|rsync|sftp|ftp|twine\s+upload)(?:\s|$)/iu.test(normalized)
  ) {
    tags.add("OutboundWrite");
  } else if (/^(?:curl|wget)(?:\s|$)/iu.test(normalized)) {
    tags.add("NetworkTransfer");
    if (
      /(?:\s-(?:X|d|F|T)\s|\s--(?:request|data|data-raw|data-binary|form|upload-file|post-data|post-file)(?:=|\s)|\s--method=(?:POST|PUT|PATCH|DELETE))/iu.test(
        ` ${normalized}`,
      )
    ) {
      tags.add("OutboundWrite");
    }
  }
  if (tags.size === 0) {
    tags.add("FileMutationOrUnknown");
  }
  return { riskTags: [...tags], outboundTargets };
};

export const classifyShellCommand = (
  command: string,
  options: {
    readonly mode?: WorkspacePermissionMode;
    readonly rememberedPatterns?: ReadonlyArray<string>;
  } = {},
): ShellRiskClassification => {
  const mode = options.mode ?? "Ask";
  const normalized = command.trim();
  const normalizedPattern = normalizeShellRememberPattern(command);

  if (mode === "Plan") {
    return {
      decision: "Deny",
      riskTags: ["PrivilegeOrDestructive"],
      outboundTargets: extractOutboundTargets(normalized),
      normalizedPattern,
    };
  }

  if (isHardDenied(normalized)) {
    return {
      decision: "Deny",
      riskTags: ["PrivilegeOrDestructive"],
      outboundTargets: [],
      normalizedPattern: null,
    };
  }

  if (mode === "Bypass") {
    return {
      decision: "Allow",
      riskTags: isCompoundOrSubshell(normalized)
        ? ["CompoundOrSubshell"]
        : ["LocalBuildOrTest"],
      outboundTargets: extractOutboundTargets(normalized),
      normalizedPattern,
    };
  }

  if (/[\r\n]/u.test(normalized)) {
    return {
      decision: "RequireApproval",
      riskTags: ["CompoundOrSubshell"],
      outboundTargets: extractOutboundTargets(normalized),
      normalizedPattern: null,
    };
  }

  if (isSafeReadOnlyCommand(normalized)) {
    return {
      decision: "Allow",
      riskTags: ["ReadOnly"],
      outboundTargets: [],
      normalizedPattern,
    };
  }

  const isLocalBuildOrTest = isSafeLocalBuildOrTestCommand(normalized);

  if (
    normalizedPattern !== null &&
    options.rememberedPatterns?.some((pattern) =>
      matchesShellRememberPattern(normalizedPattern, pattern),
    ) === true
  ) {
    return {
      decision: "Allow",
      riskTags: isLocalBuildOrTest
        ? ["LocalBuildOrTest"]
        : inspectOutboundRisk(normalized).riskTags,
      outboundTargets: extractOutboundTargets(normalized),
      normalizedPattern,
    };
  }

  if (isLocalBuildOrTest) {
    return {
      decision: "RequireApproval",
      riskTags: ["LocalBuildOrTest"],
      outboundTargets: [],
      normalizedPattern,
    };
  }

  const risk = inspectOutboundRisk(normalized);
  return {
    decision: "RequireApproval",
    riskTags: risk.riskTags,
    outboundTargets: risk.outboundTargets,
    normalizedPattern,
  };
};
