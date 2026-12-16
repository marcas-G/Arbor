const HARMLESS_STDERR_REDIRECTS = ["2>/dev/null", "2>&1"] as const;

export const SIMPLE_READ_ONLY_EXECUTABLES = new Set([
  "pwd",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "file",
  "which",
  "realpath",
  "dirname",
  "basename",
  "readlink",
  "uname",
  "true",
  "false",
  "jq",
  "find",
  "get-childitem",
  "get-content",
  "get-item",
  "select-string",
  "test-path",
]);

export const hasUnsafeSortFlag = (args: ReadonlyArray<string>): boolean => {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) {
      return true;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      if (arg.slice(1).includes("o")) return true;
    }
  }
  return false;
};

export const hasUnsafeUniqOutputFile = (
  args: ReadonlyArray<string>,
): boolean => {
  let positionalCount = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!afterDoubleDash) {
      if (arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (arg === "-f" || arg === "-s" || arg === "-w") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-") && arg !== "-") {
        continue;
      }
    }
    positionalCount += 1;
    if (positionalCount > 1) return true;
  }
  return false;
};

/** Split a strictly single-line command into unquoted single-`|` or `&&`
 * stages while rejecting all other compound operators (`||`, `;`, single `&`),
 * subshells, input redirections, and any output redirection other than
 * standalone `2>/dev/null` or `2>&1` tokens. */
export const splitSafeReadOnlyPipeline = (
  command: string,
): ReadonlyArray<string> | null => {
  const stages: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "$" || ch === "`") return null;
      if (ch === "\\") {
        if (i + 1 >= command.length) return null;
        const escaped = command[i + 1] as string;
        if (escaped === "$" || escaped === "`") return null;
        current += ch + escaped;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "`" ||
      ch === "$" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "<"
    ) {
      return null;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") return null;
      const trimmed = current.trim();
      if (trimmed.length === 0) return null;
      stages.push(trimmed);
      if (stages.length >= 16) return null;
      current = "";
      continue;
    }
    if (ch === "2" && command[i + 1] === ">") {
      const prev = i === 0 ? " " : (command[i - 1] as string);
      if (prev === " " || prev === "\t" || prev === "|") {
        const matched = HARMLESS_STDERR_REDIRECTS.find((redir) => {
          if (!command.startsWith(redir, i)) return false;
          const after = command[i + redir.length];
          return (
            after === undefined ||
            after === " " ||
            after === "\t" ||
            after === "|" ||
            (after === "&" && command[i + redir.length + 1] === "&")
          );
        });
        if (matched !== undefined) {
          i += matched.length - 1;
          current += " ";
          continue;
        }
      }
      return null;
    }
    if (ch === "&") {
      if (command[i + 1] === "&" && command[i + 2] !== "&") {
        const trimmed = current.trim();
        if (trimmed.length === 0) return null;
        stages.push(trimmed);
        if (stages.length >= 16) return null;
        current = "";
        i += 1;
        continue;
      }
      return null;
    }
    if (ch === ">") {
      return null;
    }
    current += ch;
  }
  if (quote !== null) return null;
  const trimmed = current.trim();
  if (trimmed.length === 0) return null;
  stages.push(trimmed);
  return stages;
};
