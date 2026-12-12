import type {
  CurrentWorkSummary,
  VerificationRes,
  WorkPlanView,
} from "@arbor/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useViewQuery } from "../api/useViewQuery.js";
import { fetchWorkspacePermissionMode } from "../api/workspacePermissionMode.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import type { PermissionMode } from "../components/PermissionModeSwitch.js";
import { InlineToolActivityCard } from "../conversation/InlineToolActivityCard.js";
import { useExecutionProgress } from "../conversation/useConversationProgress.js";
import { resolveEnumLabel, WORK_LIFECYCLE_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { useSession } from "../session/SessionContext.js";
import { statusTone, type Tone } from "../tokens.js";
import { WorkPlanCard } from "../views/WorkPlanCard.js";

function resolveWorkBarBadge(input: {
  readonly status: CurrentWorkSummary["status"];
  readonly revision: CurrentWorkSummary["revision"];
  readonly activeExecutionPresent: boolean;
  readonly verification: VerificationRes | undefined;
  readonly t: TranslateFn;
}): {
  readonly label: string;
  readonly tone: Tone;
  readonly canAccept: boolean;
} {
  const { status, revision, activeExecutionPresent, verification, t } = input;
  const hasValidVerification =
    verification != null &&
    typeof verification === "object" &&
    typeof verification.verdict === "string" &&
    verification.targetWorkRevision === revision;
  const canAccept =
    hasValidVerification &&
    verification.verdict === "Pass" &&
    verification.acceptance === undefined;
  if (canAccept) {
    return {
      label: t("studio.activeWorkVerifyPass"),
      tone: "leaf",
      canAccept: true,
    };
  }
  if (hasValidVerification && verification.verdict === "Fail") {
    return {
      label: t("studio.activeWorkVerifyFail"),
      tone: "danger",
      canAccept: false,
    };
  }
  if (activeExecutionPresent) {
    return {
      label: t("studio.activeWorkLiveRunning"),
      tone: "sky",
      canAccept: false,
    };
  }
  const lifecycle = resolveEnumLabel(WORK_LIFECYCLE_MAP, status, t);
  return {
    label: lifecycle.label,
    tone: lifecycle.known ? statusTone(lifecycle.raw) : "muted",
    canAccept: false,
  };
}

export function StudioActiveWorkBar({
  projectId,
  workspaceId,
  treeCurrentWork,
  isConversationStreaming,
  onOpenInspector,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly treeCurrentWork: CurrentWorkSummary;
  readonly isConversationStreaming: boolean;
  readonly onOpenInspector?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { token, reportUnauthenticated } = useSession();
  const [planExpandedOverride, setPlanExpandedOverride] = useState<
    boolean | null
  >(null);

  const currentWorkQuery = useViewQuery("current-work", {
    workspaceId: workspaceId as never,
  });

  const projectedWork: CurrentWorkSummary | undefined =
    currentWorkQuery.data != null &&
    typeof currentWorkQuery.data === "object" &&
    typeof currentWorkQuery.data.objective === "string"
      ? currentWorkQuery.data
      : undefined;

  const effectiveWork: CurrentWorkSummary = projectedWork ?? treeCurrentWork;
  const workId = effectiveWork.workId ?? treeCurrentWork.workId;
  const activeExecutionId =
    effectiveWork.activeExecution?.executionId ??
    treeCurrentWork.activeExecution?.executionId;

  const verificationQuery = useViewQuery(
    "verification",
    workId !== undefined ? { workId: workId as never } : null,
  );

  const rawPlan = effectiveWork.plan;
  const effectivePlan: WorkPlanView | undefined =
    rawPlan !== undefined &&
    Array.isArray(rawPlan.items) &&
    rawPlan.items.length > 0
      ? rawPlan
      : undefined;
  const hasPlan = effectivePlan !== undefined;

  const modeQuery = useQuery({
    queryKey: ["workspace-permission-mode", workspaceId],
    staleTime: 0,
    enabled: token !== null && hasPlan,
    queryFn: ({ signal }) =>
      fetchWorkspacePermissionMode(
        workspaceId,
        token,
        signal,
        reportUnauthenticated,
      ),
  });
  const permissionMode: PermissionMode | undefined =
    modeQuery.data?.effectiveMode ?? modeQuery.data?.permissionMode;

  const executionProgress = useExecutionProgress(
    activeExecutionId,
    activeExecutionId !== undefined && !isConversationStreaming,
  );

  const hasLiveExecutionActivity =
    executionProgress !== null &&
    (executionProgress.hasReasoning ||
      executionProgress.stage === "thinking" ||
      executionProgress.toolEvents.length > 0 ||
      executionProgress.reasoningSummaries.length > 0 ||
      executionProgress.text.length > 0);

  const badge = resolveWorkBarBadge({
    status: effectiveWork.status,
    revision: effectiveWork.revision,
    activeExecutionPresent: activeExecutionId !== undefined,
    verification: verificationQuery.data,
    t,
  });

  const completedPlanCount =
    effectivePlan?.items.filter((item) => item.status === "Completed").length ??
    0;
  const isPlanExpanded =
    hasPlan && (planExpandedOverride ?? permissionMode === "Plan");

  return (
    <section
      aria-label={t("studio.activeWorkBarLabel")}
      data-testid="studio-active-work-bar"
      className="border-0 border-b border-solid border-border/60 bg-rail/35 px-ui-4 py-2 sm:px-6"
    >
      <div className="mx-auto flex w-full max-w-[64rem] flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Badge tone={badge.tone} className="shrink-0">
              {badge.label}
            </Badge>
            <span
              className="truncate font-sans text-small font-medium text-foreground"
              title={effectiveWork.objective}
            >
              {effectiveWork.objective}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {effectivePlan !== undefined ? (
              <Button
                type="button"
                variant="quiet"
                aria-expanded={isPlanExpanded}
                className="min-h-6 h-6 px-2 py-0 font-mono text-caption tabular-nums"
                onClick={() => setPlanExpandedOverride(!isPlanExpanded)}
              >
                <Icon
                  name={isPlanExpanded ? "chevron-up" : "chevron-down"}
                  size={11}
                />
                <span>
                  {t("studio.activeWorkPlanToggle", {
                    completed: completedPlanCount,
                    total: effectivePlan.items.length,
                  })}
                </span>
              </Button>
            ) : null}
            {onOpenInspector !== undefined ? (
              <Button
                type="button"
                variant={badge.canAccept ? "primary" : "quiet"}
                className="min-h-6 h-6 px-2 py-0 text-caption"
                onClick={onOpenInspector}
              >
                {badge.canAccept
                  ? t("studio.inspectorAcceptCta")
                  : t("studio.openChangesAndVerify")}
              </Button>
            ) : null}
          </div>
        </div>

        {hasLiveExecutionActivity ? (
          <div className="flex flex-col gap-1 pl-0.5">
            <InlineToolActivityCard
              reasoningSummaries={executionProgress.reasoningSummaries}
              toolEvents={executionProgress.toolEvents}
              hasReasoning={executionProgress.hasReasoning}
              isThinkingLive={
                executionProgress.stage === "thinking" &&
                executionProgress.text.length === 0
              }
            />
            {executionProgress.text.length > 0 ? (
              <p className="m-0 line-clamp-2 text-caption leading-relaxed text-muted-foreground">
                {executionProgress.text}
              </p>
            ) : null}
          </div>
        ) : null}

        {isPlanExpanded && effectivePlan !== undefined ? (
          <WorkPlanCard
            plan={effectivePlan}
            projectId={projectId}
            workspaceId={workspaceId}
            permissionMode={permissionMode}
            workLifecycle={effectiveWork.status}
            workRevision={effectiveWork.revision}
            hasActiveExecution={activeExecutionId !== undefined}
            onPlanApproved={() => setPlanExpandedOverride(false)}
          />
        ) : null}
      </div>
    </section>
  );
}
