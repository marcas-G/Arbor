import type {
  WorkspaceCustomCommandDto,
  WorkspaceSkillSummaryDto,
} from "@arbor/api-contracts";
import { enMessages } from "../../i18n/locales/en/index.js";
import { zhCNMessages } from "../../i18n/locales/zh-CN/index.js";
import type { Locale, StudioMessages } from "../../i18n/types.js";

export interface ComposerCommandItem {
  readonly name: string;
  readonly kind: "builtin" | "skill" | "custom";
  readonly description: string;
}

const BUILTIN_COMMAND_SPECS: ReadonlyArray<{
  readonly name: string;
  readonly descKey: keyof StudioMessages;
}> = [
  { name: "compact", descKey: "slashDescCompact" },
  { name: "clear", descKey: "slashDescClear" },
  { name: "plan", descKey: "slashDescPlan" },
  { name: "ask", descKey: "slashDescAsk" },
  { name: "bypass", descKey: "slashDescAuto" },
  { name: "status", descKey: "slashDescSkills" },
  { name: "context", descKey: "slashDescContext" },
  { name: "init", descKey: "slashDescInit" },
  { name: "review", descKey: "slashDescReview" },
];

const buildBuiltinCommands = (
  studio: StudioMessages,
): ReadonlyArray<ComposerCommandItem> =>
  BUILTIN_COMMAND_SPECS.map((spec) => ({
    name: spec.name,
    kind: "builtin" as const,
    description: studio[spec.descKey],
  }));

export const COMPOSER_BUILTIN_COMMANDS: ReadonlyArray<ComposerCommandItem> =
  buildBuiltinCommands(zhCNMessages.studio);

export type ComposerCommandIntent =
  | { readonly kind: "plain"; readonly text: string }
  | {
      readonly kind: "session-action";
      readonly action: "compact" | "clear";
      readonly focusHint?: string;
    }
  | {
      readonly kind: "permission-mode";
      readonly mode: "Plan" | "Ask" | "Bypass";
    }
  | { readonly kind: "inspect"; readonly topic: "status" | "context" }
  | { readonly kind: "expanded"; readonly text: string };

export const COMPOSER_BUILTIN_COMMANDS_EN: ReadonlyArray<ComposerCommandItem> =
  buildBuiltinCommands(enMessages.studio);

const BUILTIN_COMMANDS_BY_LOCALE: Readonly<
  Record<Locale, ReadonlyArray<ComposerCommandItem>>
> = {
  "zh-CN": COMPOSER_BUILTIN_COMMANDS,
  en: COMPOSER_BUILTIN_COMMANDS_EN,
};

export const buildComposerCommandCatalog = (
  skills: ReadonlyArray<WorkspaceSkillSummaryDto>,
  customCommands: ReadonlyArray<WorkspaceCustomCommandDto>,
  locale: Locale = "zh-CN",
): ReadonlyArray<ComposerCommandItem> => [
  ...BUILTIN_COMMANDS_BY_LOCALE[locale],
  ...skills.map((skill) => ({
    name: skill.skillId,
    kind: "skill" as const,
    description: skill.description || skill.name,
  })),
  ...customCommands.map((cmd) => ({
    name: cmd.name,
    kind: "custom" as const,
    description: cmd.description,
  })),
];

export const parseComposerSlashInput = (
  raw: string,
  skills: ReadonlyArray<WorkspaceSkillSummaryDto>,
  customCommands: ReadonlyArray<WorkspaceCustomCommandDto>,
): ComposerCommandIntent => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) {
    return { kind: "plain", text: raw };
  }

  const skillSet = new Set(skills.map((s) => s.skillId.toLowerCase()));
  const customMap = new Map(
    customCommands.map((c) => [c.name.toLowerCase(), c]),
  );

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
          ? { kind: "session-action", action: "compact", focusHint: nextRest }
          : { kind: "session-action", action: "compact" };
      }
      if (token === "clear") {
        return { kind: "session-action", action: "clear" };
      }
      if (token === "plan") {
        return { kind: "permission-mode", mode: "Plan" };
      }
      if (token === "ask") {
        return { kind: "permission-mode", mode: "Ask" };
      }
      if (token === "bypass" || token === "auto") {
        return { kind: "permission-mode", mode: "Bypass" };
      }
      if (token === "status" || token === "context") {
        return { kind: "inspect", topic: token };
      }
      if (token === "init") {
        const base =
          "Inspect this repository's directory layout, build/test scripts, and architecture conventions, then draft a concise AGENTS.md at the workspace root.";
        return {
          kind: "expanded",
          text: nextRest.length > 0 ? `${base}\n\nFocus: ${nextRest}` : base,
        };
      }
      if (token === "review") {
        const base =
          "Perform a structured read-only code review (Critical / Major / Minor findings with file paths and line numbers) on the current workspace changes.";
        return {
          kind: "expanded",
          text: nextRest.length > 0 ? `${base}\n\nScope: ${nextRest}` : base,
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
    return { kind: "plain", text: raw };
  }

  const skillIds = tokens.filter((t) => skillSet.has(t));
  const expandedTemplates: string[] = [];
  for (const token of tokens) {
    const custom = customMap.get(token);
    if (custom !== undefined) {
      expandedTemplates.push(
        custom.template.includes("$ARGUMENTS")
          ? custom.template.replaceAll("$ARGUMENTS", rest)
          : rest.length > 0
            ? `${custom.template}\n\n${rest}`
            : custom.template,
      );
    }
  }
  const skillHeader =
    skillIds.length > 0
      ? `[Active Skills: ${skillIds.map((id) => `\`${id}\` (call \`load_skill\`)`).join(", ")}]`
      : "";
  const body =
    expandedTemplates.length > 0
      ? expandedTemplates.join("\n\n")
      : rest.length > 0
        ? rest
        : `Apply skill(s): ${skillIds.join(", ")}.`;
  return {
    kind: "expanded",
    text: [skillHeader, body].filter((s) => s.length > 0).join("\n\n"),
  };
};
