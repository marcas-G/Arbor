/**
 * current-work view: single card, or empty state. The empty
 * state carries no "go select" action — selection is not a view concern (`02`).
 */
import type { CurrentWorkRes } from "@arbor/api-contracts";
import { navigate } from "../api/router.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { Empty } from "../components/Empty.js";
import type { PermissionMode } from "../components/PermissionModeSwitch.js";
import { InlineToolActivityCard } from "../conversation/InlineToolActivityCard.js";
import { useExecutionProgress } from "../conversation/useConversationProgress.js";
import { resolveEnumLabel, WORK_LIFECYCLE_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, SandboxPolicySummary, TimeText } from "./shared.js";
import { WorkPlanCard } from "./WorkPlanCard.js";

export function CurrentWorkView({
  work,
  projectId,
  workspaceId,
  permissionMode,
}: {
  readonly work: CurrentWorkRes;
  readonly projectId?: string;
  readonly workspaceId?: string;
  readonly permissionMode?: PermissionMode;
}) {
  const { t } = useI18n();
  const progress = useExecutionProgress(
    work?.activeExecution?.executionId,
    work?.activeExecution != null,
  );
  if (work === null) {
    return <Empty>{t("views.currentWork.empty")}</Empty>;
  }
  const hasLiveActivity =
    progress !== null &&
    (progress.hasReasoning ||
      progress.stage === "thinking" ||
      progress.toolEvents.length > 0 ||
      progress.reasoningSummaries.length > 0);
  const lifecycle = resolveEnumLabel(WORK_LIFECYCLE_MAP, work.status, t);
  return (
    <Card title={t("views.currentWork.cardTitle")}>
      <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
        <span>{work.objective}</span>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className={cn(
              "arbor-badge-row",
              "flex flex-wrap items-center gap-ui-2",
            )}
          >
            <EnumBadge
              label={lifecycle.label}
              raw={lifecycle.raw}
              known={lifecycle.known}
              tone={lifecycle.known ? statusTone(lifecycle.raw) : "muted"}
            />
            <span className={cn("arbor-command-static", "text-subtle")}>
              {t("views.currentWork.autoUpdateHint")}
            </span>
          </div>
          {work.workId === undefined ||
          projectId === undefined ||
          workspaceId === undefined ? null : (
            <Button
              variant="secondary"
              className="min-h-7 px-2.5 py-1 text-caption"
              onClick={() => {
                navigate({
                  name: "work",
                  projectId,
                  workspaceId,
                  workId: work.workId as string,
                });
              }}
            >
              {t("views.currentWork.viewDetail")}
            </Button>
          )}
        </div>
        {work.activeExecution == null ? null : (
          <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
            <span
              className={cn(
                "arbor-kv-label",
                "text-muted-foreground font-sans text-caption",
              )}
            >
              {t("views.currentWork.running")}
            </span>
            <span>
              {t("views.currentWork.sincePrefix")}{" "}
              <TimeText at={work.activeExecution.admittedAt} />
            </span>
            {work.activeExecution.sandboxPolicy === undefined ? null : (
              <SandboxPolicySummary
                policy={work.activeExecution.sandboxPolicy}
              />
            )}
            {hasLiveActivity ? (
              <div className="mt-1">
                <InlineToolActivityCard
                  reasoningSummaries={progress.reasoningSummaries}
                  toolEvents={progress.toolEvents}
                  hasReasoning={progress.hasReasoning}
                  isThinkingLive={
                    progress.stage === "thinking" && !progress.text
                  }
                />
              </div>
            ) : null}
            {progress?.text ? (
              <p className="mt-1 line-clamp-3 text-caption text-muted-foreground">
                {progress.text}
              </p>
            ) : null}
          </div>
        )}
        {work.plan === undefined || work.plan.items.length === 0 ? null : (
          <WorkPlanCard
            plan={work.plan}
            projectId={projectId}
            workspaceId={workspaceId}
            permissionMode={permissionMode}
            workLifecycle={work.status}
            workRevision={work.revision}
            hasActiveExecution={work.activeExecution != null}
          />
        )}
      </div>
    </Card>
  );
}
