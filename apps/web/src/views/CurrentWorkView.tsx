/**
 * current-work view: single card, or empty state. The empty
 * state carries no "go select" action — selection is not a view concern (`02`).
 */
import type { CurrentWorkRes } from "@arbor/api-contracts";
import { navigate } from "../api/router.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import { resolveEnumLabel, WORK_LIFECYCLE_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, SandboxPolicySummary, TimeText } from "./shared.js";

export function CurrentWorkView({
  work,
  projectId,
  workspaceId,
}: {
  readonly work: CurrentWorkRes;
  readonly projectId?: string;
  readonly workspaceId?: string;
}) {
  const { t } = useI18n();
  if (work === null) {
    return <Empty>{t("views.currentWork.empty")}</Empty>;
  }
  const lifecycle = resolveEnumLabel(WORK_LIFECYCLE_MAP, work.status, t);
  return (
    <Card title={t("views.currentWork.cardTitle")}>
      <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
        <span>{work.objective}</span>
        <div className={cn("arbor-badge-row", "flex flex-wrap gap-ui-2")}>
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
            variant="quiet"
            onClick={() => {
              navigate({
                name: "work",
                projectId,
                workspaceId,
                workId: work.workId as string,
              });
            }}
          >
            <Icon name="arrow-up-right" size={15} />
            {t("views.currentWork.viewDetail")}
          </Button>
        )}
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
          </div>
        )}
      </div>
    </Card>
  );
}
