import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type AgentPreferencesDto,
  type AgentResponseLanguageMode,
  MAX_GLOBAL_INSTRUCTIONS_CHARS,
  type UiLocalePreference,
  type UpsertAgentPreferencesInput,
} from "@arbor/api-contracts";

export type AgentPreferencesErrorCode =
  | "agent-preferences/invalid-input"
  | "agent-preferences/instructions-too-long";

export class AgentPreferencesValidationError extends Error {
  readonly code: AgentPreferencesErrorCode;

  constructor(code: AgentPreferencesErrorCode, message: string) {
    super(message);
    this.name = "AgentPreferencesValidationError";
    this.code = code;
  }
}

export const isAgentResponseLanguageMode = (
  value: unknown,
): value is AgentResponseLanguageMode =>
  value === "follow-ui" ||
  value === "zh-CN" ||
  value === "en" ||
  value === "follow-input";

export const isUiLocalePreference = (
  value: unknown,
): value is UiLocalePreference => value === "zh-CN" || value === "en";

export const resolveEffectiveLanguage = (
  responseLanguage: AgentResponseLanguageMode,
  uiLocale: UiLocalePreference,
): UiLocalePreference | null => {
  switch (responseLanguage) {
    case "zh-CN":
      return "zh-CN";
    case "en":
      return "en";
    case "follow-input":
      return null;
    case "follow-ui":
      return uiLocale;
  }
};

const DEFAULT_AGENT_PREFERENCES = (): AgentPreferencesDto => ({
  responseLanguage: "follow-ui",
  uiLocale: "zh-CN",
  effectiveLanguage: "zh-CN",
  globalInstructions: "",
  updatedAt: new Date(0).toISOString(),
});

const atomicWritePrivateJson = (filePath: string, payload: unknown): void => {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, filePath);
};

const parseAgentPreferencesJson = (content: string): AgentPreferencesDto => {
  try {
    const raw = JSON.parse(content) as Partial<AgentPreferencesDto>;
    const responseLanguage: AgentResponseLanguageMode =
      isAgentResponseLanguageMode(raw.responseLanguage)
        ? raw.responseLanguage
        : "follow-ui";
    const uiLocale: UiLocalePreference = isUiLocalePreference(raw.uiLocale)
      ? raw.uiLocale
      : "zh-CN";
    const trimmedInstructions =
      typeof raw.globalInstructions === "string"
        ? raw.globalInstructions.trim()
        : "";
    const globalInstructions =
      trimmedInstructions.length > MAX_GLOBAL_INSTRUCTIONS_CHARS
        ? trimmedInstructions.slice(0, MAX_GLOBAL_INSTRUCTIONS_CHARS)
        : trimmedInstructions;
    return {
      responseLanguage,
      uiLocale,
      effectiveLanguage: resolveEffectiveLanguage(responseLanguage, uiLocale),
      globalInstructions,
      updatedAt:
        typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0
          ? raw.updatedAt
          : new Date(0).toISOString(),
    };
  } catch {
    return DEFAULT_AGENT_PREFERENCES();
  }
};

export interface AgentPreferencesStore {
  readonly read: () => AgentPreferencesDto;
  readonly readPersisted: () => AgentPreferencesDto | undefined;
  readonly update: (input: UpsertAgentPreferencesInput) => AgentPreferencesDto;
}

export const makeAgentPreferencesStore = (
  hostDir: string,
): AgentPreferencesStore => {
  const filePath = join(hostDir, "agent-preferences.json");

  const readPersisted = (): AgentPreferencesDto | undefined => {
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return undefined;
      }
      return DEFAULT_AGENT_PREFERENCES();
    }
    return parseAgentPreferencesJson(content);
  };

  const read = (): AgentPreferencesDto =>
    readPersisted() ?? DEFAULT_AGENT_PREFERENCES();

  const update = (input: UpsertAgentPreferencesInput): AgentPreferencesDto => {
    if (
      input.responseLanguage !== undefined &&
      !isAgentResponseLanguageMode(input.responseLanguage)
    ) {
      throw new AgentPreferencesValidationError(
        "agent-preferences/invalid-input",
        "responseLanguage must be one of follow-ui, zh-CN, en, follow-input",
      );
    }
    if (input.uiLocale !== undefined && !isUiLocalePreference(input.uiLocale)) {
      throw new AgentPreferencesValidationError(
        "agent-preferences/invalid-input",
        "uiLocale must be zh-CN or en",
      );
    }
    if (
      input.globalInstructions !== undefined &&
      typeof input.globalInstructions !== "string"
    ) {
      throw new AgentPreferencesValidationError(
        "agent-preferences/invalid-input",
        "globalInstructions must be a string",
      );
    }

    const current = read();
    const responseLanguage = input.responseLanguage ?? current.responseLanguage;
    const uiLocale = input.uiLocale ?? current.uiLocale;
    const globalInstructions =
      input.globalInstructions !== undefined
        ? input.globalInstructions.trim()
        : current.globalInstructions;

    if (globalInstructions.length > MAX_GLOBAL_INSTRUCTIONS_CHARS) {
      throw new AgentPreferencesValidationError(
        "agent-preferences/instructions-too-long",
        `globalInstructions must not exceed ${MAX_GLOBAL_INSTRUCTIONS_CHARS} characters`,
      );
    }

    const next: AgentPreferencesDto = {
      responseLanguage,
      uiLocale,
      effectiveLanguage: resolveEffectiveLanguage(responseLanguage, uiLocale),
      globalInstructions,
      updatedAt: new Date().toISOString(),
    };
    atomicWritePrivateJson(filePath, next);
    return next;
  };

  return { read, readPersisted, update };
};
