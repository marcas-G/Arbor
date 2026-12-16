import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_DREAMING_GUARDRAIL_POLICY,
  type DreamingGuardrailPolicy,
} from "@arbor/domain";

export interface DreamingSettingsStore {
  readonly read: () => DreamingGuardrailPolicy;
  readonly save: (
    next: Partial<DreamingGuardrailPolicy>,
  ) => DreamingGuardrailPolicy;
}

const normalizePolicy = (
  raw: Partial<DreamingGuardrailPolicy> | undefined,
): DreamingGuardrailPolicy => {
  const enabled =
    typeof raw?.enabled === "boolean"
      ? raw.enabled
      : DEFAULT_DREAMING_GUARDRAIL_POLICY.enabled;
  const minIdleMinutes =
    typeof raw?.minIdleMinutes === "number" &&
    Number.isFinite(raw.minIdleMinutes) &&
    raw.minIdleMinutes >= 1 &&
    raw.minIdleMinutes <= 1440
      ? Math.round(raw.minIdleMinutes)
      : DEFAULT_DREAMING_GUARDRAIL_POLICY.minIdleMinutes;
  const maxDailyAutoRunsPerWorkspace =
    typeof raw?.maxDailyAutoRunsPerWorkspace === "number" &&
    Number.isFinite(raw.maxDailyAutoRunsPerWorkspace) &&
    raw.maxDailyAutoRunsPerWorkspace >= 0 &&
    raw.maxDailyAutoRunsPerWorkspace <= 24
      ? Math.round(raw.maxDailyAutoRunsPerWorkspace)
      : DEFAULT_DREAMING_GUARDRAIL_POLICY.maxDailyAutoRunsPerWorkspace;
  return {
    enabled,
    minIdleMinutes,
    maxDailyAutoRunsPerWorkspace,
  };
};

export const makeDreamingSettingsStore = (
  hostConfigDir: string,
): DreamingSettingsStore => {
  const filePath = join(hostConfigDir, "dreaming-policy.json");

  const read = (): DreamingGuardrailPolicy => {
    if (!existsSync(filePath)) return DEFAULT_DREAMING_GUARDRAIL_POLICY;
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<DreamingGuardrailPolicy>;
      return normalizePolicy(parsed);
    } catch {
      return DEFAULT_DREAMING_GUARDRAIL_POLICY;
    }
  };

  return {
    read,
    save: (next) => {
      const merged = normalizePolicy({ ...read(), ...next });
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp.${randomUUID()}`;
      writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, filePath);
      return merged;
    },
  };
};
