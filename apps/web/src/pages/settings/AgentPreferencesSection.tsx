import { useEffect, useId, useRef, useState } from "react";
import {
  type AgentPreferencesDto,
  type AgentResponseLanguageMode,
  fetchAgentPreferences,
  MAX_GLOBAL_INSTRUCTIONS_CHARS,
  type UiLocalePreference,
  updateAgentPreferences,
} from "../../api/agentPreferences.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Textarea } from "../../components/ui/textarea.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";

export interface AgentPreferencesSectionProps {
  readonly token: string | null;
  readonly embedded?: boolean | undefined;
}

interface InlineFeedback {
  readonly tone: "saved" | "error";
  readonly message: string;
}

export function AgentPreferencesSection({
  token,
  embedded = false,
}: AgentPreferencesSectionProps) {
  const { locale, t } = useI18n();
  const languageGroupName = `${useId()}-agent-response-language`;
  const instructionsId = useId();
  const hintId = `${instructionsId}-hint`;
  const limitErrorId = `${instructionsId}-limit-error`;

  const [serverPrefs, setServerPrefs] = useState<AgentPreferencesDto | null>(
    null,
  );
  const [responseLanguage, setResponseLanguage] =
    useState<AgentResponseLanguageMode>("follow-ui");
  const [savedInstructions, setSavedInstructions] = useState("");
  const [draftInstructions, setDraftInstructions] = useState("");
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [languageFeedback, setLanguageFeedback] =
    useState<InlineFeedback | null>(null);
  const [instructionsFeedback, setInstructionsFeedback] =
    useState<InlineFeedback | null>(null);

  const dirtyInstructionsRef = useRef(false);
  const mountedRef = useRef(true);
  const languageRequestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    void fetchAgentPreferences(token, controller.signal).then((result) => {
      if (!mountedRef.current || controller.signal.aborted || !result.ok) {
        return;
      }
      setServerPrefs(result.data);
      setResponseLanguage(result.data.responseLanguage);
      setSavedInstructions(result.data.globalInstructions);
      if (!dirtyInstructionsRef.current) {
        setDraftInstructions(result.data.globalInstructions);
      }
    });
    return () => {
      controller.abort();
    };
  }, [token]);

  const effectiveLanguage: UiLocalePreference | null =
    responseLanguage === "follow-ui"
      ? serverPrefs !== null &&
        serverPrefs.responseLanguage === "follow-ui" &&
        serverPrefs.uiLocale === locale
        ? serverPrefs.effectiveLanguage
        : locale
      : responseLanguage === "follow-input"
        ? null
        : responseLanguage;

  const effectiveLanguageLabel =
    effectiveLanguage === "zh-CN"
      ? t("settings.agentPreferences.effectiveZhCN")
      : effectiveLanguage === "en"
        ? t("settings.agentPreferences.effectiveEn")
        : t("settings.agentPreferences.effectiveFollowInput");

  const modeOptions: ReadonlyArray<{
    readonly value: AgentResponseLanguageMode;
    readonly label: string;
  }> = [
    {
      value: "follow-ui",
      label: t("settings.agentPreferences.modeFollowUi"),
    },
    {
      value: "zh-CN",
      label: t("settings.agentPreferences.modeZhCN"),
    },
    {
      value: "en",
      label: t("settings.agentPreferences.modeEn"),
    },
    {
      value: "follow-input",
      label: t("settings.agentPreferences.modeFollowInput"),
    },
  ];

  const handleSelectLanguageMode = async (
    nextMode: AgentResponseLanguageMode,
  ): Promise<void> => {
    if (nextMode === responseLanguage) {
      return;
    }
    const previousMode = responseLanguage;
    const requestSeq = languageRequestSeqRef.current + 1;
    languageRequestSeqRef.current = requestSeq;

    setResponseLanguage(nextMode);
    setSavingLanguage(true);
    setLanguageFeedback(null);

    const result = await updateAgentPreferences(
      { responseLanguage: nextMode, uiLocale: locale },
      token,
    );
    if (!mountedRef.current || languageRequestSeqRef.current !== requestSeq) {
      return;
    }

    setSavingLanguage(false);
    if (result.ok) {
      setServerPrefs(result.data);
      setResponseLanguage(result.data.responseLanguage);
      setLanguageFeedback({
        tone: "saved",
        message: t("settings.agentPreferences.savedStatus"),
      });
    } else {
      setResponseLanguage(previousMode);
      setLanguageFeedback({
        tone: "error",
        message: t("settings.agentPreferences.saveError"),
      });
    }
  };

  const charCount = draftInstructions.length;
  const isOverLimit = charCount > MAX_GLOBAL_INSTRUCTIONS_CHARS;
  const isDirty = draftInstructions !== savedInstructions;
  const canSaveInstructions = isDirty && !isOverLimit && !savingInstructions;

  const handleSaveInstructions = async (): Promise<void> => {
    if (!canSaveInstructions) {
      return;
    }
    setSavingInstructions(true);
    setInstructionsFeedback(null);

    const result = await updateAgentPreferences(
      { globalInstructions: draftInstructions },
      token,
    );
    if (!mountedRef.current) {
      return;
    }

    setSavingInstructions(false);
    if (result.ok) {
      setServerPrefs(result.data);
      setSavedInstructions(result.data.globalInstructions);
      setDraftInstructions(result.data.globalInstructions);
      dirtyInstructionsRef.current = false;
      setInstructionsFeedback({
        tone: "saved",
        message: t("settings.agentPreferences.savedStatus"),
      });
    } else {
      setInstructionsFeedback({
        tone: "error",
        message: t("settings.agentPreferences.saveError"),
      });
    }
  };

  const handleClearInstructions = async (): Promise<void> => {
    if (savingInstructions || draftInstructions.length === 0) {
      return;
    }
    if (savedInstructions.length === 0) {
      setDraftInstructions("");
      dirtyInstructionsRef.current = false;
      setInstructionsFeedback(null);
      return;
    }

    setSavingInstructions(true);
    setInstructionsFeedback(null);

    const result = await updateAgentPreferences(
      { globalInstructions: "" },
      token,
    );
    if (!mountedRef.current) {
      return;
    }

    setSavingInstructions(false);
    if (result.ok) {
      setServerPrefs(result.data);
      setSavedInstructions(result.data.globalInstructions);
      setDraftInstructions(result.data.globalInstructions);
      dirtyInstructionsRef.current = false;
      setInstructionsFeedback({
        tone: "saved",
        message: t("settings.agentPreferences.clearedStatus"),
      });
    } else {
      setInstructionsFeedback({
        tone: "error",
        message: t("settings.agentPreferences.saveError"),
      });
    }
  };

  const describedBy = isOverLimit ? `${hintId} ${limitErrorId}` : hintId;

  return (
    <section
      aria-label={t("settings.agentPreferences.sectionAriaLabel")}
      data-testid="agent-preferences-section"
      className={cn(
        "w-full divide-y divide-border/55",
        !embedded && "rounded-lg border border-solid border-border/65 bg-card",
      )}
    >
      <div className="flex flex-col gap-3 px-4 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-sans text-small font-medium text-foreground">
              {t("settings.agentPreferences.responseLanguageTitle")}
            </span>
            <Badge
              tone={effectiveLanguage === null ? "muted" : "leaf"}
              data-testid="agent-effective-language-badge"
            >
              {t("settings.agentPreferences.activeBadge", {
                language: effectiveLanguageLabel,
              })}
            </Badge>
          </div>
          {savingLanguage ? (
            <span role="status" className="text-caption text-muted-foreground">
              {t("settings.agentPreferences.savingStatus")}
            </span>
          ) : languageFeedback !== null ? (
            <span
              role={languageFeedback.tone === "error" ? "alert" : "status"}
              className={cn(
                "text-caption",
                languageFeedback.tone === "error"
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {languageFeedback.message}
            </span>
          ) : null}
        </div>

        <div
          role="radiogroup"
          aria-label={t("settings.agentPreferences.responseLanguageAriaLabel")}
          className="inline-flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-md border border-solid border-border/55 bg-surface-subtle/80 p-0.5"
        >
          {modeOptions.map((option) => {
            const active = option.value === responseLanguage;
            return (
              <label
                key={option.value}
                className={cn(
                  "arbor-ui-ease inline-flex min-h-7 cursor-pointer items-center justify-center rounded-[calc(var(--arbor-radius-small)-1px)] px-3 py-1 font-sans text-caption whitespace-nowrap select-none has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring",
                  savingLanguage && "cursor-not-allowed opacity-50",
                  active
                    ? "bg-popover font-medium text-foreground shadow-card"
                    : "bg-transparent font-normal text-muted-foreground hover:text-foreground",
                )}
              >
                <input
                  type="radio"
                  name={languageGroupName}
                  value={option.value}
                  checked={active}
                  disabled={savingLanguage}
                  onChange={() => {
                    if (!active) {
                      void handleSelectLanguageMode(option.value);
                    }
                  }}
                  className="sr-only"
                />
                <span>{option.label}</span>
              </label>
            );
          })}
        </div>

        <p className="m-0 text-caption leading-relaxed text-muted-foreground">
          {t("settings.agentPreferences.responseLanguageHelper")}
        </p>
      </div>

      <div className="flex flex-col gap-2.5 px-4 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor={instructionsId}
            className="font-sans text-small font-medium text-foreground"
          >
            {t("settings.agentPreferences.globalInstructionsTitle")}
          </label>
          <span
            data-testid="agent-instructions-char-count"
            className={cn(
              "font-mono text-caption tabular-nums",
              isOverLimit
                ? "font-medium text-destructive"
                : "text-muted-foreground",
            )}
          >
            {t("settings.agentPreferences.charCount", {
              count: charCount,
              max: MAX_GLOBAL_INSTRUCTIONS_CHARS,
            })}
          </span>
        </div>

        <Textarea
          id={instructionsId}
          rows={4}
          value={draftInstructions}
          disabled={savingInstructions}
          placeholder={t(
            "settings.agentPreferences.globalInstructionsPlaceholder",
          )}
          aria-invalid={isOverLimit}
          aria-describedby={describedBy}
          onChange={(event) => {
            const nextValue = event.target.value;
            setDraftInstructions(nextValue);
            dirtyInstructionsRef.current = nextValue !== savedInstructions;
            setInstructionsFeedback(null);
          }}
          className={cn(
            "min-h-24 w-full",
            isOverLimit &&
              "border-destructive focus-visible:outline-destructive",
          )}
        />

        <p
          id={hintId}
          className="m-0 text-caption leading-relaxed text-muted-foreground"
        >
          {t("settings.agentPreferences.globalInstructionsHint")}
        </p>

        {isOverLimit ? (
          <p
            id={limitErrorId}
            role="alert"
            className="m-0 text-caption text-destructive"
          >
            {t("settings.agentPreferences.charLimitExceeded", {
              max: MAX_GLOBAL_INSTRUCTIONS_CHARS,
            })}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            variant={canSaveInstructions ? "primary" : "secondary"}
            loading={savingInstructions}
            disabled={!canSaveInstructions}
            onClick={() => {
              void handleSaveInstructions();
            }}
          >
            {t("settings.agentPreferences.saveButton")}
          </Button>
          {draftInstructions.length > 0 ? (
            <Button
              type="button"
              variant="quiet"
              disabled={savingInstructions}
              onClick={() => {
                void handleClearInstructions();
              }}
            >
              {t("settings.agentPreferences.clearButton")}
            </Button>
          ) : null}
          {instructionsFeedback !== null ? (
            <span
              role={instructionsFeedback.tone === "error" ? "alert" : "status"}
              className={cn(
                "text-caption",
                instructionsFeedback.tone === "error"
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {instructionsFeedback.message}
            </span>
          ) : null}
        </div>
      </div>
    </section>
  );
}
