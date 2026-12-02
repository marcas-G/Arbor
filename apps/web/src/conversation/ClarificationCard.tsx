import type { ClarificationRequestDto } from "@arbor/api-contracts";
import { useState } from "react";
import { answerWorkspaceClarification } from "../api/workspaceInteractions.js";
import { Button } from "../components/Button.js";

export function ClarificationCard({
  request,
  token,
  onAnswered,
}: {
  readonly request: ClarificationRequestDto;
  readonly token?: string | null;
  readonly onAnswered: (updated: ClarificationRequestDto) => void;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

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
    setSubmitting(true);
    try {
      const answers: Record<string, ReadonlyArray<string>> = {};
      for (const question of request.questions) {
        const chosen = [...(selected[question.id] ?? [])];
        const custom = (otherText[question.id] ?? "").trim();
        if (custom.length > 0) chosen.push(custom);
        answers[question.id] = chosen;
      }
      const updated = await answerWorkspaceClarification(
        request.workspaceId,
        request.requestId,
        answers,
        token,
      );
      if (updated !== null) {
        onAnswered(updated);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className="my-2 flex flex-col gap-3 rounded-md border border-solid border-primary/50 bg-card p-3.5 text-body"
      aria-label="Clarification Questions"
    >
      <header className="flex items-center justify-between gap-2">
        <strong className="text-foreground">
          需要确认以下细节 / Clarification Needed
        </strong>
        <span className="font-mono text-caption text-subtle">
          {request.questions.length} Q
        </span>
      </header>
      <div className="flex flex-col gap-3">
        {request.questions.map((question, idx) => {
          const chosen = selected[question.id] ?? [];
          return (
            <div
              key={question.id}
              className="flex flex-col gap-1.5 rounded border border-solid border-border/70 bg-surface-subtle/50 p-2.5"
            >
              <p className="m-0 font-medium text-foreground">
                {idx + 1}. {question.question}
                {question.multiSelect ? (
                  <span className="ml-1.5 font-mono text-caption text-subtle">
                    (multi-select)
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
                      className={`min-h-7 cursor-pointer rounded border border-solid px-2.5 py-1 text-left text-caption transition-colors ${
                        active
                          ? "border-primary bg-primary/15 font-semibold text-foreground"
                          : "border-border bg-card text-muted-foreground hover:border-primary/60"
                      }`}
                    >
                      {option.recommended ? "★ " : ""}
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <input
                type="text"
                placeholder="其他补充说明 / Other..."
                value={otherText[question.id] ?? ""}
                onChange={(e) =>
                  setOtherText((prev) => ({
                    ...prev,
                    [question.id]: e.target.value,
                  }))
                }
                className="mt-1 rounded border border-solid border-border bg-card px-2 py-1 text-caption text-foreground"
              />
            </div>
          );
        })}
      </div>
      <div className="flex justify-end">
        <Button
          type="button"
          variant="primary"
          disabled={submitting}
          onClick={() => void handleSubmit()}
        >
          {submitting ? "提交中…" : "提交回复 / Submit Answers"}
        </Button>
      </div>
    </section>
  );
}
