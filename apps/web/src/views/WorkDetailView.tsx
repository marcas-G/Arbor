import type { WorkDetailRes } from "@arbor/api-contracts";
import { Card } from "../components/Card.js";
import { Empty } from "../components/Empty.js";
import {
  type TechnicalDetailItem,
  TechnicalIdChip,
} from "../components/TechnicalIdChip.js";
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
import { statusTone } from "../tokens.js";
import { EnumBadge, TimeText } from "./shared.js";

/** Read-only rendering of the canonical Work Detail projection. */
export function WorkDetailView({
  view,
  workBinding,
  rootWorkspaceId,
}: {
  readonly view: WorkDetailRes;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly rootWorkspaceId?: string | undefined;
}) {
  const { t } = useI18n();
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
        <h2>{view.objective}</h2>
        <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
          <span
            className={cn(
              "arbor-kv-label",
              "text-muted-foreground font-sans text-caption",
            )}
          >
            {t("views.workDetail.why")}
          </span>
          <span>
            {view.why || <Empty>{t("views.workDetail.whyEmpty")}</Empty>}
          </span>
        </div>
        <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
          <span
            className={cn(
              "arbor-kv-label",
              "text-muted-foreground font-sans text-caption",
            )}
          >
            {t("views.workDetail.completionExpectation")}
          </span>
          <span>
            {view.completionExpectation || (
              <Empty>{t("views.workDetail.completionExpectationEmpty")}</Empty>
            )}
          </span>
        </div>
        {terminalProviderFailure === undefined ||
        providerFailure === null ? null : (
          <section
            aria-label={t("views.workDetail.providerFailureLabel")}
            role="status"
          >
            <h3>{t("views.workDetail.providerFailureHeading")}</h3>
            <p>{t("views.workDetail.providerFailureHint")}</p>
            <div className={cn("arbor-badge-row", "flex flex-wrap gap-ui-2")}>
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
                <span>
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
          >
            <h3>{t("views.workDetail.blockedHeading")}</h3>
            <p>{t("views.workDetail.blockedHint")}</p>
            <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
              <span
                className={cn(
                  "arbor-kv-label",
                  "text-muted-foreground font-sans text-caption",
                )}
              >
                {t("views.workDetail.executionRecord")}
              </span>
              <TechnicalIdChip
                id={blocked.sourceExecutionId}
                label={t("views.technicalId.execution")}
              />
            </div>
            {blocked.blockers.map((blocker) => (
              <article key={blocker.blockerId}>
                <div
                  className={cn("arbor-badge-row", "flex flex-wrap gap-ui-2")}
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
                <p>{blocker.recoveryGuidance}</p>
                <h4>{t("views.workDetail.unresolvedDenials")}</h4>
                <ul>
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
                      <li key={action.actionId}>
                        <span>
                          {t("views.workDetail.failedActionPair", {
                            actionKind: actionKind.label,
                            denial: denial.label,
                          })}
                        </span>
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <TechnicalIdChip
                            id={action.actionId}
                            label={t("views.technicalId.action")}
                            details={details}
                          />
                        </div>
                        <p>{action.request}</p>
                      </li>
                    );
                  })}
                </ul>
              </article>
            ))}
          </section>
        )}
        {accepted === undefined || verdict === null ? (
          <Empty>{t("views.workDetail.unaccepted")}</Empty>
        ) : (
          <section aria-label={t("views.workDetail.acceptanceResult")}>
            <h3>
              {view.lifecycle === "Cancelled"
                ? t("views.workDetail.acceptanceHistory")
                : t("views.workDetail.acceptanceResult")}
            </h3>
            <div className={cn("arbor-badge-row", "flex flex-wrap gap-ui-2")}>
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
