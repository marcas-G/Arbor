import type { TranscriptRes, ViewRequestMap } from "@arbor/api-contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { fetchView, problemFromUnknown } from "../../api/transport.js";
import { Empty } from "../../components/Empty.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import { TranscriptView } from "../../views/TranscriptView.js";

type WorkspaceId = ViewRequestMap["transcript"]["workspaceId"];
const TRANSCRIPT_PAGE_SIZE = 20;
export function TranscriptTab({
  workspaceId,
}: {
  readonly workspaceId: WorkspaceId;
}) {
  const { t } = useI18n();
  const session = useSession();
  const query = useInfiniteQuery({
    queryKey: ["view", "transcript", "timeline", workspaceId],
    enabled: session.token !== null,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchView(
        "transcript",
        pageParam === undefined
          ? { workspaceId, limit: TRANSCRIPT_PAGE_SIZE }
          : { workspaceId, cursor: pageParam, limit: TRANSCRIPT_PAGE_SIZE },
        {
          token: session.token,
          signal,
          onUnauthenticated: session.reportUnauthenticated,
        },
      ).then((outcome) => {
        if (!outcome.ok) {
          throw outcome.problem;
        }
        return outcome.dto;
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
  if (query.isPending) {
    return <Empty>{t("views.loading")}</Empty>;
  }
  if (query.isError) {
    return <ProblemCard problem={problemFromUnknown(query.error)} />;
  }
  const pages = query.data.pages;
  const lastPage = pages[pages.length - 1];
  const res: TranscriptRes = {
    entries: pages.flatMap((page) => page.entries),
    nextCursor: query.hasNextPage ? lastPage?.nextCursor : undefined,
  };
  return (
    <TranscriptView
      res={res}
      isLoadingMore={query.isFetchingNextPage}
      onLoadMore={
        query.hasNextPage
          ? () => {
              void query.fetchNextPage();
            }
          : undefined
      }
    />
  );
}
