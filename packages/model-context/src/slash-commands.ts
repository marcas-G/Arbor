/**
 * Batch 1 (#210): Deterministic slash-command parser & template expander.
 * Supports built-in session/mode commands, custom `.arbor/commands/*.md`
 * templates with `$ARGUMENTS`, and chained `/<skill-a> /<skill-b> <prompt>`
 * invocations.
 */

export type BuiltinSlashCommandName =
  | "compact"
  | "clear"
  | "plan"
  | "ask"
  | "bypass"
  | "status"
  | "context"
  | "init"
  | "review";

export interface SlashCommandCatalogEntry {
  readonly name: string;
  readonly kind: "builtin" | "skill" | "custom";
  readonly description: string;
  readonly template?: string;
}

export type ParsedSlashCommand =
  | { readonly _tag: "PlainMessage"; readonly text: string }
  | { readonly _tag: "Compact"; readonly focusHint?: string }
  | { readonly _tag: "Clear" }
  | {
      readonly _tag: "SwitchPermissionMode";
      readonly mode: "Plan" | "Ask" | "Bypass";
    }
  | { readonly _tag: "InspectStatus"; readonly topic: "status" | "context" }
  | {
      readonly _tag: "ExpandedPrompt";
      readonly commandNames: ReadonlyArray<string>;
      readonly pinnedSkillIds: ReadonlyArray<string>;
      readonly promptText: string;
    };

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<SlashCommandCatalogEntry> = [
  {
    name: "compact",
    kind: "builtin",
    description:
      "Compact conversation context into a durable checkpoint (optional focus hint).",
  },
  {
    name: "clear",
    kind: "builtin",
    description:
      "Start a fresh conversation epoch while preserving durable audit history.",
  },
  {
    name: "plan",
    kind: "builtin",
    description:
      "Switch current workspace permission mode to Plan (read-only).",
  },
  {
    name: "ask",
    kind: "builtin",
    description:
      "Switch current workspace permission mode to Ask (default safe approval).",
  },
  {
    name: "status",
    kind: "builtin",
    description:
      "Display current workspace mode, sandbox status, and active model.",
  },
  {
    name: "context",
    kind: "builtin",
    description:
      "Inspect loaded project instructions, skills, and context budget.",
  },
  {
    name: "init",
    kind: "builtin",
    description:
      "Inspect the repository and draft a tailored AGENTS.md project constitution.",
  },
  {
    name: "review",
    kind: "builtin",
    description:
      "Run a structured read-only code review over uncommitted changes or a target scope.",
  },
];

const INIT_PROMPT_TEMPLATE =
  "Inspect this repository's directory layout, package manifests, test scripts, and architectural conventions, then draft a concise, accurate AGENTS.md at the workspace root (or summarize recommended updates if AGENTS.md already exists).";

const REVIEW_PROMPT_TEMPLATE =
  "Perform a thorough, read-only code review focusing on correctness, edge cases, security boundaries, and test coverage. Organize findings by severity (Critical / Major / Minor) with exact file paths and line references.";

export const parseSlashCommandInput = (
  rawInput: string,
  catalog: {
    readonly skillIds?: ReadonlyArray<string>;
    readonly customCommands?: ReadonlyArray<{
      readonly name: string;
      readonly template: string;
    }>;
  } = {},
): ParsedSlashCommand => {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("/")) {
    return { _tag: "PlainMessage", text: rawInput };
  }

  const skillSet = new Set(catalog.skillIds ?? []);
  const customMap = new Map(
    (catalog.customCommands ?? []).map((cmd) => [cmd.name.toLowerCase(), cmd]),
  );

  // Consume one or more leading `/token` segments (enabling `/skill-a /skill-b prompt`).
  const tokens: string[] = [];
  let rest = trimmed;
  while (rest.startsWith("/")) {
    const match =
      /^\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})(?:\s+([\s\S]*))?$/u.exec(rest);
    if (match === null) break;
    const token = (match[1] ?? "").toLowerCase();
    const nextRest = (match[2] ?? "").trim();
    if (tokens.length === 0) {
      if (token === "compact") {
        return nextRest.length > 0
          ? { _tag: "Compact", focusHint: nextRest }
          : { _tag: "Compact" };
      }
      if (token === "clear") return { _tag: "Clear" };
      if (token === "plan") {
        return { _tag: "SwitchPermissionMode", mode: "Plan" };
      }
      if (token === "ask") {
        return { _tag: "SwitchPermissionMode", mode: "Ask" };
      }
      if (token === "bypass") {
        return { _tag: "SwitchPermissionMode", mode: "Bypass" };
      }
      if (token === "status" || token === "context") {
        return { _tag: "InspectStatus", topic: token };
      }
      if (token === "init") {
        return {
          _tag: "ExpandedPrompt",
          commandNames: ["init"],
          pinnedSkillIds: [],
          promptText:
            nextRest.length > 0
              ? `${INIT_PROMPT_TEMPLATE}\n\nAdditional focus: ${nextRest}`
              : INIT_PROMPT_TEMPLATE,
        };
      }
      if (token === "review") {
        return {
          _tag: "ExpandedPrompt",
          commandNames: ["review"],
          pinnedSkillIds: [],
          promptText:
            nextRest.length > 0
              ? `${REVIEW_PROMPT_TEMPLATE}\n\nTarget scope: ${nextRest}`
              : REVIEW_PROMPT_TEMPLATE,
        };
      }
    }

    if (skillSet.has(token) || customMap.has(token)) {
      tokens.push(token);
      rest = nextRest;
      continue;
    }
    break;
  }

  if (tokens.length === 0) {
    return { _tag: "PlainMessage", text: rawInput };
  }

  const pinnedSkillIds = tokens.filter((t) => skillSet.has(t));
  const customParts: string[] = [];
  for (const token of tokens) {
    const custom = customMap.get(token);
    if (custom !== undefined) {
      const expanded = custom.template.includes("$ARGUMENTS")
        ? custom.template.replaceAll("$ARGUMENTS", rest)
        : rest.length > 0
          ? `${custom.template}\n\n${rest}`
          : custom.template;
      customParts.push(expanded);
    }
  }

  const skillPrefix =
    pinnedSkillIds.length > 0
      ? `[Active Skills: ${pinnedSkillIds.map((id) => `\`${id}\` — load and follow via \`load_skill\``).join(", ")}]`
      : "";
  const body =
    customParts.length > 0
      ? customParts.join("\n\n")
      : rest.length > 0
        ? rest
        : `Apply the requested skill(s): ${pinnedSkillIds.join(", ")}.`;
  const promptText = [skillPrefix, body]
    .filter((p) => p.length > 0)
    .join("\n\n");

  return {
    _tag: "ExpandedPrompt",
    commandNames: tokens,
    pinnedSkillIds,
    promptText,
  };
};
