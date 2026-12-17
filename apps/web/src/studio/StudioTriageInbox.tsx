import type {
  AttentionRow,
  ClarificationRequestDto,
  InboxViewRes,
  Problem,
  TreeViewNode,
  VerificationRes,
} from "@arbor/api-contracts";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { navigate } from "../api/router.js";
import { fetchView, problemFromUnknown } from "../api/transport.js";
import { useViewQuery } from "../api/useViewQuery.js";
import { fetchWorkspaceClarifications } from "../api/workspaceInteractions.js";
import { RetryVerificationForm } from "../commands/forms/RetryVerificationForm.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import {
  AttentionDiagnosticDetails,
  DismissBlockerButton,
  isWorkEpisodeBlockedRow,
} from "../components/AttentionBlockerActions.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { Empty } from "../components/Empty.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import {
  BatchProposalActionBar,
  type BatchProposalTarget,
} from "../conversation/BatchProposalActionBar.js";
import { ClarificationCard } from "../conversation/ClarificationCard.js";
import { extractProposalNameFromSummary } from "../conversation/ProposalDecisionItemCard.js";
import {
  ATTENTION_SEVERITY_MAP,
  ATTENTION_SOURCE_LABEL_MAP,
  resolveEnumLabel,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import {
  type ApprovedExecutableApprovalReceipt,
  QueueDetail,
  type QueueItem,
} from "../pages/queue/QueueDetail.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import {
  deriveAttentionSelfHealingScenario,
  SelfHealingBlockCard,
} from "../problems/SelfHealingBlockCard.js";
import {
  type ControlApprovalTarget,
  type ExecutableApprovalTarget,
  type GovernanceTarget,
  parseControlApprovalEntryKey,
  parseExecutableApprovalEntry,
  parseGovernanceEntryKey,
} from "../queue/governance-target.js";
import { useSession } from "../session/SessionContext.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, TimeText } from "../views/shared.js";
import {
  formatAttentionRowSummary,
  InlineWorkspaceActivateButton,
} from "./WorkspaceActivationActionBar.js";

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
  if (!outcome.ok) throw outcome.problem;
  return outcome.dto;
};

const fetchVerification = async (
  workId: NonNullable<TreeViewNode["currentWork"]>["workId"],
  token: string | null,
  signal: AbortSignal,
  onUnauthenticated: (problem: Problem) => void,
): Promise<VerificationRes> => {
  if (workId === undefined) {
    throw new Error("verification query requires workId");
  }
  const outcome = await fetchView(
    "verification",
    { workId },
    { token, signal, onUnauthenticated },
  );
  if (!outcome.ok) throw outcome.problem;
  return outcome.dto;
};

export function StudioTriageInbox({
  projectId,
  workspaces,
  onDiveWorkspace,
  onBackToStream,
}: {
  readonly projectId: string;
  readonly workspaces: ReadonlyArray<TreeViewNode>;
  readonly onDiveWorkspace: (workspaceId: string) => void;
  readonly onBackToStream?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { token, actor, reportUnauthenticated } = useSession();
  const queryClient = useQueryClient();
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

  const attention = useViewQuery("attention", {
    projectId: projectId as never,
  });

  const inboxQueries = useQueries({
    queries: workspaces.map((node) => ({
      queryKey: ["view", "inbox-view", { workspaceId: node.workspaceId }],
      enabled: token !== null,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchInbox(node.workspaceId, token, signal, reportUnauthenticated),
    })),
  });

  const workCandidates = useMemo(
    () =>
      workspaces.flatMap((node) => {
        const cw = node.currentWork;
        if (
          cw?.workId === undefined ||
          cw.status !== "Open" ||
          node.isExecuting ||
          cw.activeExecution != null ||
          node.status === "executing" ||
          node.status === "retired" ||
          node.parentWorkspaceId !== null
        ) {
          return [];
        }
        return [
          {
            node,
            currentWork: cw,
            workId: cw.workId,
          },
        ];
      }),
    [workspaces],
  );

  const verificationQueries = useQueries({
    queries: workCandidates.map(({ workId }) => ({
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
      staleTime: 0,
      refetchOnMount: "always" as const,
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

  const workspaceNames = useMemo(
    () => new Map(workspaces.map((ws) => [ws.workspaceId, ws.name] as const)),
    [workspaces],
  );
  const childWorkspaceIds = useMemo(
    () =>
      new Set(
        workspaces
          .filter((ws) => ws.parentWorkspaceId != null)
          .map((ws) => ws.workspaceId),
      ),
    [workspaces],
  );

  const queueItems: QueueItem[] = [];
  workspaces.forEach((node, idx) => {
    const entries = inboxQueries[idx]?.data?.unconsumed ?? [];
    for (const entry of entries) {
      const decisionTarget: GovernanceTarget | null = parseGovernanceEntryKey(
        entry.entryKey,
        entry.kind,
      );
      if (decisionTarget !== null) {
        queueItems.push({
          type: "decision",
          id: `decision:${node.workspaceId}:${entry.entryKey}`,
          workspaceId: node.workspaceId,
          workspaceName: node.name,
          entryKey: entry.entryKey,
          summary: entry.summary,
          watermark: entry.watermark,
          target: decisionTarget,
        });
      }
      const controlTarget: ControlApprovalTarget | null =
        parseControlApprovalEntryKey(entry.entryKey, entry.kind);
      if (controlTarget !== null) {
        queueItems.push({
          type: "control-approval",
          id: `control-approval:${node.workspaceId}:${entry.entryKey}`,
          workspaceId: node.workspaceId,
          workspaceName: node.name,
          entryKey: entry.entryKey,
          summary: entry.summary,
          watermark: entry.watermark,
          target: controlTarget,
        });
      }
      const execTarget: ExecutableApprovalTarget | null =
        parseExecutableApprovalEntry(entry.entryKey, entry.kind, entry.target);
      if (execTarget !== null) {
        queueItems.push({
          type: "executable-approval",
          id: `executable-approval:${node.workspaceId}:${entry.entryKey}`,
          workspaceId: node.workspaceId,
          workspaceName: node.name,
          entryKey: entry.entryKey,
          summary: entry.summary,
          watermark: entry.watermark,
          target: execTarget,
        });
      }
    }

    const candIdx = workCandidates.findIndex(
      (c) => c.node.workspaceId === node.workspaceId,
    );
    const ver = verificationQueries[candIdx]?.data;
    const cw = node.currentWork;
    if (
      cw?.workId !== undefined &&
      ver?.verificationId !== undefined &&
      ver.targetWorkRevision === cw.revision &&
      ver.verdict === "Pass" &&
      ver.acceptance === undefined
    ) {
      queueItems.push({
        type: "acceptance",
        id: `acceptance:${cw.workId}:${ver.verificationId}:${ver.targetWorkRevision}`,
        workspaceId: node.workspaceId,
        workspaceName: node.name,
        workId: cw.workId,
        objective: cw.objective,
        targetWorkRevision: ver.targetWorkRevision,
        verificationId: ver.verificationId,
      });
    }
  });

  const pendingClarifications = workspaces.flatMap((node, idx) =>
    (clarificationQueries[idx]?.data ?? []).map((request) => ({
      workspaceId: node.workspaceId,
      workspaceName: node.name,
      request,
    })),
  );

  const pendingProposalTargets: ReadonlyArray<BatchProposalTarget> =
    queueItems.flatMap((item) =>
      item.type === "decision"
        ? [
            {
              id: item.id,
              proposalId: item.target.proposalId,
              proposalRevision: item.target.proposalRevision,
              label:
                item.proposalDetails?.workspaceName ??
                extractProposalNameFromSummary(item.summary) ??
                item.workspaceName,
            },
          ]
        : [],
    );

  const batchProposalWorkspaceId = queueItems.find(
    (item) => item.type === "decision",
  )?.workspaceId;

  const attentionRows: ReadonlyArray<AttentionRow> = attention.data?.rows ?? [];
  const totalCount =
    queueItems.length + pendingClarifications.length + attentionRows.length;

  const invalidateAll = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["view"] });
  };

  const invalidateBatchQueries = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["view", "inbox-view"] });
    void queryClient.invalidateQueries({
      queryKey: ["view", "responsibility-tree"],
    });
    void queryClient.invalidateQueries({ queryKey: ["view", "attention"] });
  };

  return (
    <div
      className="arbor-thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto bg-background px-6 py-6 max-[48rem]:px-4"
      data-testid="studio-triage-inbox"
    >
      <div className="mx-auto flex w-full max-w-[68rem] flex-col gap-4">
        <header className="flex flex-wrap items-center justify-between gap-3 border-0 border-b border-solid border-border/60 pb-3.5">
          <div className="min-w-0 flex-1">
            <h2 className="m-0 font-sans text-title font-semibold text-foreground">
              {t("studio.inboxHeading")}
            </h2>
            <p className="m-0 mt-1 text-caption text-subtle">
              {t("studio.inboxInlineHint")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            <span className="font-mono text-caption text-subtle tabular-nums">
              {t("studio.inboxCountPending", { count: totalCount })}
            </span>
            {onBackToStream !== undefined ? (
              <Button
                variant="quiet"
                className="min-h-7 h-7 px-2.5 py-0 text-caption"
                onClick={onBackToStream}
              >
                {t("studio.inboxBackToChat")}
              </Button>
            ) : null}
          </div>
        </header>

        {projectApprovedExecutableApproval === null ? null : (
          <Card title={t("views.queuePage.approvedCardTitle")}>
            <div className="flex flex-col gap-ui-3">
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

        {attention.isError ? (
          <ProblemCard
            problem={problemFromUnknown(attention.error)}
            onRetry={() => void attention.refetch()}
          />
        ) : null}

        {totalCount === 0 ? (
          <Empty>
            {attention.isPending ||
            inboxQueries.some((q) => q.isPending) ||
            clarificationQueries.some((q) => q.isPending)
              ? t("views.loading")
              : t("studio.inboxEmptySmooth")}
          </Empty>
        ) : (
          <>
            {pendingClarifications.length > 0 ? (
              <section className="flex flex-col gap-3">
                <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
                  {t("studio.inboxClarificationsHeading")}
                </h3>
                {pendingClarifications.map((item) => (
                  <div
                    key={`clarification:${item.workspaceId}:${item.request.requestId}`}
                    className="overflow-hidden rounded-lg border border-solid border-primary/35 bg-card shadow-card"
                  >
                    <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-border/60 bg-accent/35 px-4 py-2 text-caption">
                      <span className="flex items-center gap-2">
                        <Badge tone="sky">
                          {t("studio.clarificationTitle")}
                        </Badge>
                        <span className="font-medium text-foreground">
                          {item.workspaceName}
                        </span>
                      </span>
                      <Button
                        variant="quiet"
                        className="min-h-6 h-6 px-2 py-0 text-caption"
                        onClick={() => onDiveWorkspace(item.workspaceId)}
                      >
                        {t("studio.inboxJumpWorkspace")}
                      </Button>
                    </div>
                    <div className="p-4">
                      <ClarificationCard
                        embedded
                        request={item.request}
                        projectId={projectId}
                        actor={actor ?? undefined}
                        token={token}
                        onAnswered={() => {
                          void queryClient.invalidateQueries({
                            queryKey: ["workspace-clarifications"],
                          });
                          invalidateAll();
                        }}
                      />
                    </div>
                  </div>
                ))}
              </section>
            ) : null}
            {queueItems.length > 0 ? (
              <section className="flex flex-col gap-3">
                <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
                  {t("studio.inboxApprovalsHeading")}
                </h3>
                <BatchProposalActionBar
                  proposals={pendingProposalTargets}
                  projectId={projectId}
                  workspaceId={batchProposalWorkspaceId}
                  actor={actor ?? "user:local"}
                  token={token ?? undefined}
                  onUnauthenticated={reportUnauthenticated}
                  onCompleted={invalidateBatchQueries}
                />
                {queueItems.map((item) => (
                  <div
                    key={item.id}
                    className="overflow-hidden rounded-lg border border-solid border-attention/35 bg-card shadow-card"
                  >
                    <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-border/60 bg-[color-mix(in_srgb,var(--arbor-attention)_8%,transparent)] px-4 py-2 text-caption">
                      <span className="flex items-center gap-2">
                        <Badge
                          tone={
                            item.type === "acceptance" ? "leaf" : "attention"
                          }
                        >
                          {item.type === "decision"
                            ? t("views.queuePage.badgeDecision")
                            : item.type === "control-approval"
                              ? t("views.queuePage.badgeControlApproval")
                              : item.type === "executable-approval"
                                ? t("views.queuePage.badgeExecutableApproval")
                                : t("views.queuePage.badgeAcceptance")}
                        </Badge>
                        <span className="font-medium text-foreground">
                          {item.workspaceName}
                        </span>
                      </span>
                      <Button
                        variant="quiet"
                        className="min-h-6 h-6 px-2 py-0 text-caption"
                        onClick={() => onDiveWorkspace(item.workspaceId)}
                      >
                        {t("studio.inboxJumpWorkspace")}
                      </Button>
                    </div>
                    <section
                      aria-label={t("views.queuePage.detailAriaLabel")}
                      className="p-4"
                    >
                      <QueueDetail
                        embedded
                        item={item}
                        workspaceNames={workspaceNames}
                        projectId={projectId}
                        actor={actor ?? ""}
                        token={token ?? undefined}
                        acceptanceOpen={acceptanceOpenFor === item.id}
                        lastReceipt={receiptsByItem[item.id] ?? null}
                        onOpenAcceptance={() => setAcceptanceOpenFor(item.id)}
                        onSubmitted={(receipt) => {
                          setReceiptsByItem((prev) => ({
                            ...prev,
                            [item.id]: receipt,
                          }));
                          const receiptResult =
                            typeof receipt.result === "object" &&
                            receipt.result !== null
                              ? (receipt.result as Record<string, unknown>)
                              : undefined;
                          if (
                            item.type === "executable-approval" &&
                            receipt.resolution === "Committed" &&
                            receiptResult?.approvalId ===
                              item.target.approvalId &&
                            receiptResult.executionId ===
                              item.target.executionId &&
                            receiptResult.state === "Approved" &&
                            receiptResult.revision === item.target.revision + 1
                          ) {
                            setLastApprovedExecutableApproval({
                              approvalId: item.target.approvalId,
                              executionId: item.target.executionId,
                              projectId,
                              workspaceId: item.workspaceId,
                              commandId: receipt.commandId,
                            });
                          } else {
                            setLastApprovedExecutableApproval(null);
                          }
                          setAcceptanceOpenFor(null);
                          invalidateAll();
                        }}
                        onAbandonRefetch={invalidateAll}
                      />
                    </section>
                  </div>
                ))}
              </section>
            ) : null}

            {attentionRows.length > 0 ? (
              <section className="flex flex-col gap-2.5">
                <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
                  {t("studio.inboxAttentionHeading")}
                </h3>
                <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-solid border-border/65 bg-card">
                  {attentionRows.map((row) => {
                    const sourceResolved = resolveEnumLabel(
                      ATTENTION_SOURCE_LABEL_MAP,
                      row.source,
                      t,
                    );
                    const sevResolved = resolveEnumLabel(
                      ATTENTION_SEVERITY_MAP,
                      row.severity,
                      t,
                    );
                    const selfHeal = deriveAttentionSelfHealingScenario(row);
                    const targetNode = workspaces.find(
                      (n) => n.workspaceId === row.targetWorkspaceId,
                    );
                    const rootWsId = workspaces.find(
                      (n) => n.parentWorkspaceId === null,
                    )?.workspaceId;
                    const rowWorkBinding =
                      row.workId !== undefined &&
                      row.targetWorkRevision !== undefined
                        ? {
                            workId: row.workId,
                            expectedWorkRevision: row.targetWorkRevision,
                            objective: targetNode?.currentWork?.objective ?? "",
                          }
                        : targetNode?.currentWork?.workId !== undefined
                          ? {
                              workId: targetNode.currentWork.workId,
                              expectedWorkRevision:
                                targetNode.currentWork.revision,
                              objective: targetNode.currentWork.objective,
                            }
                          : undefined;
                    const wsName =
                      workspaceNames.get(row.targetWorkspaceId) ??
                      t("views.workspace.titleFallback");
                    return (
                      <article
                        key={`${row.source}:${row.dedupKey}`}
                        className="flex flex-col gap-2.5 p-4"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <EnumBadge
                              label={sevResolved.label}
                              raw={sevResolved.raw}
                              known={sevResolved.known}
                              tone={
                                sevResolved.known
                                  ? statusTone(sevResolved.raw)
                                  : "muted"
                              }
                            />
                            <span className="font-sans text-small font-medium text-foreground">
                              {sourceResolved.label}
                            </span>
                            <span
                              className="text-border-strong"
                              aria-hidden="true"
                            >
                              ·
                            </span>
                            <span className="font-sans text-caption text-muted-foreground">
                              {wsName}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <TimeText
                              at={row.occurredAt}
                              className="font-mono text-caption text-subtle tabular-nums"
                            />
                            <Button
                              variant="quiet"
                              className="min-h-6 h-6 px-2 py-0 text-caption"
                              onClick={() =>
                                onDiveWorkspace(row.targetWorkspaceId)
                              }
                            >
                              {t("studio.inboxJumpWorkspace")}
                            </Button>
                          </div>
                        </div>
                        {selfHeal === null ? (
                          <p className="m-0 text-small leading-relaxed text-foreground">
                            {formatAttentionRowSummary(row, t, {
                              workspaceName: wsName,
                              isChildWorkspace: childWorkspaceIds.has(
                                row.targetWorkspaceId,
                              ),
                              humanizeSandboxSummary: true,
                            })}
                          </p>
                        ) : null}
                        {isWorkEpisodeBlockedRow(row) ? (
                          <div className="flex flex-col gap-2">
                            <AttentionDiagnosticDetails row={row} />
                            <DismissBlockerButton
                              row={row}
                              token={token}
                              onDismissed={invalidateAll}
                            />
                          </div>
                        ) : null}
                        {row.source === "WorkspaceResourceActivationPending" ? (
                          <InlineWorkspaceActivateButton
                            workspaceId={row.targetWorkspaceId}
                            onActivated={invalidateAll}
                          />
                        ) : null}
                        {selfHeal === null ? null : (
                          <SelfHealingBlockCard
                            embedded
                            scenario={selfHeal}
                            projectId={projectId}
                            workspaceId={row.targetWorkspaceId}
                            rootWorkspaceId={rootWsId}
                            workBinding={rowWorkBinding}
                            showFailureBadge={false}
                          />
                        )}
                        {row.source === "VerifierOrphan" &&
                        row.availableActions?.includes("RetryVerification") ===
                          true &&
                        row.workId !== undefined &&
                        row.verificationId !== undefined &&
                        row.targetWorkRevision !== undefined ? (
                          <RetryVerificationForm
                            embedded
                            defaultSummary={t(
                              "views.work.retryVerificationDefaultSummary",
                            )}
                            actor={actor ?? ""}
                            projectId={projectId}
                            workId={row.workId}
                            verificationId={row.verificationId}
                            expectedWorkRevision={row.targetWorkRevision}
                            token={token ?? undefined}
                            onSubmitted={(receipt) => {
                              if (receipt.resolution === "Committed") {
                                invalidateAll();
                              }
                            }}
                          />
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
