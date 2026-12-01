import {
  normalizeShellRememberPattern,
  type WorkspacePermissionMode,
} from "@arbor/domain";

export { normalizeShellRememberPattern };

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

const safeArgument =
  "(?:-[A-Za-z0-9-]+|(?!(?:\\.{2})(?:/|$))[A-Za-z0-9_.-]+(?:/(?!\\.{2}(?:/|$))[A-Za-z0-9_.-]+)*)";
const simpleReadOnly = (name: string) =>
  new RegExp(`^${name}(?:[ \\t]+${safeArgument})*$`, "i");

const SAFE_READ_ONLY_COMMANDS: ReadonlyArray<RegExp> = [
  simpleReadOnly("pwd"),
  simpleReadOnly("ls"),
  simpleReadOnly("cat"),
  simpleReadOnly("head"),
  simpleReadOnly("tail"),
  simpleReadOnly("wc"),
  simpleReadOnly("stat"),
  simpleReadOnly("Get-ChildItem"),
  simpleReadOnly("Get-Content"),
  simpleReadOnly("Get-Item"),
  simpleReadOnly("Select-String"),
  simpleReadOnly("Test-Path"),
  /^echo(?: [A-Za-z0-9 .,!?:_-]+)?$/i,
  /^Write-Output(?: '[^'\r\n]*')?$/i,
  /^git status(?: --short)?$/i,
  /^command -[vV] [A-Za-z0-9._-]+$/i,
  /^Get-Command [A-Za-z0-9._-]+$/i,
  /^exit [0-9]{1,3}$/i,
  /^Get-ChildItem \| ForEach-Object \{ \$_\.LastWriteTime\.ToString\('yyyy-MM-dd HH:mm:ss\.fff'\) \}$/,
];

const SAFE_LOCAL_ARGUMENT =
  "(?:@[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+|-[A-Za-z0-9-]+(?:=[A-Za-z0-9_.:/@-]+)?|(?!(?:\\.{2})(?:/|$))[A-Za-z0-9_.:/@-]+)";
const localCmd = (pattern: string) =>
  new RegExp(`^${pattern}(?:[ \\t]+${SAFE_LOCAL_ARGUMENT})*$`);

const SAFE_LOCAL_BUILD_OR_TEST_COMMANDS: ReadonlyArray<RegExp> = [
  localCmd("git[ \\t]+(?:status|diff|log|show|rev-parse|ls-files|grep)"),
  localCmd(
    "(?:pnpm|npm|yarn)(?:[ \\t]+--filter[ \\t]+(?:@[A-Za-z0-9_.-]+/)?[A-Za-z0-9_.-]+)?[ \\t]+(?:test|build|typecheck|lint|check)",
  ),
  localCmd("(?:vitest|jest|pytest|tsc|biome|eslint|prettier)"),
  localCmd("cargo[ \\t]+(?:test|check|build|clippy)"),
  localCmd("go[ \\t]+(?:test|build|vet)"),
  localCmd("node[ \\t]+--test"),
];

const executableName = (value: string): string => {
  const basename = value.replaceAll("\\", "/").split("/").at(-1) ?? value;
  return basename.replace(/\.(?:exe|com|cmd|bat)$/i, "").toLowerCase();
};

const isHardDenied = (command: string): boolean => {
  const trimmed = command.trimStart();
  const headMatch = /^(?:'([^']+)'|"([^"]+)"|([^\s;&|<>$'"(){}]+))/.exec(
    trimmed,
  );
  if (headMatch === null) return false;
  const head = headMatch[1] ?? headMatch[2] ?? headMatch[3];
  if (head === undefined) return false;
  const name = executableName(head);
  if (
    [
      "sudo",
      "doas",
      "su",
      "runas",
      "pkexec",
      "shutdown",
      "reboot",
      "halt",
      "poweroff",
    ].includes(name) ||
    name === "mkfs" ||
    name.startsWith("mkfs.")
  ) {
    return true;
  }
  if (name !== "rm") return false;
  const argumentsText = trimmed.slice(headMatch[0].length).trim();
  if (
    argumentsText.length === 0 ||
    /[\r\n;&|<>$(){}]/.test(argumentsText) ||
    argumentsText.includes(String.fromCharCode(96))
  ) {
    return false;
  }
  const args = (argumentsText.match(/'[^']*'|"[^"]*"|[^\s]+/g) ?? []).map(
    (argument) => argument.replace(/^(['"])(.*)\1$/, "$2"),
  );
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
      (target) => target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target),
    )
  );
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

  if (!/[\r\n]/u.test(normalized) && isHardDenied(normalized)) {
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

  if (SAFE_READ_ONLY_COMMANDS.some((pattern) => pattern.test(normalized))) {
    return {
      decision: "Allow",
      riskTags: ["ReadOnly"],
      outboundTargets: [],
      normalizedPattern,
    };
  }

  if (
    SAFE_LOCAL_BUILD_OR_TEST_COMMANDS.some((pattern) =>
      pattern.test(normalized),
    )
  ) {
    return {
      decision: "Allow",
      riskTags: ["LocalBuildOrTest"],
      outboundTargets: [],
      normalizedPattern,
    };
  }

  if (
    normalizedPattern !== null &&
    options.rememberedPatterns?.includes(normalizedPattern)
  ) {
    return {
      decision: "Allow",
      riskTags: inspectOutboundRisk(normalized).riskTags,
      outboundTargets: extractOutboundTargets(normalized),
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
