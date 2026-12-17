/**
 * The conversation timeline is a server projection. Pages are retained only
 * in TanStack Query; the browser never manufactures a message or merges a
 * streaming preview over an authoritative turn.
 */
import type {
  ConversationResponseStatus,
  ConversationTurnTrace,
  HumanConversationSenderKind,
  TranscriptEntry,
  TranscriptRes,
} from "@arbor/api-contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { fetchView } from "../api/transport.js";
import { useSession } from "../session/SessionContext.js";

export interface ConversationMessage {
  readonly key: string;
  readonly role: "human" | "assistant";
  readonly messageId?: string | undefined;
  readonly body: string;
  readonly occurredAt: string;
  readonly responseStatus?: ConversationResponseStatus;
  readonly senderKind?: HumanConversationSenderKind | undefined;
  readonly senderLabel?: string | undefined;
  readonly trace?: ConversationTurnTrace;
  readonly verificationId?: string | undefined;
  readonly verificationVerdict?: "Pass" | "Fail" | "Unknown" | undefined;
  readonly verificationReworkCount?: number | undefined;
}

const toMessage = (
  entry: TranscriptEntry,
  seenCounts: Map<string, number>,
): ConversationMessage => {
  const uniqueKey = (baseKey: string): string => {
    const count = seenCounts.get(baseKey) ?? 0;
    seenCounts.set(baseKey, count + 1);
    return count === 0 ? baseKey : `${baseKey}#${String(count)}`;
  };

  if (entry.kind === "HumanConversationTurn" && "messageId" in entry) {
    return {
      key: uniqueKey(`h:${entry.messageId}`),
      role: "human",
      messageId: entry.messageId,
      body: entry.body,
      occurredAt: entry.occurredAt,
      ...(entry.responseStatus === undefined
        ? {}
        : { responseStatus: entry.responseStatus }),
      ...(entry.senderKind === undefined
        ? {}
        : { senderKind: entry.senderKind }),
      ...(entry.senderLabel === undefined
        ? {}
        : { senderLabel: entry.senderLabel }),
    };
  }
  if (entry.kind === "AssistantConversationTurn" && "executionId" in entry) {
    return {
      key: uniqueKey(
        `a:${entry.executionId}:${entry.messageId ?? ""}:${entry.occurredAt}`,
      ),
      role: "assistant",
      ...(entry.messageId === undefined ? {} : { messageId: entry.messageId }),
      ...(entry.trace === undefined ? {} : { trace: entry.trace }),
      ...(entry.verificationId === undefined
        ? {}
        : { verificationId: entry.verificationId }),
      ...(entry.verificationVerdict === undefined
        ? {}
        : { verificationVerdict: entry.verificationVerdict }),
      ...(entry.verificationReworkCount === undefined
        ? {}
        : { verificationReworkCount: entry.verificationReworkCount }),
      body: entry.body,
      occurredAt: entry.occurredAt,
    };
  }
  const legacy = entry as Extract<
    TranscriptEntry,
    { readonly summaryRef: string }
  >;
  return {
    key: uniqueKey(`x:${legacy.kind}:${legacy.summaryRef}:${legacy.at}`),
    role: "assistant",
    body: legacy.summaryRef,
    occurredAt: legacy.at,
  };
};

export const MAX_CONVERSATION_PAGES = 10;

export const conversationTranscriptQueryKey = (workspaceId: string) =>
  ["view", "transcript", "conversation", workspaceId] as const;

export const buildConversationTranscriptQueryOptions = (
  workspaceId: string,
  token: string | null,
  onUnauthenticated?:
    | ((problem: import("@arbor/api-contracts").Problem) => void)
    | undefined,
) => ({
  queryKey: conversationTranscriptQueryKey(workspaceId),
  initialPageParam: undefined as string | undefined,
  maxPages: MAX_CONVERSATION_PAGES,
  queryFn: ({
    pageParam,
    signal,
  }: {
    readonly pageParam: string | undefined;
    readonly signal: AbortSignal;
  }) =>
    fetchView(
      "transcript",
      {
        workspaceId: workspaceId as never,
        limit: 50,
        conversationOnly: true,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      },
      { token, signal, onUnauthenticated },
    ).then((outcome) => {
      if (!outcome.ok) {
        throw outcome.problem;
      }
      return outcome.dto as TranscriptRes;
    }),
  getNextPageParam: (page: TranscriptRes) => page.nextCursor,
});

/** Root-first pages return newest history. Reversing the loaded page sequence
 * produces one chronological list without locally changing any entry. */
export const useConversation = (workspaceId: string) => {
  const { token, reportUnauthenticated } = useSession();
  const transcript = useInfiniteQuery({
    ...buildConversationTranscriptQueryOptions(
      workspaceId,
      token,
      reportUnauthenticated,
    ),
    enabled: token !== null,
  });

  const messages = useMemo(() => {
    const seenCounts = new Map<string, number>();
    return [...(transcript.data?.pages ?? [])]
      .reverse()
      .flatMap((page) => page.entries)
      .map((entry) => toMessage(entry, seenCounts));
  }, [transcript.data]);

  return {
    messages,
    loadingHistory: transcript.isPending,
    historyError: transcript.isError ? transcript.error : null,
    olderFetching: transcript.isFetchingNextPage,
    loadOlder: transcript.hasNextPage
      ? () => {
          void transcript.fetchNextPage();
        }
      : undefined,
    retryHistory: () => {
      void transcript.refetch();
    },
  };
};
