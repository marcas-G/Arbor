import type {
  Problem,
  TreeViewNode,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { extractProjectedPreviewPorts } from "../api/hostDevtools.js";
import { problemFromUnknown } from "../api/transport.js";
import { useViewQuery } from "../api/useViewQuery.js";
import { fetchWorkspacePermissionMode } from "../api/workspacePermissionMode.js";
import { AcceptWorkOutcomeForm } from "../commands/forms/AcceptWorkOutcomeForm.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { SteerWorkForm } from "../commands/forms/SteerWorkForm.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import {
  type PermissionMode,
  PermissionModeSwitch,
  resolveWorkspacePermissionMode,
} from "../components/PermissionModeSwitch.js";
import { SegmentedControl } from "../components/SegmentedControl.js";
import { Sheet } from "../components/Sheet.js";
import {
  resolveEnumLabel,
  WORKSPACE_STATUS_MAP,
  WORKSPACE_TAB_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import {
  deriveWorkspaceSelfHealingScenario,
  SelfHealingBlockCard,
} from "../problems/SelfHealingBlockCard.js";
import { useSession } from "../session/SessionContext.js";
import { DependencyView } from "../views/DependencyView.js";
import { LocalPreviewCard } from "../views/LocalPreviewCard.js";
import { VerificationView } from "../views/VerificationView.js";
import { WorkDiffReviewPanel } from "../views/WorkDiffReviewPanel.js";
import { WorkPlanCard } from "../views/WorkPlanCard.js";
import { WorkspaceFileBrowser } from "../views/WorkspaceFileBrowser.js";
import { WorkspaceTerminalPanel } from "../views/WorkspaceTerminalPanel.js";

export type StudioInspectorTab =
  | "diff"
  | "verify"
  | "files"
  | "terminal"
  | "responsibility"
  | "preview";

function DualAxisAuthoritySummary({
  detail,
  permissionMode,
}: {
  readonly detail: WorkspaceDetailRes;
  readonly permissionMode: PermissionMode;
}) {
  const { t } = useI18n();
  const authCurrent = detail.workspaceSandboxAuthorization?.current;
  const rawSandboxCeiling = Reflect.get(detail, "sandboxCeiling");
  const rawPermissionCeiling = Reflect.get(detail, "permissionCeiling");
  const rawIsolationRoot = Reflect.get(detail, "isolationRoot");

  const sandboxLabel =
    typeof rawSandboxCeiling === "string"
      ? rawSandboxCeiling
      : authCurrent?.state === "Granted"
        ? authCurrent.profile
        : authCurrent?.state === "Revoked"
          ? "Revoked"
          : "—";

  const networkEnabled =
    authCurrent?.state === "Granted"
      ? authCurrent.networkPolicy.mode === "Enabled"
      : undefined;

  const permissionCeiling =
    typeof rawPermissionCeiling === "string" ? rawPermissionCeiling : undefined;

  const executionRootLabel =
    typeof rawIsolationRoot === "string"
      ? rawIsolationRoot
      : Array.isArray(detail.boundary?.addresses) &&
          detail.boundary.addresses.length > 0
        ? detail.boundary.addresses
            .slice(0, 2)
            .map((a) => `${a.resourceSpaceId}:${a.region}`)
            .join(", ")
        : "—";

  return (
    <section
      aria-label={t("studio.inspectorAuthorityHeading")}
      data-testid="inspector-dual-axis-authority"
      className="flex flex-col gap-1.5 rounded-md border border-solid border-border/60 bg-card/80 p-2.5 text-caption"
    >
      <strong className="font-sans text-caption font-semibold text-foreground">
        {t("studio.inspectorAuthorityHeading")}
      </strong>
      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="text-subtle">
            {t("studio.inspectorSandboxAxis")}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <Badge tone={sandboxLabel === "Revoked" ? "danger" : "sky"}>
              {sandboxLabel}
            </Badge>
            {networkEnabled !== undefined ? (
              <Badge tone={networkEnabled ? "attention" : "muted"}>
                {networkEnabled
                  ? t("studio.inspectorNetworkEnabled")
                  : t("studio.inspectorNetworkDisabled")}
              </Badge>
            ) : null}
          </div>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-subtle">{t("studio.inspectorModeAxis")}</span>
          <div className="flex flex-wrap items-center gap-1">
            <Badge tone={permissionMode === "Plan" ? "muted" : "leaf"}>
              {permissionMode}
            </Badge>
            {permissionCeiling !== undefined ? (
              <span className="font-mono text-subtle">
                / {permissionCeiling}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 border-0 border-t border-solid border-border/50 pt-1.5">
        <span className="shrink-0 text-subtle">
          {t("studio.inspectorRootAxis")}
        </span>
        <span
          className="truncate font-mono text-muted-foreground"
          title={executionRootLabel}
        >
          {executionRootLabel}
        </span>
      </div>
    </section>
  );
}

export function StudioInspector({
  projectId,
  node,
  onClose,
  inSheet = false,
}: {
  readonly projectId: string;
  readonly node: TreeViewNode | undefined;
  readonly onClose: () => void;
  readonly inSheet?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { actor, token } = useSession();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<StudioInspectorTab>("diff");
  const [acceptOpenForKey, setAcceptOpenForKey] = useState<string | null>(null);
  const [steerOpenForKey, setSteerOpenForKey] = useState<string | null>(null);
  const [diffSteerNoticeForKey, setDiffSteerNoticeForKey] = useState<
    string | null
  >(null);
  const diffSteerResolverRef = useRef<((committed: boolean) => void) | null>(
    null,
  );

  const workspaceId = node?.workspaceId ?? null;
  const currentWorkId = node?.currentWork?.workId ?? null;
  const activeWorkKey =
    workspaceId !== null && currentWorkId !== null
      ? `${workspaceId}:${currentWorkId}`
      : null;

  const diffSteer = useCommandSubmission({
    actor: actor ?? "",
    token: token ?? undefined,
    onSubmitted: (receipt) => {
      const committed = receipt.resolution === "Committed";
      if (committed && activeWorkKey !== null) {
        setDiffSteerNoticeForKey(activeWorkKey);
      }
      diffSteerResolverRef.current?.(committed);
      diffSteerResolverRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ["view"] });
    },
    onReleasePending: () => {
      diffSteerResolverRef.current?.(false);
      diffSteerResolverRef.current = null;
    },
  });

  const hasPreviewPorts =
    node !== undefined && extractProjectedPreviewPorts(node).length > 0;
  const activeTab: StudioInspectorTab =
    tab === "preview" && !hasPreviewPorts ? "diff" : tab;

  const detail = useViewQuery(
    "workspace-detail",
    workspaceId !== null && activeTab === "responsibility"
      ? { workspaceId: workspaceId as never }
      : null,
  );

  const dependencies = useViewQuery(
    "dependency-view",
    workspaceId !== null && activeTab === "responsibility"
      ? { workspaceId: workspaceId as never }
      : null,
  );

  const workDetail = useViewQuery(
    "work-detail",
    workspaceId !== null &&
      currentWorkId !== null &&
      (activeTab === "diff" || activeTab === "verify")
      ? {
          projectId: projectId as never,
          workspaceId: workspaceId as never,
          workId: currentWorkId as never,
        }
      : null,
  );

  const verification = useViewQuery(
    "verification",
    currentWorkId !== null && (activeTab === "diff" || activeTab === "verify")
      ? { workId: currentWorkId as never }
      : null,
  );

  const inspectorWorkPlan = workDetail.data?.plan;
  const hasInspectorPlan =
    inspectorWorkPlan !== undefined &&
    Array.isArray(inspectorWorkPlan.items) &&
    inspectorWorkPlan.items.length > 0;
  const modeQuery = useQuery({
    queryKey: ["workspace-permission-mode", workspaceId],
    staleTime: 0,
    enabled:
      token !== null &&
      workspaceId !== null &&
      (hasInspectorPlan || activeTab === "responsibility"),
    queryFn: ({ signal }) =>
      fetchWorkspacePermissionMode(workspaceId ?? "", token, signal),
  });
  const inspectorPermissionMode: PermissionMode =
    modeQuery.data?.effectiveMode ??
    modeQuery.data?.permissionMode ??
    resolveWorkspacePermissionMode(detail.data);

  const canSteerFromDiff =
    node?.currentWork?.workId !== undefined &&
    node.currentWork.status === "Open" &&
    workspaceId !== null &&
    actor !== null &&
    token !== null;

  const handleSteerFromDiff = canSteerFromDiff
    ? async (formattedGuidance: string): Promise<boolean> => {
        const targetWork = node.currentWork;
        const targetWorkId = targetWork?.workId;
        if (targetWork === undefined || targetWorkId === undefined) {
          return false;
        }
        setDiffSteerNoticeForKey(null);
        return await new Promise<boolean>((resolve) => {
          diffSteerResolverRef.current?.(false);
          diffSteerResolverRef.current = resolve;
          void diffSteer.submit("SteerWork", projectId, {
            workId: targetWorkId,
            workspaceId: node.workspaceId,
            steer: {
              severity: "Normal",
              urgency: "Normal",
              operation: {
                kind: "DirectionGuidance",
                guidance: formattedGuidance,
              },
            },
            expectedWorkRevision: targetWork.revision,
            provenance: { source: "HumanInput" },
          });
        });
      }
    : undefined;

  const canAccept =
    node?.currentWork?.workId !== undefined &&
    verification.data?.verificationId !== undefined &&
    verification.data.targetWorkRevision === node.currentWork.revision &&
    verification.data.verdict === "Pass" &&
    verification.data.acceptance === undefined;

  const selfHealScenario = deriveWorkspaceSelfHealingScenario(detail.data);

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
          inSheet ? "pb-2.5" : "min-h-10 px-3 py-1",
        )}
      >
        <SegmentedControl
          ariaLabel={t("studio.inspectorTabsAria")}
          size="sm"
          value={activeTab}
          onChange={setTab}
          options={[
            { value: "diff", label: t("studio.inspectorTabDiff") },
            { value: "verify", label: t("studio.inspectorTabVerify") },
            { value: "files", label: t("studio.inspectorTabFiles") },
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
        <div className="arbor-thin-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
          {/* Compact Selected Workspace Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 pb-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <strong className="truncate font-sans text-small font-semibold text-foreground">
                {node.name}
              </strong>
              <span className="text-border-strong" aria-hidden="true">
                ·
              </span>
              <span className="shrink-0 font-sans text-caption text-muted-foreground">
                {resolveEnumLabel(WORKSPACE_STATUS_MAP, node.status, t).label}
              </span>
            </div>
            {node.currentWork?.workId !== undefined &&
            node.currentWork.status === "Open" ? (
              <Button
                variant="quiet"
                className="min-h-6 h-6 px-2 py-0 text-caption font-medium text-foreground"
                onClick={() =>
                  setSteerOpenForKey(
                    `${node.workspaceId}:${node.currentWork?.workId ?? ""}`,
                  )
                }
              >
                <Icon name="sliders" size={12} />
                <span>{t("studio.steerActionButton")}</span>
              </Button>
            ) : null}
          </div>

          {activeTab === "diff" ? (
            <div className="flex flex-col gap-3">
              {currentWorkId === null ? (
                <div className="py-2">
                  <Empty>{t("views.workbench.noCurrentWork")}</Empty>
                </div>
              ) : (
                <>
                  {hasInspectorPlan &&
                  inspectorWorkPlan !== undefined &&
                  workspaceId !== null ? (
                    <WorkPlanCard
                      plan={inspectorWorkPlan}
                      projectId={projectId}
                      workspaceId={workspaceId}
                      permissionMode={inspectorPermissionMode}
                      workLifecycle={workDetail.data?.lifecycle}
                      workRevision={workDetail.data?.revision}
                      hasActiveExecution={
                        node.currentWork?.activeExecution != null
                      }
                    />
                  ) : null}
                  <WorkDiffReviewPanel
                    work={workDetail.data}
                    verification={verification.data}
                    verificationPending={verification.isPending}
                    verificationError={
                      verification.isError
                        ? (problemFromUnknown(verification.error) as Problem)
                        : null
                    }
                    onRetryVerification={() => void verification.refetch()}
                    onSteerGuidance={handleSteerFromDiff}
                    steeringWork={diffSteer.state.phase === "submitting"}
                    steerNotice={
                      activeWorkKey !== null &&
                      diffSteerNoticeForKey === activeWorkKey
                        ? t("studio.diffCommentsSteerSent")
                        : null
                    }
                    steerFeedback={
                      diffSteer.state.problem !== null ||
                      diffSteer.state.rejection !== null ||
                      diffSteer.state.abandonedNotice !== null ? (
                        <FormFeedback
                          state={diffSteer.state}
                          onRetry={() => void diffSteer.retryPending()}
                          onAbandon={() =>
                            diffSteer.abandonAndUnlock(() => {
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
                </>
              )}
            </div>
          ) : activeTab === "verify" ? (
            <div className="flex flex-col gap-3">
              {currentWorkId === null ? (
                <div className="py-2">
                  <Empty>{t("views.workbench.noCurrentWork")}</Empty>
                </div>
              ) : verification.isPending ? (
                <Empty>{t("views.loading")}</Empty>
              ) : verification.isError ? (
                <ProblemCard
                  problem={problemFromUnknown(verification.error)}
                  onRetry={() => void verification.refetch()}
                />
              ) : verification.data === undefined ? (
                <Empty>{t("devtoolsOps.diffReview.verifierNoData")}</Empty>
              ) : (
                <VerificationView view={verification.data} />
              )}
            </div>
          ) : activeTab === "files" ? (
            <WorkspaceFileBrowser
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              compact
            />
          ) : activeTab === "terminal" ? (
            <WorkspaceTerminalPanel
              key={node.workspaceId}
              workspaceId={node.workspaceId}
              token={token}
              compact
            />
          ) : activeTab === "responsibility" ? (
            <div className="flex flex-col divide-y divide-border/60">
              {selfHealScenario === null ? null : (
                <div className="pb-3">
                  <SelfHealingBlockCard
                    scenario={selfHealScenario}
                    projectId={projectId}
                    workspaceId={node.workspaceId}
                  />
                </div>
              )}
              <div className="flex flex-col gap-2.5 py-3 first:pt-0">
                <PermissionModeSwitch
                  projectId={projectId}
                  workspaceId={node.workspaceId}
                  detail={detail.data}
                />
                {detail.isPending ? (
                  <Empty>{t("views.loading")}</Empty>
                ) : detail.isError ? (
                  <ProblemCard
                    problem={problemFromUnknown(detail.error)}
                    onRetry={() => void detail.refetch()}
                  />
                ) : detail.data !== undefined ? (
                  <>
                    <DualAxisAuthoritySummary
                      detail={detail.data}
                      permissionMode={inspectorPermissionMode}
                    />
                    <p className="m-0 text-small leading-relaxed text-muted-foreground">
                      {detail.data.responsibility.purpose}
                    </p>
                  </>
                ) : null}
              </div>

              <div className="flex flex-col gap-2 pt-3">
                <strong className="font-sans text-caption font-semibold text-subtle">
                  {t(WORKSPACE_TAB_MAP.dependencies)}
                </strong>
                {dependencies.isPending ? (
                  <Empty>{t("views.loading")}</Empty>
                ) : dependencies.isError ? (
                  <ProblemCard
                    problem={problemFromUnknown(dependencies.error)}
                    onRetry={() => void dependencies.refetch()}
                  />
                ) : dependencies.data !== undefined ? (
                  <DependencyView res={dependencies.data} />
                ) : null}
              </div>
            </div>
          ) : (
            <LocalPreviewCard
              projectId={projectId}
              workspaceId={node.workspaceId}
              workspaceName={node.name}
              activeExecutionPresent={node.currentWork?.activeExecution != null}
              projectedSource={node}
              compact
            />
          )}
        </div>
      )}
      {node !== undefined &&
      node.currentWork?.workId !== undefined &&
      node.currentWork.status === "Open" ? (
        <Sheet
          open={
            steerOpenForKey === `${node.workspaceId}:${node.currentWork.workId}`
          }
          title={t("governance.forms.steerTitle")}
          onClose={() => setSteerOpenForKey(null)}
        >
          <SteerWorkForm
            key={`${node.workspaceId}:${node.currentWork.workId}`}
            actor={actor ?? ""}
            token={token ?? undefined}
            projectId={projectId}
            workspaceId={node.workspaceId}
            workId={node.currentWork.workId}
            objective={node.currentWork.objective}
            expectedWorkRevision={node.currentWork.revision}
            onSubmitted={() => {
              setSteerOpenForKey(null);
              void queryClient.invalidateQueries({ queryKey: ["view"] });
            }}
          />
        </Sheet>
      ) : null}
    </aside>
  );
}
