import type { WorkPlanItemStatus, WorkPlanView } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import type { PermissionMode } from "../components/PermissionModeSwitch.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { SessionContext } from "../session/SessionContext.js";
import type { Tone } from "../tokens.js";

function planStatusMeta(
  status: WorkPlanItemStatus,
  t: TranslateFn,
): { readonly label: string; readonly tone: Tone; readonly marker: string } {
  switch (status) {
    case "Completed":
      return {
        label: t("views.workPlan.statusCompleted"),
        tone: "leaf",
        marker: "✓",
      };
    case "InProgress":
      return {
        label: t("views.workPlan.statusInProgress"),
        tone: "sky",
        marker: "◔",
      };
    case "Blocked":
      return {
        label: t("views.workPlan.statusBlocked"),
        tone: "danger",
        marker: "!",
      };
    default:
      return {
        label: t("views.workPlan.statusPending"),
        tone: "muted",
        marker: "○",
      };
  }
}

export function WorkPlanCard({
  plan,
  projectId,
  workspaceId,
  permissionMode,
  workLifecycle,
  workRevision,
  hasActiveExecution = false,
  onPlanApproved,
}: {
  readonly plan: WorkPlanView;
  readonly projectId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  readonly workLifecycle?: string | undefined;
  readonly workRevision?: number | undefined;
  readonly hasActiveExecution?: boolean | undefined;
  readonly onPlanApproved?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const [approvedNotice, setApprovedNotice] = useState(false);

  const steerCommand = useCommandSubmission({
    actor: session?.actor ?? "user:local",
    token: session?.token ?? undefined,
    onSubmitted: (receipt) => {
      if (receipt.resolution !== "Committed") return;
      setApprovedNotice(true);
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
      onPlanApproved?.();
    },
  });

  const modeCommand = useCommandSubmission({
    actor: session?.actor ?? "user:local",
    token: session?.token ?? undefined,
    onSubmitted: (receipt) => {
      if (receipt.resolution !== "Committed") return;
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
      void queryClient?.invalidateQueries({
        queryKey: ["workspace-permission-mode"],
      });
      if (
        projectId !== undefined &&
        workspaceId !== undefined &&
        workLifecycle === "Open" &&
        !hasActiveExecution &&
        workRevision !== undefined
      ) {
        void steerCommand.submit("SteerWork", projectId, {
          workId: plan.workId,
          workspaceId,
          steer: {
            severity: "Normal",
            guidance:
              "Plan approved. Workspace switched to Ask mode; proceed with execution.",
          },
          expectedWorkRevision: workRevision,
          provenance: { source: "HumanInput" },
        });
      } else {
        setApprovedNotice(true);
        onPlanApproved?.();
      }
    },
  });

  const completedCount = plan.items.filter(
    (item) => item.status === "Completed",
  ).length;
  const showPlanApprovalHandoff =
    permissionMode === "Plan" &&
    projectId !== undefined &&
    workspaceId !== undefined &&
    !approvedNotice;

  return (
    <section
      aria-label={t("views.workPlan.heading")}
      className="flex flex-col gap-2.5 border-0 border-t border-solid border-border/60 pt-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 font-sans text-small font-semibold text-foreground">
          {t("views.workPlan.heading")}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="muted">
            {t("views.workPlan.revisionLabel", { revision: plan.revision })}
          </Badge>
          <span className="font-mono text-caption text-muted-foreground tabular-nums">
            {t("views.workPlan.progressCount", {
              completed: completedCount,
              total: plan.items.length,
            })}
          </span>
        </div>
      </div>

      <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
        {plan.items.map((item) => {
          const meta = planStatusMeta(item.status, t);
          return (
            <li
              key={item.itemId}
              className="flex items-start justify-between gap-2 rounded-sm border border-solid border-border/50 bg-surface-subtle/50 px-2.5 py-1.5 text-small"
            >
              <span className="flex min-w-0 items-start gap-2 text-foreground">
                <span
                  aria-hidden="true"
                  className="mt-0.5 inline-block w-3 shrink-0 text-center font-mono text-caption text-muted-foreground"
                >
                  {meta.marker}
                </span>
                <span
                  className={
                    item.status === "Completed"
                      ? "line-through text-muted-foreground"
                      : undefined
                  }
                >
                  {item.text}
                </span>
              </span>
              <Badge tone={meta.tone} className="shrink-0">
                {meta.label}
              </Badge>
            </li>
          );
        })}
      </ol>

      {showPlanApprovalHandoff ? (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-sm border border-solid border-primary/30 bg-accent/50 p-2.5 text-small text-foreground"
        >
          <p className="m-0 text-caption leading-relaxed text-muted-foreground">
            {t("views.workPlan.planModeBanner")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              className="min-h-7 px-3 py-1 text-caption"
              disabled={modeCommand.isLocked || steerCommand.isLocked}
              onClick={() => {
                void modeCommand.submit(
                  "SetWorkspacePermissionMode",
                  projectId,
                  {
                    workspaceId,
                    permissionMode: "Ask",
                    reason: "Plan approved by user",
                  },
                );
              }}
            >
              {modeCommand.state.phase === "submitting" ||
              steerCommand.state.phase === "submitting"
                ? t("views.workPlan.approving")
                : t("views.workPlan.approveAndExecute")}
            </Button>
          </div>
          <FormFeedback
            state={modeCommand.state}
            onRetry={modeCommand.retryPending}
            onAbandon={modeCommand.abandonAndUnlock}
          />
        </div>
      ) : null}

      {steerCommand.state.problem !== null ||
      steerCommand.state.rejection !== null ||
      steerCommand.state.abandonedNotice !== null ? (
        <FormFeedback
          state={steerCommand.state}
          onRetry={steerCommand.retryPending}
          onAbandon={steerCommand.abandonAndUnlock}
        />
      ) : null}

      {approvedNotice ? (
        <p role="status" className="m-0 text-caption text-accent-foreground">
          {t("views.workPlan.approvedNotice")}
        </p>
      ) : null}
    </section>
  );
}
