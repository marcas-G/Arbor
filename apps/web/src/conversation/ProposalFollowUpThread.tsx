import type { Problem, TranscriptRes } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import {
  type FormEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useViewQuery } from "../api/useViewQuery.js";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { uuidv7 } from "../commands/uuid7.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { CommandInlineError } from "../problems/CommandInlineError.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { SessionContext } from "../session/SessionContext.js";

export interface ProposalFollowUpTurn {
  readonly humanMessageId: string;
  readonly questionText: string;
  readonly sentAt: string;
  readonly replyText: string | null;
  readonly repliedAt: string | null;
}

const SINGLE_TAG_RE = /^\s*\[待办提案追问\s*·\s*([^\]]+)\]/u;
const BATCH_TAG_RE = /^\s*\[待办提案批量调整\s*·\s*([^\]]+)\]/u;
const SINGLE_PREFIX_RE =
  /^\s*\[待办提案追问\s*·\s*[^\]]+\]\s*(?:关于提案「[^」]*」\(v\d+\)[：:]\s*)?(?:\r?\n)?/u;
const BATCH_PREFIX_RE =
  /^\s*\[待办提案批量调整\s*·\s*[^\]]+\]\s*(?:针对当前\s+\d+\s+条待审批提案[（(][^）)]*[）)][：:]\s*)?(?:\r?\n)?/u;
const FALLBACK_HEADER_LINE_RE =
  /^\s*\[待办提案(?:追问|批量调整)\s*·\s*[^\]]+\][^\n]*[：:]\s*\r?\n/u;
const FALLBACK_TAG_ONLY_RE =
  /^\s*\[待办提案(?:追问|批量调整)\s*·\s*[^\]]+\]\s*/u;

export function formatProposalFollowUpMessage(input: {
  readonly proposalId: string;
  readonly proposalName: string;
  readonly proposalRevision: number;
  readonly message: string;
}): string {
  const trimmed = input.message.trim();
  return `[待办提案追问 · ${input.proposalId}] 关于提案「${input.proposalName}」(v${input.proposalRevision})：\n${trimmed}`;
}

export function formatBatchProposalFollowUpMessage(input: {
  readonly proposals: ReadonlyArray<{
    readonly proposalId: string;
    readonly label?: string | undefined;
  }>;
  readonly message: string;
}): string {
  const trimmed = input.message.trim();
  const ids = input.proposals.map((p) => p.proposalId).join(",");
  const labels = input.proposals
    .map((p) => `${p.label?.trim() || p.proposalId}:${p.proposalId}`)
    .join("、");
  return `[待办提案批量调整 · ${ids}] 针对当前 ${input.proposals.length} 条待审批提案（${labels}）：\n${trimmed}`;
}

function matchesProposalFollowUpTag(body: string, proposalId: string): boolean {
  const single = SINGLE_TAG_RE.exec(body);
  if (single !== null) {
    return single[1]?.trim() === proposalId;
  }
  const batch = BATCH_TAG_RE.exec(body);
  if (batch !== null) {
    const ids = (batch[1] ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    return ids.includes(proposalId);
  }
  return false;
}

const SINGLE_NAME_RE = /关于提案「([^」]+)」/u;
const BATCH_COUNT_RE = /针对当前\s+(\d+)\s+条待审批提案/u;

export type ParsedProposalFollowUpHeader =
  | {
      readonly kind: "single";
      readonly proposalName: string | null;
      readonly promptText: string;
    }
  | {
      readonly kind: "batch";
      readonly count: number;
      readonly promptText: string;
    };

export function parseProposalFollowUpPrefix(
  body: string,
): ParsedProposalFollowUpHeader | null {
  if (SINGLE_TAG_RE.test(body)) {
    const promptText = stripProposalFollowUpPrefix(body);
    if (promptText.length === 0) return null;
    const nameMatch = SINGLE_NAME_RE.exec(body);
    const proposalName = nameMatch?.[1]?.trim() || null;
    return { kind: "single", proposalName, promptText };
  }
  const batchMatch = BATCH_TAG_RE.exec(body);
  if (batchMatch !== null) {
    const promptText = stripProposalFollowUpPrefix(body);
    if (promptText.length === 0) return null;
    const countMatch = BATCH_COUNT_RE.exec(body);
    const parsedCount =
      countMatch?.[1] !== undefined ? Number(countMatch[1]) : Number.NaN;
    const idCount = (batchMatch[1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0).length;
    return {
      kind: "batch",
      count:
        Number.isFinite(parsedCount) && parsedCount > 0
          ? parsedCount
          : Math.max(1, idCount),
      promptText,
    };
  }
  return null;
}

function stripProposalFollowUpPrefix(body: string): string {
  if (SINGLE_TAG_RE.test(body)) {
    const stripped = body.replace(SINGLE_PREFIX_RE, "");
    if (stripped !== body && !stripped.trimStart().startsWith("关于提案")) {
      return stripped.trim();
    }
  }
  if (BATCH_TAG_RE.test(body)) {
    const stripped = body.replace(BATCH_PREFIX_RE, "");
    if (stripped !== body && !stripped.trimStart().startsWith("针对当前")) {
      return stripped.trim();
    }
  }
  if (FALLBACK_HEADER_LINE_RE.test(body)) {
    return body.replace(FALLBACK_HEADER_LINE_RE, "").trim();
  }
  return body.replace(FALLBACK_TAG_ONLY_RE, "").trim();
}

export function extractProposalFollowUpTurns(
  transcript: TranscriptRes | undefined | null,
  proposalId: string,
): ReadonlyArray<ProposalFollowUpTurn> {
  const entries = transcript?.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }
  const turns: ProposalFollowUpTurn[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (
      entry === undefined ||
      entry.kind !== "HumanConversationTurn" ||
      !("messageId" in entry)
    ) {
      continue;
    }
    if (!matchesProposalFollowUpTag(entry.body, proposalId)) {
      continue;
    }

    let matchedReply: {
      readonly body: string;
      readonly occurredAt: string;
    } | null = null;

    // 1. Prefer an AssistantConversationTurn explicitly correlated by messageId.
    for (let j = i + 1; j < entries.length; j += 1) {
      const candidate = entries[j];
      if (
        candidate !== undefined &&
        candidate.kind === "AssistantConversationTurn" &&
        "executionId" in candidate &&
        candidate.messageId === entry.messageId
      ) {
        matchedReply = {
          body: candidate.body,
          occurredAt: candidate.occurredAt,
        };
        break;
      }
    }

    // 2. Otherwise pair with the next uncorrelated AssistantConversationTurn
    // before any subsequent HumanConversationTurn.
    if (matchedReply === null) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const candidate = entries[j];
        if (candidate === undefined) continue;
        if (candidate.kind === "HumanConversationTurn") {
          break;
        }
        if (
          candidate.kind === "AssistantConversationTurn" &&
          "executionId" in candidate &&
          candidate.messageId === undefined
        ) {
          matchedReply = {
            body: candidate.body,
            occurredAt: candidate.occurredAt,
          };
          break;
        }
      }
    }

    turns.push({
      humanMessageId: entry.messageId,
      questionText: stripProposalFollowUpPrefix(entry.body),
      sentAt: entry.occurredAt,
      replyText: matchedReply?.body ?? null,
      repliedAt: matchedReply?.occurredAt ?? null,
    });
  }
  return turns;
}

function TranscriptQueryBridge({
  workspaceId,
  onData,
}: {
  readonly workspaceId: string;
  readonly onData: (data: TranscriptRes | undefined) => void;
}) {
  const query = useViewQuery("transcript", {
    workspaceId: workspaceId as never,
    limit: 50,
  });
  useEffect(() => {
    onData(query.data);
  }, [onData, query.data]);
  return null;
}

interface PendingOptimisticQuestion {
  readonly humanMessageId: string;
  readonly questionText: string;
  readonly sentAt: string;
}

export interface ProposalFollowUpThreadProps {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly proposalId: string;
  readonly proposalRevision: number;
  readonly proposalName: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly transcript?: TranscriptRes | undefined;
  readonly onOpenConversation?: (() => void) | undefined;
  readonly onSent?: (() => void) | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly defaultOpen?: boolean | undefined;
}

const POLL_INTERVAL_MS = 2500;

export function ProposalFollowUpThread({
  projectId,
  workspaceId,
  proposalId,
  proposalRevision,
  proposalName,
  actor,
  token,
  transcript,
  onOpenConversation,
  onSent,
  onUnauthenticated,
  defaultOpen = true,
}: ProposalFollowUpThreadProps) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const session = useContext(SessionContext);
  const [open, setOpen] = useState(defaultOpen);
  const [queriedTranscript, setQueriedTranscript] = useState<
    TranscriptRes | undefined
  >(undefined);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pendingQuestions, setPendingQuestions] = useState<
    ReadonlyArray<PendingOptimisticQuestion>
  >([]);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string | null>(null);

  const pendingSubmitRef = useRef<{
    readonly commandId: string;
    readonly messageId: string;
    readonly rawText: string;
    readonly formattedBody: string;
  } | null>(null);

  const prevIdentityRef = useRef(`${workspaceId}:${proposalId}`);
  useEffect(() => {
    const nextIdentity = `${workspaceId}:${proposalId}`;
    if (prevIdentityRef.current === nextIdentity) return;
    prevIdentityRef.current = nextIdentity;
    setQueriedTranscript(undefined);
    setDraft("");
    setPendingQuestions([]);
    setProblem(null);
    setRejectionCode(null);
    setRejectionReason(null);
    pendingSubmitRef.current = null;
  }, [workspaceId, proposalId]);

  const handleQueriedTranscript = useCallback(
    (data: TranscriptRes | undefined) => {
      setQueriedTranscript(data);
    },
    [],
  );

  const shouldBridgeQuery =
    transcript === undefined &&
    queryClient !== undefined &&
    session !== null &&
    open;
  const effectiveTranscript = transcript ?? queriedTranscript;

  const transcriptTurns = useMemo(
    () => extractProposalFollowUpTurns(effectiveTranscript, proposalId),
    [effectiveTranscript, proposalId],
  );

  const mergedTurns = useMemo<ReadonlyArray<ProposalFollowUpTurn>>(() => {
    const seenIds = new Set(transcriptTurns.map((turn) => turn.humanMessageId));
    const optimisticOnly: ProposalFollowUpTurn[] = pendingQuestions
      .filter((item) => !seenIds.has(item.humanMessageId))
      .map((item) => ({
        humanMessageId: item.humanMessageId,
        questionText: item.questionText,
        sentAt: item.sentAt,
        replyText: null,
        repliedAt: null,
      }));
    return [...transcriptTurns, ...optimisticOnly];
  }, [transcriptTurns, pendingQuestions]);

  const awaitingReply = useMemo(
    () => mergedTurns.some((turn) => turn.replyText === null),
    [mergedTurns],
  );

  useEffect(() => {
    if (!awaitingReply || queryClient === undefined) return;
    const timer = window.setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: ["view", "transcript"] });
      void queryClient.invalidateQueries({ queryKey: ["view", "inbox-view"] });
    }, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [awaitingReply, queryClient]);

  const sendMessage = async (textOverride?: string): Promise<void> => {
    if (submitting) return;
    const rawText = (textOverride ?? draft).trim();
    if (rawText.length === 0) return;

    const existing =
      pendingSubmitRef.current?.rawText === rawText
        ? pendingSubmitRef.current
        : null;
    const step = existing ?? {
      commandId: newCommandId(),
      messageId: `msg_${uuidv7()}`,
      rawText,
      formattedBody: formatProposalFollowUpMessage({
        proposalId,
        proposalName,
        proposalRevision,
        message: rawText,
      }),
    };
    pendingSubmitRef.current = step;
    setSubmitting(true);
    setProblem(null);
    setRejectionCode(null);
    setRejectionReason(null);

    const optimistic: PendingOptimisticQuestion = {
      humanMessageId: step.messageId,
      questionText: rawText,
      sentAt: new Date().toISOString(),
    };
    setPendingQuestions((prev) =>
      prev.some((item) => item.humanMessageId === optimistic.humanMessageId)
        ? prev
        : [...prev, optimistic],
    );
    if (textOverride === undefined) {
      setDraft("");
    }

    const res = await submitCommand(
      buildEnvelope({
        commandType: "SubmitHumanMessage",
        commandId: step.commandId,
        projectId,
        actor,
        payload: {
          messageId: step.messageId,
          targetWorkspaceId: workspaceId,
          bodyRef: step.formattedBody,
        },
      }),
      token,
      onUnauthenticated ?? session?.reportUnauthenticated,
    );
    setSubmitting(false);

    if (!res.ok) {
      setPendingQuestions((prev) =>
        prev.filter((item) => item.humanMessageId !== step.messageId),
      );
      setDraft((prev) => (prev.trim().length === 0 ? rawText : prev));
      if (res.problem.category === "unauthenticated") {
        pendingSubmitRef.current = null;
        return;
      }
      if (res.problem.retryDisposition !== "retryable") {
        pendingSubmitRef.current = null;
      }
      setProblem(res.problem);
      return;
    }

    if (res.body.resolution !== "Committed") {
      setPendingQuestions((prev) =>
        prev.filter((item) => item.humanMessageId !== step.messageId),
      );
      setDraft((prev) => (prev.trim().length === 0 ? rawText : prev));
      pendingSubmitRef.current = null;
      setRejectionCode(res.body.rejection ?? "TerminalRejected");
      setRejectionReason(res.body.rejectionReason ?? null);
      return;
    }

    pendingSubmitRef.current = null;
    if (queryClient !== undefined) {
      void queryClient.invalidateQueries({ queryKey: ["view", "transcript"] });
      void queryClient.invalidateQueries({ queryKey: ["view", "inbox-view"] });
    }
    onSent?.();
  };

  const handleSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void sendMessage();
  };

  if (!open) {
    return (
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="secondary"
          aria-expanded={false}
          className="min-h-7 h-7 px-2.5 py-0 text-caption"
          onClick={() => setOpen(true)}
        >
          {t("studio.proposalFollowUpToggle")}
        </Button>
      </div>
    );
  }

  return (
    <section
      data-testid="proposal-followup-thread"
      className="flex flex-col gap-2.5 rounded-md border border-solid border-border/75 bg-surface-subtle/50 p-3"
    >
      {shouldBridgeQuery ? (
        <TranscriptQueryBridge
          workspaceId={workspaceId}
          onData={handleQueriedTranscript}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-sans text-caption font-semibold text-foreground">
          {t("studio.proposalFollowUpHeading")}
        </span>
        {onOpenConversation !== undefined ? (
          <Button
            type="button"
            variant="quiet"
            className="min-h-6 h-6 px-2 py-0 text-caption text-primary"
            onClick={onOpenConversation}
          >
            {t("studio.proposalFollowUpOpenConversation")}
          </Button>
        ) : null}
      </div>

      {mergedTurns.length > 0 ? (
        <div
          data-testid="proposal-followup-turns"
          className="flex flex-col gap-2"
        >
          {mergedTurns.map((turn) => (
            <div
              key={turn.humanMessageId}
              className="flex flex-col gap-1.5 rounded-md border border-solid border-border/65 bg-card px-2.5 py-2 text-caption"
            >
              <div className="flex items-start gap-1.5">
                <span className="shrink-0 font-semibold text-primary">
                  {t("studio.proposalFollowUpUserLabel")}:
                </span>
                <p className="m-0 whitespace-pre-wrap text-foreground">
                  {turn.questionText}
                </p>
              </div>
              {turn.replyText !== null ? (
                <div className="flex items-start gap-1.5 border-0 border-t border-solid border-border/50 pt-1.5">
                  <span className="shrink-0 font-semibold text-muted-foreground">
                    {t("studio.proposalFollowUpAgentLabel")}:
                  </span>
                  <MarkdownContent
                    content={turn.replyText}
                    className="min-w-0 flex-1 text-small leading-[1.65]"
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {awaitingReply ? (
        <p
          role="status"
          data-testid="proposal-followup-waiting"
          className="m-0 inline-flex items-center gap-2 text-caption text-muted-foreground"
        >
          <span
            aria-hidden="true"
            className="inline-block h-2 w-2 rounded-full bg-primary animate-pulse motion-reduce:animate-none"
          />
          <span>{t("studio.proposalFollowUpWaiting")}</span>
        </p>
      ) : null}

      <form className="flex flex-col gap-2" onSubmit={handleSubmit}>
        <Field
          control="textarea"
          hideLabel
          label={t("studio.proposalFollowUpLabel")}
          rows={2}
          disabled={submitting}
          placeholder={t("studio.proposalFollowUpPlaceholder")}
          value={draft}
          onChange={setDraft}
          onKeyDown={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              !submitting &&
              draft.trim().length > 0
            ) {
              event.preventDefault();
              void sendMessage();
            }
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption text-muted-foreground">
            {t("studio.proposalFollowUpShortcutHint")}
          </span>
          <Button
            type="submit"
            variant="secondary"
            disabled={submitting || draft.trim().length === 0}
            className="min-h-7 h-7 px-3 py-0 text-caption"
          >
            {submitting
              ? t("studio.proposalFollowUpSending")
              : t("studio.proposalFollowUpSend")}
          </Button>
        </div>
      </form>

      {rejectionCode === null ? null : (
        <CommandInlineError
          rejection={rejectionCode}
          rejectionReason={rejectionReason}
        />
      )}
      {problem === null ? null : (
        <ProblemCard
          problem={problem}
          onRetry={() => {
            const pending = pendingSubmitRef.current;
            if (pending !== null) {
              void sendMessage(pending.rawText);
            }
          }}
        />
      )}
    </section>
  );
}
