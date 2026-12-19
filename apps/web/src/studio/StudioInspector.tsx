import type { TreeViewNode } from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { extractProjectedPreviewPorts } from "../api/hostDevtools.js";
import { problemFromUnknown } from "../api/transport.js";
import { useViewQuery } from "../api/useViewQuery.js";
import { fetchWorkspaceDiff } from "../api/workspaceDiffVerify.js";
import { AcceptWorkOutcomeForm } from "../commands/forms/AcceptWorkOutcomeForm.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { uuidv7 } from "../commands/uuid7.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import { SegmentedControl } from "../components/SegmentedControl.js";
import { resolveEnumLabel, WORKSPACE_STATUS_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useSession } from "../session/SessionContext.js";
import type { ProjectedChangedFile } from "../views/diffModel.js";
import { LocalPreviewCard } from "../views/LocalPreviewCard.js";
import { WorkDiffReviewPanel } from "../views/WorkDiffReviewPanel.js";
import { WorkspaceCheckpointsPanel } from "../views/WorkspaceCheckpointsPanel.js";
import { WorkspaceFileBrowser } from "../views/WorkspaceFileBrowser.js";
import { WorkspaceGitPrPanel } from "../views/WorkspaceGitPrPanel.js";
import { WorkspaceTerminalPanel } from "../views/WorkspaceTerminalPanel.js";
import { type StudioInspectorTab, useStudio } from "./StudioContext.js";
import { StudioOverviewTab } from "./StudioOverviewTab.js";
import { deriveWorkspaceDotState, StudioStatusDot } from "./StudioStatusDot.js";
import { WorkspaceMemoryPanel } from "./WorkspaceMemoryPanel.js";
import { WorkspaceMergeToParentCard } from "./WorkspaceMergeToParentCard.js";
import { WorkspaceVerifyPanel } from "./WorkspaceVerifyPanel.js";

export type { StudioInspectorTab } from "./StudioContext.js";

const VALID_INSPECTOR_TABS: ReadonlySet<string> = new Set<StudioInspectorTab>([
  "diff",
  "verify",
  "checkpoints",
  "git",
  "files",
  "memory",
  "terminal",
  "responsibility",
  "preview",
]);

export function StudioInspector({
  projectId,
  node,
  nodes,
  controlledTab,
  onTabChange,
  onClose,
  inSheet = false,
}: {
  readonly projectId: string;
  readonly node: TreeViewNode | undefined;
  readonly nodes?: ReadonlyArray<TreeViewNode> | undefined;
  readonly controlledTab?: StudioInspectorTab | undefined;
  readonly onTabChange?: ((next: StudioInspectorTab) => void) | undefined;
  readonly onClose: () => void;
  readonly inSheet?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { actor, token, reportUnauthenticated } = useSession();
  const studio = useStudio();
  const queryClient = useQueryClient();
  const [localTab, setLocalTab] = useState<StudioInspectorTab>("diff");
  const tab =
    controlledTab ?? (studio.hasProvider ? studio.inspectorTab : localTab);
  const setTab =
    onTabChange ?? (studio.hasProvider ? studio.setInspectorTab : setLocalTab);
  const [acceptOpenForKey, setAcceptOpenForKey] = useState<string | null>(null);

  const currentWorkspaceId = node?.workspaceId;
  useEffect(() => {
    const onSelectTab = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          readonly workspaceId?: unknown;
          readonly tab?: unknown;
        }>
      ).detail;
      if (
        detail === undefined ||
        detail === null ||
        typeof detail.tab !== "string" ||
        !VALID_INSPECTOR_TABS.has(detail.tab)
      ) {
        return;
      }
      if (
        typeof detail.workspaceId === "string" &&
        detail.workspaceId.length > 0 &&
        currentWorkspaceId !== undefined &&
        detail.workspaceId !== currentWorkspaceId
      ) {
        return;
      }
      setTab(detail.tab as StudioInspectorTab);
    };
    window.addEventListener("arbor:inspector-tab", onSelectTab);
    return () => window.removeEventListener("arbor:inspector-tab", onSelectTab);
  }, [currentWorkspaceId, setTab]);
  const [diffSentNoticeForWorkspace, setDiffSentNoticeForWorkspace] = useState<
    string | null
  >(null);
  const diffSendResolverRef = useRef<((committed: boolean) => void) | null>(
    null,
  );

  const workspaceId = node?.workspaceId ?? null;
  const currentWorkId = node?.currentWork?.workId ?? null;
  const isExecuting = Boolean(
    node?.isExecuting || node?.currentWork?.activeExecution != null,
  );
  const parentWorkspaceName =
    node?.parentWorkspaceId != null && nodes !== undefined
      ? nodes.find(
          (candidate) => candidate.workspaceId === node.parentWorkspaceId,
        )?.name
      : undefined;
  const rootWorkspaceId = nodes?.find(
    (candidate) => candidate.parentWorkspaceId === null,
  )?.workspaceId;

  const diffSendToChat = useCommandSubmission({
    actor: actor ?? "",
    token: token ?? undefined,
    onSubmitted: (receipt) => {
      const committed = receipt.resolution === "Committed";
      if (committed && workspaceId !== null) {
        setDiffSentNoticeForWorkspace(workspaceId);
      }
      diffSendResolverRef.current?.(committed);
      diffSendResolverRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ["view"] });
    },
    onReleasePending: () => {
      diffSendResolverRef.current?.(false);
      diffSendResolverRef.current = null;
    },
  });

  const hasPreviewPorts =
    node !== undefined && extractProjectedPreviewPorts(node).length > 0;
  const activeTab: StudioInspectorTab =
    tab === "preview" && !hasPreviewPorts ? "diff" : tab;

  const childDiffQuery = useQuery<ReadonlyArray<ProjectedChangedFile>>({
    queryKey: ["workspace-diff", workspaceId ?? ""],
    enabled:
      token !== null &&
      workspaceId !== null &&
      node?.parentWorkspaceId !== null &&
      activeTab === "diff",
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchWorkspaceDiff(
        workspaceId ?? "",
        token,
        signal,
        reportUnauthenticated,
      ).then((res) =>
        res.files.map((entry) => ({
          path: entry.path,
          ...(entry.previousPath !== undefined
            ? { oldPath: entry.previousPath }
            : {}),
          status: entry.status,
          ...(entry.unifiedDiff.length > 0 ? { patch: entry.unifiedDiff } : {}),
        })),
      ),
  });

  const detail = useViewQuery(
    "workspace-detail",
    workspaceId !== null && activeTab === "responsibility"
      ? { workspaceId: workspaceId as never }
      : null,
  );

  const verification = useViewQuery(
    "verification",
    currentWorkId !== null && activeTab === "verify"
      ? { workId: currentWorkId as never }
      : null,
  );

  const canAccept =
    node?.currentWork?.workId !== undefined &&
    verification.data?.verificationId !== undefined &&
    verification.data.targetWorkRevision === node.currentWork.revision &&
    verification.data.verdict === "Pass" &&
    verification.data.acceptance === undefined;

  const workDetail = useViewQuery(
    "work-detail",
    workspaceId !== null &&
      currentWorkId !== null &&
      activeTab === "verify" &&
      canAccept
      ? {
          projectId: projectId as never,
          workspaceId: workspaceId as never,
          workId: currentWorkId as never,
        }
      : null,
  );

  const canSendDiffToChat =
    node !== undefined &&
    node.status !== "retired" &&
    actor !== null &&
    token !== null;

  const handleSendDiffToChat = canSendDiffToChat
    ? async (formattedGuidance: string): Promise<boolean> => {
        setDiffSentNoticeForWorkspace(null);
        return await new Promise<boolean>((resolve) => {
          diffSendResolverRef.current?.(false);
          diffSendResolverRef.current = resolve;
          void diffSendToChat.submit("SubmitHumanMessage", projectId, {
            messageId: `msg_${uuidv7()}`,
            targetWorkspaceId: node.workspaceId,
            bodyRef: formattedGuidance,
          });
        });
      }
    : undefined;

  const fillHeightTab = activeTab === "files" || activeTab === "terminal";

  return (
    <aside
      aria-label={t("studio.inspectorLabel")}
      data-testid="studio-inspector"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col text-foreground",
        inSheet
          ? "bg-transparent"
          : "border-0 border-l border-solid border-border/60 bg-rail",
      )}
    >
      <header
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border-0 border-b border-solid border-border/60",
          inSheet ? "px-3.5 py-2" : "min-h-10 px-3 py-1",
        )}
      >
        <div className="arbor-thin-scroll min-w-0 flex-1 overflow-x-auto">
          <SegmentedControl
            ariaLabel={t("studio.inspectorTabsAria")}
            size="sm"
            value={activeTab}
            onChange={setTab}
            options={[
              { value: "diff", label: t("studio.inspectorTabDiff") },
              { value: "verify", label: t("studio.inspectorTabVerify") },
              {
                value: "checkpoints",
                label: t("studio.inspectorTabCheckpoints"),
              },
              { value: "git", label: t("studio.inspectorTabGit") },
              { value: "files", label: t("studio.inspectorTabFiles") },
              { value: "memory", label: t("studio.inspectorTabMemory") },
              { value: "terminal", label: t("studio.inspectorTabTerminal") },
              {
                value: "responsibility",
                label: t("studio.inspectorTabResponsibility"),
              },
              ...(hasPreviewPorts
                ? [
                    {
                      value: "preview" as const,
                      label: t("studio.inspectorTabPreview"),
                    },
                  ]
                : []),
            ]}
          />
        </div>
        {inSheet ? null : (
          <button
            type="button"
            aria-label={t("studio.inspectorClose")}
            title={t("studio.inspectorClose")}
            onClick={onClose}
            className="arbor-ui-ease grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-subtle hover:bg-rail-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Icon name="close" size={13} />
          </button>
        )}
      </header>

      {node === undefined ? (
        <div className="p-4">
          <Empty>{t("views.workbench.selectWorkspaceHint")}</Empty>
        </div>
      ) : (
        <div
          className={cn(
            "arbor-thin-scroll flex min-h-0 flex-1 flex-col gap-3 p-3.5",
            fillHeightTab ? "overflow-hidden" : "overflow-y-auto",
          )}
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 pb-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <StudioStatusDot
                state={deriveWorkspaceDotState({
                  status: node.status,
                  currentWorkStatus: node.currentWork?.status,
                  activeExecutionPresent: isExecuting,
                  waitingExternal: Boolean(node.waitingExternal),
                  actionRequired: node.subtreeAttention.actionRequired,
                  attention: node.subtreeAttention.attention,
                })}
              />
              <strong className="truncate font-sans text-small font-semibold text-foreground">
                {node.name}
              </strong>
              <span className="text-border-strong" aria-hidden="true">
                ·
              </span>
              <span className="shrink-0 font-sans text-caption text-muted-foreground">
                {isExecuting
                  ? t("studio.railRunning")
                  : node.waitingExternal === true
                    ? t("studio.waitingExternalStatus")
                    : node.status === "retired"
                      ? resolveEnumLabel(WORKSPACE_STATUS_MAP, "retired", t)
                          .label
                      : t("studio.workspaceReadyStatus")}
              </span>
            </div>
          </div>

          {activeTab === "diff" ? (
            <div className="flex flex-col gap-3">
              {node.parentWorkspaceId !== null ? (
                <WorkspaceMergeToParentCard
                  key={node.workspaceId}
                  workspaceId={node.workspaceId}
                  parentWorkspaceName={parentWorkspaceName}
                  changedFileCount={childDiffQuery.data?.length}
                  disabled={node.status === "retired"}
                />
              ) : null}
              <WorkDiffReviewPanel
                workspaceId={node.workspaceId}
                hideVerifierColumn
                onSendToChat={handleSendDiffToChat}
                sendingToChat={diffSendToChat.state.phase === "submitting"}
                sentNotice={
                  diffSentNoticeForWorkspace === node.workspaceId
                    ? t("studio.diffCommentsSentToChat")
                    : null
                }
                sendFeedback={
                  diffSendToChat.state.problem !== null ||
                  diffSendToChat.state.rejection !== null ||
                  diffSendToChat.state.abandonedNotice !== null ? (
                    <FormFeedback
                      state={diffSendToChat.state}
                      onRetry={() => void diffSendToChat.retryPending()}
                      onAbandon={() =>
                        diffSendToChat.abandonAndUnlock(() => {
                          void queryClient.invalidateQueries({
                            queryKey: ["view"],
                          });
                        })
                      }
                    />
                  ) : undefined
                }
                compact
              />
            </div>
          ) : activeTab === "verify" ? (
            <div className="flex flex-col gap-3">
              <WorkspaceVerifyPanel
                key={node.workspaceId}
                workspaceId={node.workspaceId}
                disabled={node.status === "retired"}
              />
              {canAccept &&
              node.currentWork?.workId !== undefined &&
              verification.data?.verificationId !== undefined ? (
                <div className="rounded-md border border-solid border-primary/35 bg-card p-3 shadow-card">
                  {acceptOpenForKey ===
                  `${node.workspaceId}:${node.currentWork.workId}:${verification.data.verificationId}` ? (
                    <AcceptWorkOutcomeForm
                      key={`${node.workspaceId}:${node.currentWork.workId}:${verification.data.verificationId}`}
                      actor={actor ?? ""}
                      token={token ?? undefined}
                      projectId={projectId}
                      workId={node.currentWork.workId}
                      targetWorkRevision={node.currentWork.revision}
                      verificationId={verification.data.verificationId}
                      work={workDetail.data}
                      verification={verification.data}
                      onSubmitted={() => {
                        setAcceptOpenForKey(null);
                        void queryClient.invalidateQueries({
                          queryKey: ["view"],
                        });
                      }}
                    />
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-caption text-muted-foreground">
                        {t("views.workProgress.waitAcceptance.explanation")}
                      </span>
                      <Button
                        variant="primary"
                        className="shrink-0"
                        onClick={() =>
                          setAcceptOpenForKey(
                            `${node.workspaceId}:${node.currentWork?.workId ?? ""}:${verification.data?.verificationId ?? ""}`,
                          )
                        }
                      >
                        {t("studio.inspectorAcceptCta")}
                      </Button>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          ) : activeTab === "checkpoints" ? (
            <WorkspaceCheckpointsPanel
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              disabled={node.status === "retired"}
              isExecuting={isExecuting}
            />
          ) : activeTab === "git" ? (
            <WorkspaceGitPrPanel
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              disabled={node.status === "retired"}
            />
          ) : activeTab === "files" ? (
            <WorkspaceFileBrowser
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              disabled={node.status === "retired"}
              isChildWorkspace={node.parentWorkspaceId !== null}
              compact
            />
          ) : activeTab === "memory" ? (
            <WorkspaceMemoryPanel
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              disabled={node.status === "retired"}
            />
          ) : activeTab === "terminal" ? (
            <WorkspaceTerminalPanel
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              disabled={node.status === "retired"}
              compact
            />
          ) : activeTab === "responsibility" ? (
            <StudioOverviewTab
              projectId={projectId}
              workspaceId={node.workspaceId}
              rootWorkspaceId={rootWorkspaceId}
              isRetired={node.status === "retired"}
              detail={detail.data}
              detailPending={detail.isPending}
              detailError={
                detail.isError ? problemFromUnknown(detail.error) : null
              }
              onRetryDetail={() => void detail.refetch()}
            />
          ) : (
            <LocalPreviewCard
              projectId={projectId}
              workspaceId={node.workspaceId}
              workspaceName={node.name}
              activeExecutionPresent={isExecuting}
              projectedSource={node}
              compact
            />
          )}
        </div>
      )}
    </aside>
  );
}
