import type { ClarificationRequestDto } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { type FormEvent, useContext, useRef, useState } from "react";
import {
  answerWorkspaceClarification,
  dismissWorkspaceClarification,
} from "../api/workspaceInteractions.js";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { uuidv7 } from "../commands/uuid7.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { SessionContext } from "../session/SessionContext.js";

const CLARIFICATION_FOLLOWUP_PREFIX_RE =
  /^\s*(?:\[针对澄清问题\s*\(([^)]+)\)\s*的追问\]|\[Follow-up on clarification\s*\(([^)]+)\)\])\s*\r?\n?/u;

export function formatClarificationFollowUpMessage(
  requestId: string,
  text: string,
  prefixTemplate?: string,
): string {
  const header = prefixTemplate
    ? prefixTemplate.replace("{id}", requestId)
    : `[针对澄清问题 (${requestId}) 的追问]`;
  return `${header}\n${text.trim()}`;
}

export function parseClarificationFollowUpPrefix(raw: string): {
  readonly requestId: string;
  readonly promptText: string;
} | null {
  const match = CLARIFICATION_FOLLOWUP_PREFIX_RE.exec(raw);
  if (match === null) return null;
  const stripped = raw.slice(match[0].length).trim();
  if (stripped.length === 0) return null;
  return {
    requestId: (match[1] ?? match[2] ?? "").trim(),
    promptText: stripped,
  };
}

export function ClarificationCard({
  request,
  projectId,
  actor,
  token,
  embedded = false,
  collapsible = false,
  collapsed,
  defaultCollapsed,
  onToggleCollapsed,
  toggleTestId,
  onAnswered,
  onDismissed,
  onFollowUpSent,
}: {
  readonly request: ClarificationRequestDto;
  readonly projectId?: string | undefined;
  readonly actor?: string | undefined;
  readonly token?: string | null | undefined;
  readonly embedded?: boolean | undefined;
  readonly collapsible?: boolean | undefined;
  readonly collapsed?: boolean | undefined;
  readonly defaultCollapsed?: boolean | undefined;
  readonly onToggleCollapsed?: (() => void) | undefined;
  readonly toggleTestId?: string | undefined;
  readonly onAnswered: (updated: ClarificationRequestDto) => void;
  readonly onDismissed?:
    | ((updated: ClarificationRequestDto) => void)
    | undefined;
  readonly onFollowUpSent?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const [internalCollapsed, setInternalCollapsed] = useState(
    () => defaultCollapsed ?? false,
  );
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const canCollapse = collapsible && !embedded;
  const isCollapsed = canCollapse ? (collapsed ?? internalCollapsed) : false;
  const handleToggleCollapse = (): void => {
    if (!canCollapse) return;
    if (collapsed === undefined) {
      setInternalCollapsed((prev) => !prev);
    }
    onToggleCollapsed?.();
  };
  const answeredCount = request.questions.reduce((count, question) => {
    const hasSelected = (selected[question.id]?.length ?? 0) > 0;
    const hasCustom = (otherText[question.id] ?? "").trim().length > 0;
    return hasSelected || hasCustom ? count + 1 : count;
  }, 0);
  const firstQuestion = request.questions[0];

  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [followUpSent, setFollowUpSent] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const pendingFollowUpRef = useRef<{
    readonly commandId: string;
    readonly messageId: string;
    readonly rawText: string;
    readonly bodyRef: string;
  } | null>(null);

  const effectiveProjectId = projectId ?? session?.projectId ?? null;
  const effectiveActor = actor ?? session?.actor ?? "user:local";
  const effectiveToken = token ?? session?.token ?? undefined;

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
      setSubmitError(t("studio.clarificationMissingAnswer"));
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
        setSubmitError(t("studio.clarificationSubmitFailed"));
      }
    } catch {
      setSubmitError(t("studio.clarificationSubmitFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDismiss = async (): Promise<void> => {
    if (dismissing || submitting) return;
    setSubmitError(null);
    setDismissing(true);
    try {
      const updated = await dismissWorkspaceClarification(
        request.workspaceId,
        request.requestId,
        effectiveToken,
      );
      if (updated !== null) {
        if (onDismissed !== undefined) {
          onDismissed(updated);
        } else {
          onAnswered(updated);
        }
      } else {
        setSubmitError(t("studio.clarificationDismissFailed"));
      }
    } catch {
      setSubmitError(t("studio.clarificationDismissFailed"));
    } finally {
      setDismissing(false);
    }
  };

  const handleFollowUpSubmit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (sendingFollowUp || effectiveProjectId === null) return;
    const rawText = followUpText.trim();
    if (rawText.length === 0) return;

    const existing =
      pendingFollowUpRef.current?.rawText === rawText
        ? pendingFollowUpRef.current
        : null;
    const step = existing ?? {
      commandId: newCommandId(),
      messageId: `msg_${uuidv7()}`,
      rawText,
      bodyRef: formatClarificationFollowUpMessage(request.requestId, rawText),
    };
    pendingFollowUpRef.current = step;
    setSendingFollowUp(true);
    setFollowUpError(null);
    setFollowUpSent(false);

    const res = await submitCommand(
      buildEnvelope({
        commandType: "SubmitHumanMessage",
        commandId: step.commandId,
        projectId: effectiveProjectId,
        actor: effectiveActor,
        payload: {
          messageId: step.messageId,
          targetWorkspaceId: request.workspaceId,
          bodyRef: step.bodyRef,
        },
      }),
      effectiveToken,
      session?.reportUnauthenticated,
    );
    setSendingFollowUp(false);

    if (!res.ok) {
      if (
        res.problem.category === "unauthenticated" ||
        res.problem.retryDisposition !== "retryable"
      ) {
        pendingFollowUpRef.current = null;
      }
      setFollowUpError(
        res.problem.message || t("studio.clarificationFollowUpFailed"),
      );
      return;
    }

    if (res.body.resolution !== "Committed") {
      pendingFollowUpRef.current = null;
      setFollowUpError(
        res.body.rejectionReason ??
          res.body.rejection ??
          t("studio.clarificationFollowUpFailed"),
      );
      return;
    }

    pendingFollowUpRef.current = null;
    setFollowUpText("");
    setFollowUpSent(true);
    if (queryClient !== undefined) {
      void queryClient.invalidateQueries({ queryKey: ["view", "transcript"] });
    }
    onFollowUpSent?.();
  };

  const bodyContent = (
    <>
      <div
        className={
          embedded
            ? "flex flex-col divide-y divide-border/55"
            : canCollapse
              ? "flex flex-col gap-2.5"
              : "flex flex-col gap-3"
        }
      >
        {request.questions.map((question, idx) => {
          const chosen = selected[question.id] ?? [];
          return (
            <div
              key={question.id}
              className={
                embedded
                  ? "flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0"
                  : canCollapse
                    ? "flex flex-col gap-2 rounded-lg border border-solid border-border/70 bg-surface-subtle/50 p-2.5"
                    : "flex flex-col gap-2 rounded-lg border border-solid border-border/70 bg-surface-subtle/50 p-3"
              }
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
                      aria-pressed={active}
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

      {followUpOpen && effectiveProjectId !== null ? (
        <form
          data-testid="clarification-followup-form"
          className="flex flex-col gap-2 rounded-lg border border-solid border-border/75 bg-surface-subtle/50 p-3"
          onSubmit={(event) => {
            void handleFollowUpSubmit(event);
          }}
        >
          <Field
            control="textarea"
            rows={2}
            hideLabel
            label={t("studio.clarificationFollowUpLabel")}
            placeholder={t("studio.clarificationFollowUpPlaceholder")}
            disabled={sendingFollowUp}
            value={followUpText}
            onChange={(next) => {
              setFollowUpText(next);
              if (followUpError !== null) setFollowUpError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !sendingFollowUp) {
                event.preventDefault();
                setFollowUpOpen(false);
                return;
              }
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === "Enter" &&
                !event.nativeEvent.isComposing &&
                !sendingFollowUp &&
                followUpText.trim().length > 0
              ) {
                event.preventDefault();
                void handleFollowUpSubmit();
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="quiet"
              disabled={sendingFollowUp}
              className="min-h-7 h-7 px-2.5 py-0 text-caption"
              onClick={() => setFollowUpOpen(false)}
            >
              {t("governance.common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="secondary"
              disabled={sendingFollowUp || followUpText.trim().length === 0}
              className="min-h-7 h-7 px-3 py-0 text-caption"
            >
              {sendingFollowUp
                ? t("studio.clarificationFollowUpSending")
                : t("studio.clarificationFollowUpSend")}
            </Button>
          </div>
          {followUpError !== null ? (
            <p role="alert" className="m-0 text-caption text-danger">
              {followUpError}
            </p>
          ) : null}
        </form>
      ) : null}

      {followUpSent ? (
        <p
          role="status"
          data-testid="clarification-followup-sent"
          className="m-0 text-caption text-muted-foreground"
        >
          {t("studio.clarificationFollowUpSent")}
        </p>
      ) : null}

      {submitError !== null ? (
        <p role="alert" className="m-0 text-caption text-danger">
          {submitError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="quiet"
          disabled={submitting || dismissing || sendingFollowUp}
          onClick={() => void handleDismiss()}
        >
          {dismissing
            ? t("studio.clarificationDismissing")
            : t("studio.clarificationDismiss")}
        </Button>
        {effectiveProjectId !== null ? (
          <Button
            type="button"
            variant="secondary"
            disabled={submitting || dismissing || sendingFollowUp}
            aria-expanded={followUpOpen}
            onClick={() => {
              setFollowUpOpen((prev) => !prev);
              setFollowUpError(null);
            }}
          >
            {t("studio.clarificationAskFollowUp")}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="primary"
          disabled={submitting || dismissing}
          onClick={() => void handleSubmit()}
        >
          {submitting
            ? t("studio.clarificationSubmitting")
            : t("studio.clarificationSubmit")}
        </Button>
      </div>
    </>
  );

  return (
    <section
      className={
        embedded
          ? "flex flex-col gap-3 text-body"
          : canCollapse
            ? "my-1 overflow-clip rounded-xl border border-solid border-primary/40 bg-card text-body shadow-card"
            : "my-2 flex flex-col gap-3 rounded-xl border border-solid border-primary/40 bg-card p-4 text-body shadow-card"
      }
      aria-label={t("studio.clarificationTitle")}
    >
      {embedded ? null : canCollapse ? (
        <button
          type="button"
          data-testid={toggleTestId ?? "clarification-collapse-toggle"}
          aria-expanded={!isCollapsed}
          onClick={handleToggleCollapse}
          className={`sticky top-0 z-10 flex w-full cursor-pointer items-center justify-between gap-3 border-0 bg-[color-mix(in_srgb,var(--arbor-leaf-pale)_60%,var(--arbor-surface))] px-3.5 py-2 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--arbor-leaf-pale)_88%,var(--arbor-surface))] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring ${
            isCollapsed ? "" : "border-b border-solid border-primary/25"
          }`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full bg-primary motion-safe:animate-pulse"
            />
            <strong className="shrink-0 font-sans text-small font-semibold text-foreground">
              {t("studio.clarificationTitle")}
            </strong>
            <span className="shrink-0 rounded-full border border-solid border-primary/25 bg-card/85 px-2 py-0.5 font-mono text-caption text-accent-foreground tabular-nums">
              {t("studio.clarificationQuestionCount", {
                count: request.questions.length,
              })}
            </span>
            {isCollapsed && answeredCount > 0 ? (
              <span
                data-testid="clarification-answered-progress"
                className="shrink-0 rounded-full border border-solid border-primary/35 bg-accent px-2 py-0.5 font-mono text-caption font-medium text-accent-foreground tabular-nums"
              >
                {t("studio.clarificationAnsweredProgress", {
                  answered: answeredCount,
                  total: request.questions.length,
                })}
              </span>
            ) : null}
            {isCollapsed && firstQuestion !== undefined ? (
              <span className="min-w-0 flex-1 truncate font-sans text-caption text-muted-foreground">
                1. {firstQuestion.question}
              </span>
            ) : null}
          </span>
          <span className="shrink-0">
            {isCollapsed ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 font-sans text-caption font-medium text-primary-foreground shadow-xs">
                <span>{t("studio.clarificationExpandAnswer")}</span>
                <Icon name="chevron-up" size={12} className="shrink-0" />
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-md border border-solid border-primary/35 bg-card px-2.5 py-1 font-sans text-caption font-medium text-foreground shadow-xs">
                <span>{t("studio.conversationPendingCollapse")}</span>
                <Icon name="chevron-down" size={12} className="shrink-0" />
              </span>
            )}
          </span>
        </button>
      ) : (
        <header className="flex items-center justify-between gap-2">
          <strong className="font-sans text-small font-semibold text-foreground">
            {t("studio.clarificationTitle")}
          </strong>
          <span className="font-mono text-caption text-subtle tabular-nums">
            {request.questions.length}
          </span>
        </header>
      )}
      {isCollapsed ? null : canCollapse ? (
        <div className="flex flex-col gap-2.5 p-3">{bodyContent}</div>
      ) : (
        bodyContent
      )}
    </section>
  );
}
