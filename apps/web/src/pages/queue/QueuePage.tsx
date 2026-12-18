import type {
  ClarificationRequestDto,
  InboxViewRes,
  Problem,
  TreeViewNode,
  VerificationRes,
} from "@arbor/api-contracts";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { Route } from "../../api/router.js";
import { navigate } from "../../api/router.js";
import { fetchView } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { fetchWorkspaceClarifications } from "../../api/workspaceInteractions.js";
import { approvalTitle } from "../../commands/forms/ResolveControlApprovalForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Empty } from "../../components/Empty.js";
import { Sheet } from "../../components/Sheet.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { useCompactLayout } from "../../components/useCompactLayout.js";
import {
  ATTENTION_SOURCE_LABEL_MAP,
  resolveEnumLabel,
} from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { deriveAttentionRowWorkBinding } from "../../problems/SelfHealingBlockCard.js";
import {
  type ControlApprovalTarget,
  type ExecutableApprovalTarget,
  type GovernanceTarget,
  parseControlApprovalEntryKey,
  parseExecutableApprovalEntry,
  parseGovernanceEntryKey,
} from "../../queue/governance-target.js";
import { useSession } from "../../session/SessionContext.js";
import { formatAttentionRowSummary } from "../../studio/WorkspaceActivationActionBar.js";
import { TimeText } from "../../views/shared.js";
import {
  type ApprovedExecutableApprovalReceipt,
  decisionSummary,
  QueueDetail,
  type QueueItem,
} from "./QueueDetail.js";
import styles from "./queue.styles.js";

const asProblem = (error: unknown): Problem => error as Problem;

const fetchInbox = async (
  workspaceId: TreeViewNode["workspaceId"],
  token: string | null,
  signal: AbortSignal,
  onUnauthenticated: (problem: Problem) => void,
): Promise<InboxViewRes> => {
  const outcome = await fetchView(
    "inbox-view",
    { workspaceId },
    { token, signal, onUnauthenticated },
  );
  if (!outcome.ok) {
    throw outcome.problem;
  }
  return outcome.dto;
};

const fetchVerification = async (
  workId: NonNullable<TreeViewNode["currentWork"]>["workId"],
  token: string | null,
  signal: AbortSignal,
  onUnauthenticated: (problem: Problem) => void,
): Promise<VerificationRes> => {
  if (workId === undefined) {
    throw new Error("verification query requires an exact workId");
  }
  const outcome = await fetchView(
    "verification",
    { workId },
    { token, signal, onUnauthenticated },
  );
  if (!outcome.ok) {
    throw outcome.problem;
  }
  return outcome.dto;
};

export function QueuePage({
  route,
}: {
  readonly route: Extract<Route, { name: "queue" }>;
}) {
  const { t } = useI18n();
  const { projectId } = route;
  const { token, actor, reportUnauthenticated } = useSession();
  const queryClient = useQueryClient();
  const compact = useCompactLayout();
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as never,
  });
  const attention = useViewQuery("attention", {
    projectId: projectId as never,
  });
  const workspaces = tree.data?.nodes ?? [];
  const inboxQueries = useQueries({
    queries: workspaces.map((node) => ({
      queryKey: ["view", "inbox-view", { workspaceId: node.workspaceId }],
      enabled: token !== null,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchInbox(node.workspaceId, token, signal, reportUnauthenticated),
    })),
  });
  const currentWorkCandidates = useMemo(
    () =>
      workspaces.flatMap((node) => {
        const currentWork = node.currentWork;
        if (
          currentWork?.workId === undefined ||
          currentWork.status !== "Open" ||
          node.isExecuting ||
          currentWork.activeExecution != null ||
          node.status === "executing" ||
          node.status === "retired" ||
          node.parentWorkspaceId !== null
        ) {
          return [];
        }
        return [{ node, currentWork, workId: currentWork.workId }];
      }),
    [workspaces],
  );
  const verificationQueries = useQueries({
    queries: currentWorkCandidates.map(({ workId }) => ({
      queryKey: ["view", "verification", { workId }],
      enabled: token !== null,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchVerification(workId, token, signal, reportUnauthenticated),
    })),
  });
  const clarificationQueries = useQueries({
    queries: workspaces.map((node) => ({
      queryKey: ["workspace-clarifications", node.workspaceId],
      enabled: token !== null,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchWorkspaceClarifications(node.workspaceId, token, signal)
          .then((res) =>
            (Array.isArray(res?.requests) ? res.requests : []).filter(
              (req) => req.status === "Pending",
            ),
          )
          .catch((): ReadonlyArray<ClarificationRequestDto> => []),
    })),
  });

  const items: QueueItem[] = [];
  const inboxProblems: Array<{ workspaceId: string; problem: Problem }> = [];
  const verificationProblems: Array<{
    workspaceId: string;
    workId: string;
    problem: Problem;
  }> = [];

  workspaces.forEach((node, index) => {
    const inbox = inboxQueries[index];
    if (inbox?.isError) {
      inboxProblems.push({
        workspaceId: node.workspaceId,
        problem: asProblem(inbox.error),
      });
    }
    const entries = inbox?.data?.unconsumed ?? [];
    const decisions = entries
      .map((entry) => ({
        entry,
        target: parseGovernanceEntryKey(entry.entryKey, entry.kind),
      }))
      .filter(
        (
          item,
        ): item is {
          readonly entry: (typeof entries)[number];
          readonly target: GovernanceTarget;
        } => item.target !== null,
      )
      .sort((left, right) => right.entry.watermark - left.entry.watermark);
    for (const { entry, target } of decisions) {
      items.push({
        type: "decision",
        id: `decision:${node.workspaceId}:${entry.entryKey}`,
        workspaceId: node.workspaceId,
        workspaceName: node.name,
        entryKey: entry.entryKey,
        summary: entry.summary,
        watermark: entry.watermark,
        target,
      });
    }
    const controlApprovals = entries
      .map((entry) => ({
        entry,
        target: parseControlApprovalEntryKey(entry.entryKey, entry.kind),
      }))
      .filter(
        (
          item,
        ): item is {
          readonly entry: (typeof entries)[number];
          readonly target: ControlApprovalTarget;
        } => item.target !== null,
      );
    for (const { entry, target } of controlApprovals) {
      items.push({
        type: "control-approval",
        id: `control-approval:${node.workspaceId}:${entry.entryKey}`,
        workspaceId: node.workspaceId,
        workspaceName: node.name,
        entryKey: entry.entryKey,
        summary: entry.summary,
        watermark: entry.watermark,
        target,
      });
    }

    const executableApprovals = entries
      .map((entry) => ({
        entry,
        target: parseExecutableApprovalEntry(
          entry.entryKey,
          entry.kind,
          entry.target,
        ),
      }))
      .filter(
        (
          item,
        ): item is {
          readonly entry: (typeof entries)[number];
          readonly target: ExecutableApprovalTarget;
        } => item.target !== null,
      );
    for (const { entry, target } of executableApprovals) {
      items.push({
        type: "executable-approval",
        id: `executable-approval:${node.workspaceId}:${entry.entryKey}`,
        workspaceId: node.workspaceId,
        workspaceName: node.name,
        entryKey: entry.entryKey,
        summary: entry.summary,
        watermark: entry.watermark,
        target,
      });
    }

    const candidateIndex = currentWorkCandidates.findIndex(
      (candidate) => candidate.node.workspaceId === node.workspaceId,
    );
    const verification = verificationQueries[candidateIndex];
    const currentWork = node.currentWork;
    if (verification?.isError && currentWork?.workId !== undefined) {
      verificationProblems.push({
        workspaceId: node.workspaceId,
        workId: currentWork.workId,
        problem: asProblem(verification.error),
      });
    }
    const selectedVerification = verification?.data;
    if (
      currentWork?.workId !== undefined &&
      selectedVerification?.verificationId !== undefined &&
      selectedVerification.targetWorkRevision === currentWork.revision &&
      selectedVerification.verdict === "Pass" &&
      selectedVerification.acceptance === undefined
    ) {
      items.push({
        type: "acceptance",
        id: `acceptance:${currentWork.workId}:${selectedVerification.verificationId}:${selectedVerification.targetWorkRevision}`,
        workspaceId: node.workspaceId,
        workspaceName: node.name,
        workId: currentWork.workId,
        objective: currentWork.objective,
        targetWorkRevision: selectedVerification.targetWorkRevision,
        verificationId: selectedVerification.verificationId,
      });
    }
    for (const request of clarificationQueries[index]?.data ?? []) {
      items.push({
        type: "clarification",
        id: `clarification:${node.workspaceId}:${request.requestId}`,
        workspaceId: node.workspaceId,
        workspaceName: node.name,
        request,
      });
    }
  });

  const workspaceById = useMemo(
    () => new Map(workspaces.map((node) => [node.workspaceId, node] as const)),
    [workspaces],
  );
  const attentionRows = Array.isArray(attention.data?.rows)
    ? attention.data.rows
    : [];
  for (const row of attentionRows) {
    if (row.severity !== "ActionRequired" && row.source !== "VerifierOrphan") {
      continue;
    }
    const workspaceNode = workspaceById.get(row.targetWorkspaceId);
    const workId =
      row.workId ??
      row.terminalProviderFailure?.workId ??
      workspaceNode?.currentWork?.workId;
    items.push({
      type: "attention-action",
      id: `attention-action:${row.source}:${row.dedupKey}`,
      workspaceId: row.targetWorkspaceId,
      workspaceName: workspaceNode?.name ?? t("views.workspace.titleFallback"),
      workId,
      row,
    });
  }

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [acceptanceOpenFor, setAcceptanceOpenFor] = useState<string | null>(
    null,
  );
  const [receiptsByItem, setReceiptsByItem] = useState<
    Readonly<Record<string, CommandReceiptView>>
  >({});
  const [lastApprovedExecutableApproval, setLastApprovedExecutableApproval] =
    useState<ApprovedExecutableApprovalReceipt | null>(null);
  const projectApprovedExecutableApproval =
    lastApprovedExecutableApproval?.projectId === projectId
      ? lastApprovedExecutableApproval
      : null;
  const selectedItem =
    items.find((item) => item.id === selectedId) ?? items[0] ?? null;
  const activeItemId = compact ? selectedId : (selectedItem?.id ?? null);
  const selectedReceipt =
    selectedItem === null
      ? null
      : (receiptsByItem[`${projectId}:${selectedItem.id}`] ?? null);
  const mobileSheetOpen =
    compact && selectedId !== null && selectedItem?.id === selectedId;
  const hasInboxPending = inboxQueries.some((query) => query.isPending);
  const hasVerificationPending = verificationQueries.some(
    (query) => query.isPending,
  );
  const anyPending =
    hasInboxPending || hasVerificationPending || attention.isPending;

  const invalidateQueueItemViews = (targetItem: QueueItem | null): void => {
    if (targetItem !== null) {
      void queryClient.invalidateQueries({
        queryKey: [
          "view",
          "inbox-view",
          { workspaceId: targetItem.workspaceId },
        ],
      });
      if (targetItem.type === "acceptance") {
        void queryClient.invalidateQueries({
          queryKey: ["view", "verification", { workId: targetItem.workId }],
        });
        void queryClient.invalidateQueries({
          queryKey: [
            "view",
            "work-detail",
            {
              projectId,
              workspaceId: targetItem.workspaceId,
              workId: targetItem.workId,
            },
          ],
        });
      } else if (targetItem.type === "attention-action") {
        void queryClient.invalidateQueries({
          queryKey: ["view", "attention", { projectId }],
        });
        void queryClient.invalidateQueries({
          queryKey: ["view", "verification"],
        });
        void queryClient.invalidateQueries({
          queryKey: ["view", "work-detail"],
        });
      } else if (targetItem.type === "clarification") {
        void queryClient.invalidateQueries({
          queryKey: ["workspace-clarifications", targetItem.workspaceId],
        });
      }
    } else {
      void queryClient.invalidateQueries({ queryKey: ["view", "inbox-view"] });
      void queryClient.invalidateQueries({
        queryKey: ["view", "verification"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["view", "attention", { projectId }],
      });
      void queryClient.invalidateQueries({
        queryKey: ["workspace-clarifications"],
      });
    }
    void queryClient.invalidateQueries({
      queryKey: ["view", "responsibility-tree", { projectId }],
    });
  };

  const onSubmitted = (
    submittedItem: QueueItem | null,
    receipt: CommandReceiptView,
  ): void => {
    if (submittedItem !== null) {
      const receiptKey = `${projectId}:${submittedItem.id}`;
      setReceiptsByItem((previous) => ({
        ...previous,
        [receiptKey]: receipt,
      }));
    }
    const receiptResult =
      typeof receipt.result === "object" && receipt.result !== null
        ? (receipt.result as Record<string, unknown>)
        : undefined;
    if (
      submittedItem?.type === "executable-approval" &&
      receipt.resolution === "Committed" &&
      receiptResult?.approvalId === submittedItem.target.approvalId &&
      receiptResult.executionId === submittedItem.target.executionId &&
      receiptResult.state === "Approved" &&
      receiptResult.revision === submittedItem.target.revision + 1
    ) {
      setLastApprovedExecutableApproval({
        approvalId: submittedItem.target.approvalId,
        executionId: submittedItem.target.executionId,
        projectId,
        workspaceId: submittedItem.workspaceId,
        commandId: receipt.commandId,
      });
    } else {
      setLastApprovedExecutableApproval(null);
    }
    setAcceptanceOpenFor(null);
    invalidateQueueItemViews(submittedItem);
  };

  if (tree.isPending) {
    return (
      <div className={styles.page}>
        <QueueHeader />
        <Empty>{t("views.queuePage.loadingWorkspaces")}</Empty>
      </div>
    );
  }
  if (tree.isError) {
    return (
      <div className={styles.page}>
        <QueueHeader />
        <ProblemCard
          problem={asProblem(tree.error)}
          onRetry={() => {
            void tree.refetch();
          }}
        />
      </div>
    );
  }
  if (workspaces.length === 0) {
    return (
      <div className={styles.page}>
        <QueueHeader />
        <Empty>{t("views.queuePage.empty")}</Empty>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <QueueHeader />
      {projectApprovedExecutableApproval === null ? null : (
        <Card title={t("views.queuePage.approvedCardTitle")}>
          <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
            <p role="status">{t("views.queuePage.approvedNotice")}</p>
            <TechnicalIdChip
              id={projectApprovedExecutableApproval.executionId}
              label={t("views.technicalId.execution")}
            />
            <Button
              variant="quiet"
              onClick={() =>
                navigate({
                  name: "workspace",
                  projectId: projectApprovedExecutableApproval.projectId,
                  workspaceId: projectApprovedExecutableApproval.workspaceId,
                  tab: "overview",
                })
              }
            >
              {t("views.queuePage.approvedWorkspaceLink")}
            </Button>
          </div>
        </Card>
      )}
      {tree.isRefetching ? (
        <p className={styles.refreshing} role="status">
          {t("views.queuePage.refreshing")}
        </p>
      ) : null}
      {inboxProblems.map(({ workspaceId, problem }) => (
        <section
          key={`inbox-problem:${workspaceId}`}
          className={styles.sourceProblem}
          aria-label={t("views.queuePage.inboxProblemAria")}
        >
          <h2>{t("views.queuePage.inboxProblemHeading")}</h2>
          <ProblemCard problem={problem} />
        </section>
      ))}
      {verificationProblems.map(({ workId, problem }) => (
        <section
          key={`verification-problem:${workId}`}
          className={styles.sourceProblem}
          aria-label={t("views.queuePage.verificationProblemAria")}
        >
          <h2>{t("views.queuePage.verificationProblemHeading")}</h2>
          <ProblemCard problem={problem} />
        </section>
      ))}
      {items.length === 0 ? (
        anyPending ? (
          <Empty>{t("views.queuePage.checkingBindable")}</Empty>
        ) : inboxProblems.length > 0 || verificationProblems.length > 0 ? (
          <Empty>{t("views.queuePage.partialUnavailable")}</Empty>
        ) : (
          <Empty>{t("views.queuePage.empty")}</Empty>
        )
      ) : (
        <div className={styles.masterDetail}>
          <section
            className={styles.listPanel}
            aria-label={t("views.queuePage.listAriaLabel")}
            aria-busy={anyPending}
          >
            <header className={styles.listHeader}>
              <div>
                <h2>{t("views.queuePage.listTitle")}</h2>
              </div>
              <Badge tone="attention">
                {t("views.queuePage.countBadge", { count: items.length })}
              </Badge>
            </header>
            {anyPending ? (
              <p className={styles.pendingNote} role="status">
                {t("views.queuePage.loadingMore")}
              </p>
            ) : null}
            <ul className={styles.list}>
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={styles.itemButton}
                    aria-pressed={item.id === activeItemId}
                    onClick={() => {
                      setSelectedId(item.id);
                      setAcceptanceOpenFor(null);
                    }}
                  >
                    <span className={styles.itemMeta}>
                      <Badge
                        tone={
                          item.type === "acceptance"
                            ? "leaf"
                            : item.type === "attention-action"
                              ? "danger"
                              : item.type === "clarification"
                                ? "sky"
                                : "attention"
                        }
                      >
                        {item.type === "decision"
                          ? t("views.queuePage.badgeDecision")
                          : item.type === "control-approval"
                            ? t("views.queuePage.badgeControlApproval")
                            : item.type === "executable-approval"
                              ? t("views.queuePage.badgeExecutableApproval")
                              : item.type === "attention-action"
                                ? t("views.queuePage.badgeAttentionAction")
                                : item.type === "clarification"
                                  ? t("views.queuePage.badgeClarification")
                                  : t("views.queuePage.badgeAcceptance")}
                      </Badge>
                      <span>{item.workspaceName}</span>
                      {item.type === "attention-action" &&
                      item.row.occurredAt.trim().length > 0 ? (
                        <TimeText
                          at={item.row.occurredAt}
                          className="ml-auto font-mono text-caption text-subtle tabular-nums"
                        />
                      ) : null}
                    </span>
                    <span className={styles.itemSummary}>
                      {item.type === "acceptance"
                        ? item.objective
                        : item.type === "decision"
                          ? decisionSummary(item.summary, t)
                          : item.type === "control-approval"
                            ? approvalTitle(item.summary, t)
                            : item.type === "attention-action"
                              ? `${resolveEnumLabel(ATTENTION_SOURCE_LABEL_MAP, item.row.source, t).label} · ${formatAttentionRowSummary(item.row, t, { workspaceName: item.workspaceName })}`
                              : item.type === "clarification"
                                ? (item.request.questions[0]?.question ??
                                  t("studio.clarificationTitle"))
                                : item.summary}
                    </span>
                    {item.type === "executable-approval" ? (
                      <span className={styles.itemTarget}>
                        {t("views.queuePage.targetExecutable", {
                          toolName: item.target.toolName,
                          revision: item.target.revision,
                        })}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          {!compact ? (
            <aside
              className={styles.detailPanel}
              aria-label={t("views.queuePage.detailAriaLabel")}
            >
              <QueueDetail
                key={selectedItem?.id ?? "empty"}
                item={selectedItem}
                workspaceNames={
                  new Map(
                    workspaces.map((node) => [node.workspaceId, node.name]),
                  )
                }
                rootWorkspaceId={
                  workspaces.find((node) => node.parentWorkspaceId === null)
                    ?.workspaceId
                }
                workBinding={
                  selectedItem?.type === "attention-action"
                    ? deriveAttentionRowWorkBinding(
                        selectedItem.row,
                        workspaces.find(
                          (node) =>
                            node.workspaceId === selectedItem.workspaceId,
                        )?.currentWork,
                      )
                    : undefined
                }
                projectId={projectId}
                actor={actor ?? ""}
                token={token ?? undefined}
                acceptanceOpen={acceptanceOpenFor === selectedItem?.id}
                lastReceipt={selectedReceipt}
                onOpenAcceptance={() =>
                  setAcceptanceOpenFor(selectedItem?.id ?? null)
                }
                onSubmitted={(receipt) => onSubmitted(selectedItem, receipt)}
                onAbandonRefetch={() => invalidateQueueItemViews(selectedItem)}
              />
            </aside>
          ) : null}
          <Sheet
            open={mobileSheetOpen}
            title={t("views.queuePage.detailSheetTitle")}
            mobileFullscreen
            onClose={() => {
              setSelectedId(null);
              setAcceptanceOpenFor(null);
            }}
          >
            <QueueDetail
              key={selectedItem?.id ?? "empty"}
              item={selectedItem}
              workspaceNames={
                new Map(workspaces.map((node) => [node.workspaceId, node.name]))
              }
              rootWorkspaceId={
                workspaces.find((node) => node.parentWorkspaceId === null)
                  ?.workspaceId
              }
              workBinding={
                selectedItem?.type === "attention-action"
                  ? deriveAttentionRowWorkBinding(
                      selectedItem.row,
                      workspaces.find(
                        (node) => node.workspaceId === selectedItem.workspaceId,
                      )?.currentWork,
                    )
                  : undefined
              }
              projectId={projectId}
              actor={actor ?? ""}
              token={token ?? undefined}
              acceptanceOpen={acceptanceOpenFor === selectedItem?.id}
              lastReceipt={selectedReceipt}
              onOpenAcceptance={() =>
                setAcceptanceOpenFor(selectedItem?.id ?? null)
              }
              onSubmitted={(receipt) => onSubmitted(selectedItem, receipt)}
              onAbandonRefetch={() => invalidateQueueItemViews(selectedItem)}
            />
          </Sheet>
        </div>
      )}
    </div>
  );
}

function QueueHeader() {
  const { t } = useI18n();
  return (
    <header className={styles.header}>
      <div>
        <h1 className={styles.heading}>{t("views.queuePage.title")}</h1>
      </div>
      <p className={styles.intro}>{t("views.queuePage.intro")}</p>
    </header>
  );
}
