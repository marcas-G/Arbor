import type { ViewRequestMap } from "@arbor/api-contracts";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { Route } from "../api/router.js";
import {
  fetchProjectDirectory,
  fetchView,
  problemFromUnknown,
} from "../api/transport.js";
import { Empty } from "../components/Empty.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { TranscriptTab } from "../pages/workspace/TranscriptTab.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { useSession } from "../session/SessionContext.js";

export function ProjectRouteContent({
  route,
  pageFor,
}: {
  readonly route: Route;
  readonly pageFor: (route: Route) => ReactNode;
}) {
  const { t } = useI18n();
  const session = useSession();
  const directory = useQuery({
    queryKey: ["project-directory"],
    queryFn: ({ signal }) =>
      fetchProjectDirectory({
        token: session.token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }).then((outcome) => {
        if (!outcome.ok) throw outcome.problem;
        return outcome;
      }),
    enabled: session.token !== null,
    staleTime: 0,
    refetchOnMount: "always",
  });

  const project =
    directory.data?.ok === true
      ? directory.data.dto.projects.find(
          (project) => project.projectId === route.projectId,
        )
      : undefined;
  // Work routes are proven by their exact WorkDetail {project, workspace,
  // work} response before WorkPage enables any workspace-scoped follow-up.
  const workspaceId = route.name === "workspace" ? route.workspaceId : null;
  const tree = useQuery({
    queryKey: ["view", "responsibility-tree", { projectId: route.projectId }],
    queryFn: ({ signal }) =>
      fetchView(
        "responsibility-tree",
        { projectId: route.projectId as never },
        {
          token: session.token,
          signal,
          onUnauthenticated: session.reportUnauthenticated,
        },
      ).then((outcome) => {
        if (!outcome.ok) throw outcome.problem;
        return outcome.dto;
      }),
    enabled:
      project !== undefined &&
      !directory.isPending &&
      !directory.isFetching &&
      workspaceId !== null,
    staleTime: 0,
    refetchOnMount: "always",
  });

  if (
    directory.isPending ||
    (directory.isFetching && directory.data === undefined)
  ) {
    return <Empty>{t("shell.route.confirmingProject")}</Empty>;
  }
  if (directory.isError && directory.data === undefined) {
    return <ProblemCard problem={problemFromUnknown(directory.error)} />;
  }
  if (directory.data === undefined) {
    return <Empty>{t("shell.route.directoryUnavailable")}</Empty>;
  }
  if (!project) {
    return <Empty>{t("shell.route.objectNotFound")}</Empty>;
  }
  if (workspaceId !== null) {
    if (tree.isPending || (tree.isFetching && tree.data === undefined)) {
      return <Empty>{t("shell.route.confirmingWorkspace")}</Empty>;
    }
    if (tree.isError && tree.data === undefined) {
      return <ProblemCard problem={problemFromUnknown(tree.error)} />;
    }
    if (tree.data === undefined) {
      return <Empty>{t("shell.route.confirmingWorkspace")}</Empty>;
    }
    if (!tree.data.nodes.some((node) => node.workspaceId === workspaceId)) {
      return <Empty>{t("shell.route.objectNotFound")}</Empty>;
    }
  }
  if (project.resourceSource?._tag === "ConversationOnly") {
    return (
      <section className="grid w-full content-start gap-ui-4">
        <h1>{t("views.conversationTab.readOnlyLabel")}</h1>
        <TranscriptTab
          workspaceId={
            (workspaceId ??
              project.rootWorkspaceId) as ViewRequestMap["transcript"]["workspaceId"]
          }
        />
      </section>
    );
  }
  return pageFor(route);
}
