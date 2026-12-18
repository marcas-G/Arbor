import type { WorkDetailRes } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext } from "react";
import { DismissBlockerButton } from "../components/AttentionBlockerActions.js";
import { Card } from "../components/Card.js";
import { Empty } from "../components/Empty.js";
import type { PermissionMode } from "../components/PermissionModeSwitch.js";
import type { TechnicalDetailItem } from "../components/TechnicalIdChip.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import {
  BLOCKED_ACTION_DENIAL_MAP,
  BLOCKED_ACTION_KIND_MAP,
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
  VERIFICATION_VERDICT_MAP,
  WORK_LIFECYCLE_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import {
  deriveWorkSelfHealingScenario,
  SelfHealingBlockCard,
  type SelfHealingWorkBinding,
} from "../problems/SelfHealingBlockCard.js";
import { SessionContext } from "../session/SessionContext.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, TimeText } from "./shared.js";
import { WorkPlanCard } from "./WorkPlanCard.js";

/** Read-only rendering of the canonical Work Detail projection. */
export function WorkDetailView({
  view,
  workBinding,
  rootWorkspaceId,
  hideObjective = false,
  permissionMode,
  hasActiveExecution,
}: {
  readonly view: WorkDetailRes;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly rootWorkspaceId?: string | undefined;
  readonly hideObjective?: boolean | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  readonly hasActiveExecution?: boolean | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const selfHealScenario = deriveWorkSelfHealingScenario(view);
  const accepted = view.acceptedResult;
  const blocked = view.blockedEpisode;
  const terminalProviderFailure = view.terminalProviderFailure;

  const lifecycle =
    view.lifecycle === "Open" && accepted !== undefined
      ? {
          known: true,
          label: t("views.workDetail.acceptedPendingCompletion"),
          raw: "Open",
          tone: "attention" as const,
        }
      : (() => {
          const resolved = resolveEnumLabel(
            WORK_LIFECYCLE_MAP,
            view.lifecycle,
            t,
          );
          return {
            ...resolved,
            tone: resolved.known
              ? statusTone(resolved.raw)
              : ("muted" as const),
          };
        })();

  const providerFailure =
    terminalProviderFailure === undefined
      ? null
      : resolveEnumLabel(
          PROVIDER_FAILURE_CODE_MAP,
          terminalProviderFailure.failureCode,
          t,
        );

  const verdict =
    accepted === undefined
      ? null
      : resolveEnumLabel(VERIFICATION_VERDICT_MAP, accepted.verdict, t);

  return (
    <Card title={t("views.workDetail.cardTitle")}>
      <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
        <div className={cn("arbor-badge-row", "flex flex-wrap gap-ui-2")}>
          <EnumBadge
            label={lifecycle.label}
            raw={lifecycle.raw}
            known={lifecycle.known}
            tone={lifecycle.tone}
          />
        </div>
        {hideObjective ? null : (
          <h2 className="m-0 font-sans text-title font-semibold text-foreground">
            {view.objective}
          </h2>
        )}
        <dl className="m-0 grid grid-cols-2 gap-x-5 gap-y-3 border-0 border-t border-solid border-border/60 pt-3 max-[48rem]:grid-cols-1 [&>div]:min-w-0 [&_dt]:font-sans [&_dt]:text-caption [&_dt]:font-medium [&_dt]:text-subtle [&_dd]:m-0 [&_dd]:mt-1 [&_dd]:text-small [&_dd]:leading-relaxed [&_dd]:text-foreground">
          <div className="arbor-kv">
            <dt className="arbor-kv-label">{t("views.workDetail.why")}</dt>
            <dd>
              {view.why ? (
                view.why
              ) : (
                <span className="text-subtle">
                  {t("views.workDetail.whyEmpty")}
                </span>
              )}
            </dd>
          </div>
          <div className="arbor-kv">
            <dt className="arbor-kv-label">
              {t("views.workDetail.completionExpectation")}
            </dt>
            <dd>
              {view.completionExpectation ? (
                view.completionExpectation
              ) : (
                <span className="text-subtle">
                  {t("views.workDetail.completionExpectationEmpty")}
                </span>
              )}
            </dd>
          </div>
        </dl>
        {terminalProviderFailure === undefined ||
        providerFailure === null ? null : (
          <section
            aria-label={t("views.workDetail.providerFailureLabel")}
            role="status"
            className="flex flex-col gap-2 border-0 border-t border-l-2 border-solid border-t-border/60 border-l-destructive pt-3 pl-3"
          >
            <h3 className="m-0 font-sans text-small font-semibold text-foreground">
              {t("views.workDetail.providerFailureHeading")}
            </h3>
            <p className="m-0 text-small leading-relaxed text-muted-foreground">
              {t("views.workDetail.providerFailureHint")}
            </p>
            <div
              className={cn(
                "arbor-badge-row",
                "flex flex-wrap items-center gap-ui-2 text-caption text-muted-foreground",
              )}
            >
              <EnumBadge
                label={providerFailure.label}
                raw={providerFailure.raw}
                known={providerFailure.known}
                tone={
                  providerFailure.known
                    ? statusTone(providerFailure.raw)
                    : "muted"
                }
              />
              {terminalProviderFailure.workRevision === undefined ? null : (
                <span className="font-mono tabular-nums">
                  {t("views.revisionLabel", {
                    revision: terminalProviderFailure.workRevision,
                  })}
                </span>
              )}
              <TimeText at={terminalProviderFailure.occurredAt} />
            </div>
          </section>
        )}
        {blocked === undefined ? null : (
          <section
            aria-label={t("views.workDetail.blockedLabel")}
            role="status"
            className="flex flex-col gap-3 border-0 border-t border-l-2 border-solid border-t-border/60 border-l-attention pt-3 pl-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 font-sans text-small font-semibold text-foreground">
                {t("views.workDetail.blockedHeading")}
              </h3>
              <TechnicalIdChip
                id={blocked.sourceExecutionId}
                label={t("views.technicalId.execution")}
              />
            </div>
            <p className="m-0 text-small leading-relaxed text-muted-foreground">
              {t("views.workDetail.blockedHint")}
            </p>
            <div className="flex flex-col divide-y divide-border/60">
              {blocked.blockers.map((blocker) => (
                <article
                  key={blocker.blockerId}
                  className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0"
                >
                  <div
                    className={cn(
                      "arbor-badge-row",
                      "flex flex-wrap items-center justify-between gap-ui-2",
                    )}
                  >
                    <EnumBadge
                      label={t("views.workDetail.needsAction")}
                      tone="danger"
                    />
                    <TechnicalIdChip
                      id={blocker.blockerId}
                      label={t("views.technicalId.blocker")}
                    />
                  </div>
                  <p className="m-0 text-small leading-relaxed text-foreground">
                    {blocker.recoveryGuidance}
                  </p>
                  <DismissBlockerButton
                    row={{
                      source: "WorkEpisodeBlocked",
                      targetWorkspaceId: view.workspaceId,
                      blockerId: blocker.blockerId,
                      dedupKey: blocker.blockerId,
                    }}
                    token={session?.token}
                    onDismissed={() => {
                      void queryClient?.invalidateQueries({
                        queryKey: ["view"],
                      });
                    }}
                  />
                  <h4 className="m-0 font-sans text-caption font-medium text-subtle">
                    {t("views.workDetail.unresolvedDenials")}
                  </h4>
                  <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
                    {blocker.failedActions.map((action) => {
                      const actionKind = resolveEnumLabel(
                        BLOCKED_ACTION_KIND_MAP,
                        action.actionKind,
                        t,
                      );
                      const denial = resolveEnumLabel(
                        BLOCKED_ACTION_DENIAL_MAP,
                        action.denialCategory,
                        t,
                      );
                      const details: TechnicalDetailItem[] = [
                        {
                          label: t("views.technicalId.observation"),
                          value: action.observationRef,
                        },
                      ];
                      if (!actionKind.known) {
                        details.push({
                          label: t("views.technicalId.actionKind"),
                          value: actionKind.raw,
                        });
                      }
                      if (!denial.known) {
                        details.push({
                          label: t("views.technicalId.denialCategory"),
                          value: denial.raw,
                        });
                      }
                      return (
                        <li
                          key={action.actionId}
                          className="flex flex-col gap-1 py-2 text-small first:pt-0 last:pb-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-foreground">
                              {t("views.workDetail.failedActionPair", {
                                actionKind: actionKind.label,
                                denial: denial.label,
                              })}
                            </span>
                            <TechnicalIdChip
                              id={action.actionId}
                              label={t("views.technicalId.action")}
                              details={details}
                            />
                          </div>
                          <p className="m-0 font-mono text-caption text-muted-foreground wrap-anywhere">
                            {action.request}
                          </p>
                        </li>
                      );
                    })}
                  </ul>
                </article>
              ))}
            </div>
          </section>
        )}
        {accepted === undefined || verdict === null ? (
          <Empty>{t("views.workDetail.unaccepted")}</Empty>
        ) : (
          <section
            aria-label={t("views.workDetail.acceptanceResult")}
            className="flex flex-col gap-1.5 border-0 border-t border-solid border-border/60 pt-3"
          >
            <h3 className="m-0 font-sans text-caption font-medium text-subtle">
              {view.lifecycle === "Cancelled"
                ? t("views.workDetail.acceptanceHistory")
                : t("views.workDetail.acceptanceResult")}
            </h3>
            <div
              className={cn(
                "arbor-badge-row",
                "flex flex-wrap items-center gap-ui-2 text-small text-foreground",
              )}
            >
              <EnumBadge
                label={verdict.label}
                raw={verdict.raw}
                known={verdict.known}
                tone={verdict.known ? statusTone(verdict.raw) : "muted"}
              />
              <span>{t("views.workDetail.userConfirmed")}</span>
              <TimeText at={accepted.acceptedAt} />
            </div>
          </section>
        )}
        {view.plan === undefined || view.plan.items.length === 0 ? null : (
          <WorkPlanCard
            plan={view.plan}
            projectId={view.projectId}
            workspaceId={view.workspaceId}
            permissionMode={permissionMode}
            workLifecycle={view.lifecycle}
            workRevision={view.revision}
            hasActiveExecution={hasActiveExecution}
          />
        )}
        {selfHealScenario === null ? null : (
          <SelfHealingBlockCard
            scenario={selfHealScenario}
            projectId={view.projectId}
            workspaceId={view.workspaceId}
            rootWorkspaceId={rootWorkspaceId}
            workBinding={workBinding}
            showFailureBadge={false}
          />
        )}
      </div>
    </Card>
  );
}
