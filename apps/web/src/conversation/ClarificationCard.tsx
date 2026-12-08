import type { ClarificationRequestDto } from "@arbor/api-contracts";
import { useState } from "react";
import { answerWorkspaceClarification } from "../api/workspaceInteractions.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";

export function ClarificationCard({
  request,
  token,
  onAnswered,
}: {
  readonly request: ClarificationRequestDto;
  readonly token?: string | null;
  readonly onAnswered: (updated: ClarificationRequestDto) => void;
}) {
  const { locale, t } = useI18n();
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const toggleOption = (
    questionId: string,
    label: string,
    multiSelect: boolean,
  ): void => {
    setSelected((prev) => {
      const current = prev[questionId] ?? [];
      if (!multiSelect) {
        return { ...prev, [questionId]: [label] };
      }
      return {
        ...prev,
        [questionId]: current.includes(label)
          ? current.filter((item) => item !== label)
          : [...current, label],
      };
    });
  };

  const handleSubmit = async (): Promise<void> => {
    const answers: Record<string, ReadonlyArray<string>> = {};
    let hasMissingAnswer = false;
    for (const question of request.questions) {
      const chosen = [...(selected[question.id] ?? [])];
      const custom = (otherText[question.id] ?? "").trim();
      if (custom.length > 0) chosen.push(custom);
      if (chosen.length === 0) hasMissingAnswer = true;
      answers[question.id] = chosen;
    }
    if (hasMissingAnswer) {
      setSubmitError(
        locale === "en"
          ? "Please provide an answer for each question before submitting."
          : "请先为每道问题选择或填写答案后再提交。",
      );
      return;
    }
    setSubmitError(null);
    setSubmitting(true);
    try {
      const updated = await answerWorkspaceClarification(
        request.workspaceId,
        request.requestId,
        answers,
        token,
      );
      if (updated !== null) {
        onAnswered(updated);
      } else {
        setSubmitError(
          locale === "en"
            ? "Failed to submit clarification; please retry."
            : "提交澄清答复失败，请重试。",
        );
      }
    } catch {
      setSubmitError(
        locale === "en"
          ? "Failed to submit clarification; please retry."
          : "提交澄清答复失败，请重试。",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className="my-2 flex flex-col gap-3 rounded-xl border border-solid border-primary/40 bg-card p-4 text-body shadow-card"
      aria-label={t("studio.clarificationTitle")}
    >
      <header className="flex items-center justify-between gap-2">
        <strong className="font-sans text-small font-semibold text-foreground">
          {t("studio.clarificationTitle")}
        </strong>
        <span className="font-mono text-caption text-subtle tabular-nums">
          {request.questions.length}
        </span>
      </header>
      <div className="flex flex-col gap-3">
        {request.questions.map((question, idx) => {
          const chosen = selected[question.id] ?? [];
          return (
            <div
              key={question.id}
              className="flex flex-col gap-2 rounded-lg border border-solid border-border/70 bg-surface-subtle/50 p-3"
            >
              <p className="m-0 text-small font-medium text-foreground">
                {idx + 1}. {question.question}
                {question.multiSelect ? (
                  <span className="ml-1.5 font-sans text-caption font-normal text-subtle">
                    {t("studio.clarificationMultiSelect")}
                  </span>
                ) : null}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {question.options.map((option) => {
                  const active = chosen.includes(option.label);
                  return (
                    <button
                      key={option.label}
                      type="button"
                      onClick={() =>
                        toggleOption(
                          question.id,
                          option.label,
                          question.multiSelect,
                        )
                      }
                      className={`inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-solid px-2.5 py-1 text-left font-sans text-caption transition-colors ${
                        active
                          ? "border-primary bg-accent font-medium text-foreground"
                          : "border-border/80 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground"
                      }`}
                    >
                      {option.recommended ? (
                        <Icon
                          name="spark"
                          size={12}
                          className="shrink-0 text-primary"
                        />
                      ) : null}
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
              <input
                type="text"
                placeholder={t("studio.clarificationOtherPlaceholder")}
                value={otherText[question.id] ?? ""}
                onChange={(e) =>
                  setOtherText((prev) => ({
                    ...prev,
                    [question.id]: e.target.value,
                  }))
                }
                className="mt-0.5 rounded-lg border border-solid border-border/80 bg-card px-2.5 py-1.5 font-sans text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              />
            </div>
          );
        })}
      </div>
      {submitError !== null ? (
        <p role="alert" className="m-0 text-caption text-danger">
          {submitError}
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="button"
          variant="primary"
          disabled={submitting}
          onClick={() => void handleSubmit()}
        >
          {submitting
            ? t("studio.clarificationSubmitting")
            : t("studio.clarificationSubmit")}
        </Button>
      </div>
    </section>
  );
}
