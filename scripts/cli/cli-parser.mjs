import { statSync } from "node:fs";
import { resolve } from "node:path";

export const EXIT_CODES = Object.freeze({
  SUCCESS: 0,
  RUNTIME_ERROR: 1,
  USAGE_ERROR: 2,
  ENV_NOT_READY: 3,
  CONFIG_INVALID: 4,
  CONTEXT_CONFLICT: 5,
});

const TOP_LEVEL_COMMANDS = new Set([
  "open",
  "start",
  "stop",
  "restart",
  "status",
  "logs",
  "doctor",
  "upgrade",
]);

const COMMAND_GROUPS = Object.freeze({
  sandbox: new Set(["status", "check", "setup"]),
  backup: new Set(["create", "verify", "restore", "list"]),
  config: new Set(["path", "show", "validate"]),
  models: new Set(["list", "test"]),
});

const LEGACY_COMMAND_ALIASES = Object.freeze({
  "check-environment": {
    group: "sandbox",
    verb: "check",
    replacement: "arbor sandbox check",
  },
  "install-environment": {
    group: "sandbox",
    verb: "setup",
    replacement: "arbor sandbox setup",
  },
  "reinstall-environment": {
    group: "sandbox",
    verb: "setup",
    force: true,
    replacement: "arbor sandbox setup --force",
  },
  "verify-backup": {
    group: "backup",
    verb: "verify",
    replacement: "arbor backup verify <dir>",
  },
  restore: {
    group: "backup",
    verb: "restore",
    replacement: "arbor backup restore <dir> --data-dir <new-dir>",
  },
});

const GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "--cd",
  "--project-root",
  "-p",
  "--port",
  "-c",
  "--config",
  "--data-dir",
  "--lang",
]);

const SUBCOMMAND_VALUE_FLAGS = new Set(["-n", "--lines", "--to", "--from"]);

const GLOBAL_BOOL_FLAGS = new Set([
  "--json",
  "-q",
  "--quiet",
  "-h",
  "--help",
  "-v",
  "--version",
]);

const SUBCOMMAND_BOOL_FLAGS = new Set([
  "--no-browser",
  "--no-open",
  "--foreground",
  "-f",
  "--follow",
  "--check",
  "--stop",
  "--force",
]);

const looksLikePath = (token, cwd) => {
  if (
    token === "." ||
    token === ".." ||
    token.startsWith("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.startsWith("~/") ||
    token.includes("/")
  ) {
    return true;
  }
  try {
    statSync(resolve(cwd, token));
    return true;
  } catch {
    return false;
  }
};

const splitInline = (token) => {
  if (!token.startsWith("--")) return { flag: token, inline: undefined };
  const eq = token.indexOf("=");
  if (eq < 0) return { flag: token, inline: undefined };
  return { flag: token.slice(0, eq), inline: token.slice(eq + 1) };
};

const parsePositiveInt = (raw, label) => {
  if (!/^\d+$/u.test(raw)) {
    return { ok: false, error: `${label} must be a positive integer` };
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    return { ok: false, error: `${label} must be a positive integer` };
  }
  return { ok: true, value };
};

const parsePort = (raw) => {
  if (!/^\d+$/u.test(raw)) {
    return { ok: false, error: "--port must be a valid TCP port (1-65535)" };
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > 65535) {
    return { ok: false, error: "--port must be a valid TCP port (1-65535)" };
  }
  return { ok: true, value: String(num) };
};

export const parseCliArgs = (argv = [], options = {}) => {
  const cwd = options.cwd ?? process.cwd();
  const flags = {
    cd: undefined,
    port: undefined,
    config: undefined,
    dataDir: undefined,
    lang: undefined,
    json: false,
    quiet: false,
    help: false,
    version: false,
    noBrowser: false,
    foreground: false,
    follow: false,
    lines: 50,
    check: false,
    stop: false,
    force: false,
    to: undefined,
    from: undefined,
  };
  const positionals = [];
  const deprecations = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== "string") continue;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }

    const { flag, inline } = splitInline(token);
    const readVal = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) return undefined;
      i += 1;
      return argv[i];
    };

    if (GLOBAL_BOOL_FLAGS.has(flag) || SUBCOMMAND_BOOL_FLAGS.has(flag)) {
      if (inline !== undefined) {
        return {
          ok: false,
          exitCode: EXIT_CODES.USAGE_ERROR,
          error: `Flag ${flag} does not accept a value`,
        };
      }
      if (flag === "--json") flags.json = true;
      else if (flag === "-q" || flag === "--quiet") flags.quiet = true;
      else if (flag === "-h" || flag === "--help") flags.help = true;
      else if (flag === "-v" || flag === "--version") flags.version = true;
      else if (flag === "--no-browser" || flag === "--no-open") {
        flags.noBrowser = true;
      } else if (flag === "--foreground") flags.foreground = true;
      else if (flag === "-f" || flag === "--follow") flags.follow = true;
      else if (flag === "--check") flags.check = true;
      else if (flag === "--stop") flags.stop = true;
      else if (flag === "--force") flags.force = true;
      continue;
    }

    if (GLOBAL_VALUE_FLAGS.has(flag) || SUBCOMMAND_VALUE_FLAGS.has(flag)) {
      const value = readVal();
      if (value === undefined || value.length === 0) {
        return {
          ok: false,
          exitCode: EXIT_CODES.USAGE_ERROR,
          error: `Flag ${flag} requires a value`,
        };
      }
      if (flag === "-C" || flag === "--cd" || flag === "--project-root") {
        flags.cd = value;
      } else if (flag === "-p" || flag === "--port") {
        const parsed = parsePort(value);
        if (!parsed.ok) {
          return {
            ok: false,
            exitCode: EXIT_CODES.USAGE_ERROR,
            error: parsed.error,
          };
        }
        flags.port = parsed.value;
      } else if (flag === "-c" || flag === "--config") {
        flags.config = value;
      } else if (flag === "--data-dir") {
        flags.dataDir = value;
      } else if (flag === "--lang") {
        flags.lang = value;
      } else if (flag === "-n" || flag === "--lines") {
        const parsed = parsePositiveInt(value, "--lines");
        if (!parsed.ok) {
          return {
            ok: false,
            exitCode: EXIT_CODES.USAGE_ERROR,
            error: parsed.error,
          };
        }
        flags.lines = parsed.value;
      } else if (flag === "--to") {
        flags.to = value;
      } else if (flag === "--from") {
        flags.from = value;
      }
      continue;
    }

    return {
      ok: false,
      exitCode: EXIT_CODES.USAGE_ERROR,
      error: `Unknown option: ${token}`,
    };
  }

  let command = "open";
  let subcommand;
  let args = [];
  let helpTopic = "root";
  let implicitOpen = false;

  if (positionals.length === 0) {
    command = "open";
    implicitOpen = true;
    helpTopic = "root";
  } else {
    const first = positionals[0];
    if (TOP_LEVEL_COMMANDS.has(first)) {
      command = first;
      args = positionals.slice(1);
      helpTopic = first;
    } else if (Object.hasOwn(COMMAND_GROUPS, first)) {
      command = first;
      helpTopic = first;
      const validVerbs = COMMAND_GROUPS[first];
      const second = positionals[1];
      if (second === undefined) {
        if (first === "backup" && flags.to !== undefined) {
          subcommand = "create";
          args = [flags.to];
          deprecations.push({
            legacy: "arbor backup --to <dir>",
            replacement: "arbor backup create <dir>",
          });
        } else if (flags.help) {
          subcommand = undefined;
        } else {
          return {
            ok: false,
            exitCode: EXIT_CODES.USAGE_ERROR,
            error: `Command '${first}' requires a subcommand (${[...validVerbs].join(" | ")})`,
            helpTopic: first,
          };
        }
      } else if (validVerbs.has(second)) {
        subcommand = second;
        args = positionals.slice(2);
      } else {
        return {
          ok: false,
          exitCode: EXIT_CODES.USAGE_ERROR,
          error: `Unknown subcommand '${second}' for '${first}' (expected: ${[...validVerbs].join(" | ")})`,
          helpTopic: first,
        };
      }
    } else if (Object.hasOwn(LEGACY_COMMAND_ALIASES, first)) {
      const alias = LEGACY_COMMAND_ALIASES[first];
      command = alias.group;
      subcommand = alias.verb;
      if (alias.force) flags.force = true;
      args = positionals.slice(1);
      helpTopic = alias.group;
      deprecations.push({
        legacy: `arbor ${first}`,
        replacement: alias.replacement,
      });
    } else if (looksLikePath(first, cwd)) {
      command = "open";
      implicitOpen = true;
      args = positionals;
      helpTopic = "root";
    } else if (flags.help) {
      helpTopic = "root";
    } else {
      return {
        ok: false,
        exitCode: EXIT_CODES.USAGE_ERROR,
        error: `Unknown command: ${first}`,
        helpTopic: "root",
      };
    }
  }

  // Resolve positional project path for open / start when -C/--cd/--project-root not given
  let projectPath = flags.cd;
  if ((command === "open" || command === "start") && args.length > 0) {
    projectPath = projectPath ?? args[0];
  }

  return {
    ok: true,
    command,
    subcommand,
    args,
    flags,
    projectPath,
    implicitOpen,
    helpTopic,
    deprecations,
  };
};
