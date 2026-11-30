/**
 * W-05 — Workspace（master-detail，frozen §2.4）：常驻头部 + 五 tab。
 * URL 是 tab 的权威（navigate 切换）；各 tab 数据独立 view query；查询
 * 失败就地 ProblemCard。头部 subtreeAttention 无 detail 字段，按 Overview
 * 同款客户端组合从 responsibility-tree 节点取（找不到 = 空槽）。
 */
import type {
  CurrentWorkSummary,
  Problem,
  TranscriptRes,
  VerificationRes,
  ViewRequestMap,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  navigate,
  type Route,
  WORKSPACE_TABS,
  type WorkspaceTab,
} from "../../api/router.js";
import { fetchView } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { DecideSandboxPolicyForm } from "../../commands/forms/DecideSandboxPolicyForm.js";
import { SteerWorkForm } from "../../commands/forms/SteerWorkForm.js";
import { StopExecutionForm } from "../../commands/forms/StopExecutionForm.js";
import { WorkspaceSandboxAuthorizationForm } from "../../commands/forms/WorkspaceSandboxAuthorizationForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Empty } from "../../components/Empty.js";
import { MonoText } from "../../components/MonoText.js";
import { PermissionModeSwitch } from "../../components/PermissionModeSwitch.js";
import { Sheet } from "../../components/Sheet.js";
import { Tabs } from "../../components/Tabs.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import {
  RESOURCE_ADDRESS_TAG_MAP,
  resolveEnumLabel,
  WORK_LIFECYCLE_MAP,
  WORKSPACE_TAB_MAP,
} from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import {
  deriveWorkspaceSelfHealingScenario,
  SelfHealingBlockCard,
} from "../../problems/SelfHealingBlockCard.js";
import { useSession } from "../../session/SessionContext.js";
import { statusTone } from "../../tokens.js";
import { CurrentWorkView } from "../../views/CurrentWorkView.js";
import { DependencyView } from "../../views/DependencyView.js";
import { InboxView } from "../../views/InboxView.js";
import { LocalPreviewCard } from "../../views/LocalPreviewCard.js";
import {
  EnumBadge,
  SandboxPolicySummary,
  TimeText,
} from "../../views/shared.js";
import { TranscriptView } from "../../views/TranscriptView.js";
import { VerificationView } from "../../views/VerificationView.js";
import { ConversationTab } from "./ConversationTab.js";
import styles from "./workspace.styles.js";

type WorkspaceId = ViewRequestMap["workspace-detail"]["workspaceId"];
type ProjectId = ViewRequestMap["responsibility-tree"]["projectId"];
type Boundary = WorkspaceDetailRes["boundary"];
type Address = Boundary["addresses"][number];

const isWorkspaceTab = (value: string): value is WorkspaceTab =>
  (WORKSPACE_TABS as ReadonlyArray<string>).includes(value);

const TRANSCRIPT_PAGE_SIZE = 20;

const EMPTY_VERIFICATION: VerificationRes = {
  criteriaResults: [],
  evidenceRefs: [],
};

/** transport 层抛出的就是 frozen Problem（useViewQuery queryFn 约定）。 */
const asProblem = (error: unknown): Problem => error as Problem;

const addressText = (address: Address, t: TranslateFn): string => {
  const tagInfo = resolveEnumLabel(RESOURCE_ADDRESS_TAG_MAP, address._tag, t);
  const tagLabel = tagInfo.known
    ? tagInfo.label
    : t("views.resourceAddress.unknown");
  switch (address._tag) {
    case "FileTree":
      return `${tagLabel} · ${address.path}`;
    case "GitWorktree":
      return `${tagLabel} · ${address.path}${
        address.branch === undefined ? "" : ` @${address.branch}`
      }`;
    case "DatabaseNamespace":
      return `${tagLabel} · ${address.namespace}`;
    case "ExternalResource":
      return `${tagLabel} · ${address.address}`;
    default:
      return tagLabel;
  }
};

const boundaryBrief = (boundary: Boundary, t: TranslateFn): string => {
  const first = boundary.addresses[0];
  if (first === undefined) {
    return t("views.workspace.noResourceAddress");
  }
  const firstText = addressText(first, t);
  const total = boundary.addresses.length;
  return total > 1
    ? t("views.workspace.moreAddresses", { first: firstText, total })
    : firstText;
};

const candidateReadKey = (
  read: NonNullable<WorkspaceDetailRes["sandboxPolicyCandidateRead"]>,
): string =>
  JSON.stringify([
    read.commonPreconditions,
    read.candidates.map((candidate) => [
      candidate.candidateId,
      candidate.sandboxHandleBindingDigest,
    ]),
  ]);

function WorkspaceHeader({
  projectId,
  workspaceId,
  onOpenSteer,
  onOpenAuth,
}: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly onOpenSteer: () => void;
  readonly onOpenAuth?: (() => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const detail = useViewQuery("workspace-detail", { workspaceId });
  const tree = useViewQuery("responsibility-tree", { projectId });
  const treeNode = Array.isArray(tree.data?.nodes)
    ? tree.data.nodes.find((node) => node.workspaceId === workspaceId)
    : undefined;
  const attention = treeNode?.subtreeAttention;
  const workStatus = detail.data?.currentWork?.status;
  const resolvedWorkStatus =
    workStatus === undefined
      ? null
      : resolveEnumLabel(WORK_LIFECYCLE_MAP, workStatus, t);
  const unknownAddresses =
    detail.data?.boundary.addresses.filter(
      (address) =>
        !resolveEnumLabel(RESOURCE_ADDRESS_TAG_MAP, address._tag, t).known,
    ) ?? [];
  return (
    <header className={styles.header}>
      <div className={styles.headerMain}>
        <div className={styles.idLine}>
          <h1 className="m-0 font-sans text-display font-semibold tracking-tight text-foreground">
            {treeNode?.name ?? t("views.workspace.titleFallback")}
          </h1>
          <TechnicalIdChip
            id={workspaceId}
            label={t("views.technicalId.workspace")}
          />
          {attention === undefined ? null : (
            <span className={styles.attentionRow}>
              {attention.attention > 0 ? (
                <Badge tone="attention">
                  {t("views.workspace.attentionBadge", {
                    count: attention.attention,
                  })}
                </Badge>
              ) : null}
              {attention.actionRequired > 0 ? (
                <Badge tone="danger">
                  {t("views.workspace.actionRequiredBadge", {
                    count: attention.actionRequired,
                  })}
                </Badge>
              ) : null}
            </span>
          )}
        </div>
        {detail.isPending ? (
          <Empty>{t("views.loading")}</Empty>
        ) : detail.isError ? (
          <ProblemCard problem={asProblem(detail.error)} />
        ) : (
          <>
            <div className={styles.metaLine}>
              {resolvedWorkStatus === null ? (
                <Badge tone="muted">{t("views.currentWork.empty")}</Badge>
              ) : (
                <EnumBadge
                  label={resolvedWorkStatus.label}
                  raw={resolvedWorkStatus.raw}
                  known={resolvedWorkStatus.known}
                  tone={
                    resolvedWorkStatus.known
                      ? statusTone(resolvedWorkStatus.raw)
                      : "muted"
                  }
                />
              )}
              <PermissionModeSwitch
                projectId={projectId}
                workspaceId={workspaceId}
                detail={detail.data}
              />
            </div>
            <p className={styles.purpose}>
              {detail.data.responsibility.purpose}
            </p>
            <div
              className={cn(
                styles.boundary,
                "flex flex-wrap items-center gap-1.5",
              )}
            >
              <span>{boundaryBrief(detail.data.boundary, t)}</span>
              {unknownAddresses.length > 0 ? (
                <details className="text-caption text-muted-foreground [&_summary]:cursor-pointer">
                  <summary>{t("views.technicalDetails")}</summary>
                  <MonoText>
                    {unknownAddresses
                      .map((address) => JSON.stringify(address))
                      .join(locale === "zh-CN" ? "；" : "; ")}
                  </MonoText>
                </details>
              ) : null}
            </div>
          </>
        )}
      </div>
      <ContextualGovernance
        projectId={projectId}
        workspaceName={treeNode?.name}
        currentWork={detail.data?.currentWork ?? null}
        onOpenSteer={onOpenSteer}
        onOpenAuth={onOpenAuth}
      />
    </header>
  );
}

function OverviewTab({
  projectId,
  workspaceId,
  onOpenAuth,
}: {
  readonly projectId: string;
  readonly workspaceId: WorkspaceId;
  readonly onOpenAuth: () => void;
}) {
  const { t } = useI18n();
  const detail = useViewQuery("workspace-detail", { workspaceId });
  const currentWork = useViewQuery("current-work", { workspaceId });
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as ProjectId,
  });
  const treeNode = Array.isArray(tree.data?.nodes)
    ? tree.data.nodes.find((node) => node.workspaceId === workspaceId)
    : undefined;
  const session = useSession();
  const queryClient = useQueryClient();
  const [candidateReadInvalidatedAt, setCandidateReadInvalidatedAt] = useState<
    number | null
  >(null);
  const [candidateReadNotice, setCandidateReadNotice] = useState<string | null>(
    null,
  );
  const refreshCandidateRead = (notice: string) => {
    setCandidateReadInvalidatedAt(detail.dataUpdatedAt);
    setCandidateReadNotice(notice);
    void queryClient.invalidateQueries({
      queryKey: ["view", "workspace-detail", { workspaceId }],
    });
  };
  const candidateRead = detail.data?.sandboxPolicyCandidateRead;
  const candidateReadIsFresh =
    candidateReadInvalidatedAt === null ||
    detail.dataUpdatedAt > candidateReadInvalidatedAt;
  const activeExecutionId =
    detail.data?.currentWork?.activeExecution?.executionId ??
    detail.data?.executionSummary?.executionId;
  const selfHealScenario = deriveWorkspaceSelfHealingScenario(detail.data);
  return (
    <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
      {selfHealScenario === null ? null : (
        <SelfHealingBlockCard
          scenario={selfHealScenario}
          projectId={projectId}
          workspaceId={workspaceId}
        />
      )}
      {currentWork.isPending ? (
        <Empty>{t("views.loading")}</Empty>
      ) : currentWork.isError ? (
        <ProblemCard problem={asProblem(currentWork.error)} />
      ) : (
        <CurrentWorkView
          work={currentWork.data ?? null}
          projectId={projectId}
          workspaceId={workspaceId}
        />
      )}
      {detail.isPending ? (
        <Empty>{t("views.loading")}</Empty>
      ) : detail.isError ? (
        <ProblemCard problem={asProblem(detail.error)} />
      ) : (
        <>
          <LocalPreviewCard
            projectId={projectId}
            workspaceId={workspaceId}
            workspaceName={treeNode?.name ?? t("views.workspace.titleFallback")}
            activeExecutionPresent={
              detail.data.currentWork?.activeExecution != null
            }
            projectedSource={detail.data}
          />
          <Card title={t("views.workspace.pendingWorks")}>
            {detail.data.pendingWorks.length === 0 ? (
              <Empty>{t("views.workspace.noPendingWorks")}</Empty>
            ) : (
              <ul className={styles.pendingList}>
                {detail.data.pendingWorks.map((work) => (
                  <li
                    key={work.workId}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <button
                      type="button"
                      className={styles.pendingRow}
                      onClick={() => {
                        navigate({
                          name: "work",
                          projectId,
                          workspaceId,
                          workId: work.workId,
                        });
                      }}
                    >
                      <span>{work.objective}</span>
                    </button>
                    <TechnicalIdChip
                      id={work.workId}
                      label={t("views.technicalId.work")}
                    />
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {detail.data.executionSummary == null ? null : (
            <Card title={t("views.workspace.executionSummary")}>
              <span className="flex flex-wrap items-center gap-2">
                <TechnicalIdChip
                  id={detail.data.executionSummary.executionId}
                  label={t("views.technicalId.execution")}
                />
                <TimeText at={detail.data.executionSummary.admittedAt} />
              </span>
              {detail.data.executionSummary.sandboxPolicy ===
              undefined ? null : (
                <SandboxPolicySummary
                  policy={detail.data.executionSummary.sandboxPolicy}
                />
              )}
            </Card>
          )}
          {candidateReadNotice === null ? null : (
            <p
              className={cn(
                "arbor-command-receipt",
                "m-0 p-[var(--arbor-space-2)_var(--arbor-space-3)] border-l-[3px] border-solid border-primary bg-accent text-foreground text-small [&_.arbor-mono]:text-muted-foreground [&_.arbor-mono]:ml-ui-1",
              )}
              role="status"
            >
              {candidateReadInvalidatedAt !== null && !candidateReadIsFresh
                ? t("views.workspace.candidateRefreshNotice", {
                    notice: candidateReadNotice,
                  })
                : candidateReadNotice}
              {candidateReadInvalidatedAt !== null && !candidateReadIsFresh ? (
                <Button
                  variant="quiet"
                  onClick={() =>
                    refreshCandidateRead(
                      t("views.workspace.reselectPolicyNotice"),
                    )
                  }
                >
                  {t("views.workspace.rereadCandidates")}
                </Button>
              ) : null}
            </p>
          )}
          {detail.data.workspaceSandboxAuthorization === undefined ? null : (
            <Card title={t("governance.forms.authCardTitle")}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-small text-muted-foreground">
                  {detail.data.workspaceSandboxAuthorization.current === null
                    ? t("governance.forms.authUninitializedDesc")
                    : detail.data.workspaceSandboxAuthorization.current
                          .state === "Granted"
                      ? t("governance.forms.authGrantedNote")
                      : detail.data.workspaceSandboxAuthorization.current
                            .state === "Revoked"
                        ? t("governance.forms.authRevokedNote")
                        : t("governance.forms.authNoneNote")}
                </span>
                <Button variant="quiet" onClick={onOpenAuth}>
                  {t("views.sheets.workspaceGovernance")}
                </Button>
              </div>
            </Card>
          )}
          {detail.data.workspaceSandboxAuthorization !== undefined ||
          candidateRead === undefined ||
          !candidateReadIsFresh ? null : activeExecutionId === undefined ? (
            <p role="alert">{t("views.workspace.missingActiveExecution")}</p>
          ) : (
            <DecideSandboxPolicyForm
              key={candidateReadKey(candidateRead)}
              projectId={projectId}
              workspaceId={workspaceId}
              executionId={activeExecutionId}
              actor={session.actor ?? ""}
              token={session.token ?? undefined}
              candidateRead={candidateRead}
              onSubmitted={() =>
                refreshCandidateRead(t("views.workspace.policySubmitted"))
              }
              onStaleReceipt={() =>
                refreshCandidateRead(t("views.workspace.policyStaleReset"))
              }
              onCandidateSelected={() => setCandidateReadNotice(null)}
              onAbandonRefetch={() => {
                void detail.refetch();
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

function DependencyTab({ workspaceId }: { readonly workspaceId: WorkspaceId }) {
  const { t } = useI18n();
  const query = useViewQuery("dependency-view", { workspaceId });
  if (query.isPending) {
    return <Empty>{t("views.loading")}</Empty>;
  }
  if (query.isError) {
    return <ProblemCard problem={asProblem(query.error)} />;
  }
  return <DependencyView res={query.data} />;
}

function VerificationTab({
  workspaceId,
}: {
  readonly workspaceId: WorkspaceId;
}) {
  const { t } = useI18n();
  const detail = useViewQuery("workspace-detail", { workspaceId });
  const workId = detail.data?.currentWork?.workId;
  const verification = useViewQuery("verification", workId ? { workId } : null);
  if (detail.isPending) {
    return <Empty>{t("views.loading")}</Empty>;
  }
  if (detail.isError) {
    return <ProblemCard problem={asProblem(detail.error)} />;
  }
  if (workId !== undefined) {
    if (verification.isPending) {
      return <Empty>{t("views.loading")}</Empty>;
    }
    if (verification.isError) {
      return (
        <ProblemCard
          problem={asProblem(verification.error)}
          onRetry={() => {
            void verification.refetch();
          }}
        />
      );
    }
    return (
      <VerificationView
        view={
          verification.data ?? detail.data.verification ?? EMPTY_VERIFICATION
        }
      />
    );
  }
  return (
    <VerificationView view={detail.data.verification ?? EMPTY_VERIFICATION} />
  );
}

function TranscriptTab({ workspaceId }: { readonly workspaceId: WorkspaceId }) {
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
    return <ProblemCard problem={asProblem(query.error)} />;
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

function InboxTab({ workspaceId }: { readonly workspaceId: WorkspaceId }) {
  const { t } = useI18n();
  const query = useViewQuery("inbox-view", { workspaceId });
  if (query.isPending) {
    return <Empty>{t("views.loading")}</Empty>;
  }
  if (query.isError) {
    return <ProblemCard problem={asProblem(query.error)} />;
  }
  return <InboxView res={query.data} />;
}

export function WorkspacePage({
  route,
}: {
  readonly route: Extract<Route, { name: "workspace" }>;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const { projectId, workspaceId, tab } = route;
  const workspaceIdTyped = workspaceId as WorkspaceId;
  const detail = useViewQuery("workspace-detail", {
    workspaceId: workspaceIdTyped,
  });
  const [sheetMode, setSheetMode] = useState<"steer" | "auth" | null>(null);
  const currentWork = detail.data?.currentWork ?? null;
  const canSteer = currentWork?.workId !== undefined;
  const workspaceAuth = detail.data?.workspaceSandboxAuthorization;
  const tabItems = WORKSPACE_TABS.map((key) => ({
    key,
    label: t(WORKSPACE_TAB_MAP[key]),
  }));
  const handleTabChange = (key: string): void => {
    if (!isWorkspaceTab(key)) {
      return;
    }
    navigate({ name: "workspace", projectId, workspaceId, tab: key });
  };
  return (
    <div className={styles.page}>
      <WorkspaceHeader
        projectId={projectId as ProjectId}
        workspaceId={workspaceIdTyped}
        onOpenSteer={() => setSheetMode("steer")}
        onOpenAuth={
          workspaceAuth !== undefined ? () => setSheetMode("auth") : undefined
        }
      />
      <Tabs
        items={tabItems}
        active={tab}
        onChange={handleTabChange}
        className="min-h-0 flex-1"
      >
        <div className={styles.tabPanel} key={workspaceId}>
          {tab === "overview" ? (
            <OverviewTab
              projectId={projectId}
              workspaceId={workspaceIdTyped}
              onOpenAuth={() => setSheetMode("auth")}
            />
          ) : tab === "dependencies" ? (
            <DependencyTab workspaceId={workspaceIdTyped} />
          ) : tab === "verification" ? (
            <VerificationTab workspaceId={workspaceIdTyped} />
          ) : tab === "transcript" ? (
            <TranscriptTab workspaceId={workspaceIdTyped} />
          ) : tab === "conversation" ? (
            <ConversationTab
              projectId={projectId}
              workspaceId={workspaceId}
              onOpenSteer={canSteer ? () => setSheetMode("steer") : undefined}
            />
          ) : (
            <InboxTab workspaceId={workspaceIdTyped} />
          )}
        </div>
      </Tabs>
      <Sheet
        open={
          (sheetMode === "steer" && canSteer) ||
          (sheetMode === "auth" && workspaceAuth !== undefined)
        }
        title={
          sheetMode === "auth"
            ? t("views.sheets.workspaceGovernance")
            : t("views.sheets.steerWork")
        }
        onClose={() => setSheetMode(null)}
        mobileFullscreen
      >
        {sheetMode === "steer" && currentWork?.workId !== undefined ? (
          <SteerWorkForm
            actor={session.actor ?? ""}
            projectId={projectId}
            workId={currentWork.workId}
            workspaceId={workspaceId}
            objective={currentWork.objective}
            expectedWorkRevision={currentWork.revision}
            token={session.token ?? undefined}
            onAbandonRefetch={() => {
              void detail.refetch();
            }}
            onSubmitted={() => {
              setSheetMode(null);
              void queryClient.invalidateQueries({ queryKey: ["view"] });
            }}
          />
        ) : null}
        {sheetMode === "auth" && workspaceAuth !== undefined ? (
          <WorkspaceSandboxAuthorizationForm
            projectId={projectId}
            workspaceId={workspaceId}
            actor={session.actor ?? ""}
            token={session.token ?? undefined}
            authorization={workspaceAuth}
            candidateRead={detail.data?.sandboxPolicyCandidateRead}
            onAbandonRefetch={() => {
              void detail.refetch();
            }}
            onSubmitted={() => {
              setSheetMode(null);
              void queryClient.invalidateQueries({
                queryKey: ["view", "workspace-detail", { workspaceId }],
              });
            }}
          />
        ) : null}
      </Sheet>
    </div>
  );
}

/** W-08 — contextual governance (frozen §5): SteerWork / StopExecution live
 * ONLY here and in Work/active-Execution contexts (never on the Tree). */
function ContextualGovernance({
  projectId,
  workspaceName,
  currentWork,
  onOpenSteer,
  onOpenAuth,
}: {
  readonly projectId: string;
  readonly workspaceName?: string | undefined;
  readonly currentWork: CurrentWorkSummary | null;
  readonly onOpenSteer: () => void;
  readonly onOpenAuth?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const onSubmitted = (_receipt: CommandReceiptView): void => {
    void queryClient.invalidateQueries({ queryKey: ["view"] });
  };
  const executionId = currentWork?.activeExecution?.executionId ?? null;
  const canSteer = currentWork?.workId !== undefined;
  return (
    <div className={styles.governance}>
      <span className={styles.governanceCaption}>
        {t("views.workspace.contextGovernance")}
      </span>
      <div className={styles.governanceActions}>
        <Button variant="quiet" disabled={!canSteer} onClick={onOpenSteer}>
          {t("views.workspace.steer")}
        </Button>
        {onOpenAuth === undefined ? null : (
          <Button variant="quiet" onClick={onOpenAuth}>
            {t("views.sheets.workspaceGovernance")}
          </Button>
        )}
        <StopExecutionForm
          actor={session.actor ?? ""}
          projectId={projectId}
          executionId={executionId ?? ""}
          workspaceName={workspaceName}
          token={session.token ?? undefined}
          triggerVariant="danger"
          triggerLabel={t("views.workspace.stop")}
          disabled={executionId === null}
          onSubmitted={onSubmitted}
          onAbandonRefetch={() => {
            void queryClient.invalidateQueries({ queryKey: ["view"] });
          }}
        />
      </div>
    </div>
  );
}
