import type {
  WorkspaceCustomCommandDto,
  WorkspaceSkillSummaryDto,
} from "@arbor/api-contracts";

export interface ComposerCommandItem {
  readonly name: string;
  readonly kind: "builtin" | "skill" | "custom";
  readonly description: string;
}

export const COMPOSER_BUILTIN_COMMANDS: ReadonlyArray<ComposerCommandItem> = [
  {
    name: "compact",
    kind: "builtin",
    description: "压缩当前上下文并生成检查点（可附保留重点）",
  },
  {
    name: "clear",
    kind: "builtin",
    description: "开启全新根对话纪元（保留历史审计记录）",
  },
  {
    name: "plan",
    kind: "builtin",
    description: "切换当前工作区为 Plan（只读规划）模式",
  },
  {
    name: "ask",
    kind: "builtin",
    description: "切换当前工作区为 Ask（默认安全审批）模式",
  },
  {
    name: "bypass",
    kind: "builtin",
    description: "切换当前工作区为 Bypass（自动放行审批）模式",
  },
  {
    name: "status",
    kind: "builtin",
    description: "查看当前工作区已加载的规则、技能与自定义命令",
  },
  {
    name: "context",
    kind: "builtin",
    description: "查看当前上下文装载的 AGENTS.md、规则与技能列表",
  },
  {
    name: "init",
    kind: "builtin",
    description: "扫描仓库结构并起草项目根目录 AGENTS.md",
  },
  {
    name: "review",
    kind: "builtin",
    description: "对当前改动或指定范围执行只读代码审查",
  },
];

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
  [
    {
      name: "compact",
      kind: "builtin",
      description: "Compact current context and create a checkpoint",
    },
    {
      name: "clear",
      kind: "builtin",
      description: "Start a fresh root conversation epoch",
    },
    {
      name: "plan",
      kind: "builtin",
      description: "Switch workspace permission mode to Plan (read-only)",
    },
    {
      name: "ask",
      kind: "builtin",
      description: "Switch workspace permission mode to Ask (confirm writes)",
    },
    {
      name: "bypass",
      kind: "builtin",
      description: "Switch workspace permission mode to Bypass (auto-approve)",
    },
    {
      name: "status",
      kind: "builtin",
      description: "Show loaded workspace rules, skills, and commands",
    },
    {
      name: "context",
      kind: "builtin",
      description: "Inspect active AGENTS.md, rules, and skills",
    },
    {
      name: "init",
      kind: "builtin",
      description: "Scan repository structure and draft AGENTS.md",
    },
    {
      name: "review",
      kind: "builtin",
      description: "Run a structured read-only code review on current changes",
    },
  ];

export const buildComposerCommandCatalog = (
  skills: ReadonlyArray<WorkspaceSkillSummaryDto>,
  customCommands: ReadonlyArray<WorkspaceCustomCommandDto>,
  locale: "zh-CN" | "en" = "zh-CN",
): ReadonlyArray<ComposerCommandItem> => [
  ...(locale === "en"
    ? COMPOSER_BUILTIN_COMMANDS_EN
    : COMPOSER_BUILTIN_COMMANDS),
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
      if (token === "bypass") {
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
