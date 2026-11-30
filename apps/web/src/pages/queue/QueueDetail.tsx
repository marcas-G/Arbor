import { navigate } from "../../api/router.js";
import { AcceptWorkOutcomeForm } from "../../commands/forms/AcceptWorkOutcomeForm.js";
import { RecordDecisionForm } from "../../commands/forms/RecordDecisionForm.js";
import {
  approvalTitle,
  ResolveControlApprovalForm,
} from "../../commands/forms/ResolveControlApprovalForm.js";
import { ResolveExecutableApprovalForm } from "../../commands/forms/ResolveExecutableApprovalForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { MonoText } from "../../components/MonoText.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import {
  resolveEnumLabel,
  SIDE_EFFECT_SEMANTICS_MAP,
} from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import type {
  ControlApprovalTarget,
  ExecutableApprovalTarget,
  GovernanceTarget,
} from "../../queue/governance-target.js";
import { EnumBadge, TimeText } from "../../views/shared.js";
import styles from "./queue.styles.js";

export type DecisionItem = {
  readonly type: "decision";
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly entryKey: string;
  readonly summary: string;
  readonly watermark: number;
  readonly target: GovernanceTarget;
};

export type AcceptanceItem = {
  readonly type: "acceptance";
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workId: string;
  readonly objective: string;
  readonly targetWorkRevision: number;
  readonly verificationId: string;
};

export type ControlApprovalItem = {
  readonly type: "control-approval";
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly entryKey: string;
  readonly summary: string;
  readonly watermark: number;
  readonly target: ControlApprovalTarget;
};

export type ExecutableApprovalItem = {
  readonly type: "executable-approval";
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly entryKey: string;
  readonly summary: string;
  readonly watermark: number;
  readonly target: ExecutableApprovalTarget;
};

export type QueueItem =
  | DecisionItem
  | AcceptanceItem
  | ControlApprovalItem
  | ExecutableApprovalItem;

export type ApprovedExecutableApprovalReceipt = {
  readonly approvalId: string;
  readonly executionId: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly commandId: string;
};

export const decisionSummary = (summary: string, t: TranslateFn): string => {
  const match =
    /^formation proposal "(.+)" revision \d+ awaiting human decision$/.exec(
      summary,
    );
  return match?.[1] === undefined
    ? summary
    : t("views.queuePage.decisionSummaryFormat", { name: match[1] });
};

export function QueueDetail({
  item,
  workspaceNames,
  projectId,
  actor,
  token,
  acceptanceOpen,
  lastReceipt,
  onOpenAcceptance,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly item: QueueItem | null;
  readonly workspaceNames: ReadonlyMap<string, string>;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly acceptanceOpen: boolean;
  readonly lastReceipt: CommandReceiptView | null;
  readonly onOpenAcceptance: () => void;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const listSeparator = locale === "zh-CN" ? "、" : ", ";
  if (item === null) {
    return <Empty>{t("views.queuePage.selectPrompt")}</Empty>;
  }
  const openTarget = (): void => {
    if (item.type === "executable-approval") {
      navigate({
        name: "workspace",
        projectId,
        workspaceId: item.workspaceId,
        tab: "overview",
      });
    } else if (item.type !== "acceptance") {
      navigate({
        name: "workspace",
        projectId,
        workspaceId: item.workspaceId,
        tab: "inbox",
      });
    } else {
      navigate({
        name: "work",
        projectId,
        workspaceId: item.workspaceId,
        workId: item.workId,
      });
    }
  };
  const sideEffectResolved =
    item.type === "executable-approval"
      ? resolveEnumLabel(
          SIDE_EFFECT_SEMANTICS_MAP,
          item.target.sideEffectSemantics,
          t,
        )
      : null;

  return (
    <div className={styles.detailContent}>
      <div className={styles.detailTopline}>
        <Badge tone={item.type === "acceptance" ? "leaf" : "attention"}>
          {item.type === "decision"
            ? t("views.queuePage.detailBadgeDecision")
            : item.type === "control-approval"
              ? t("views.queuePage.detailBadgeControlApproval")
              : item.type === "executable-approval"
                ? t("views.queuePage.detailBadgeExecutableApproval")
                : t("views.queuePage.detailBadgeAcceptance")}
        </Badge>
        <span className={styles.detailWorkspace}>{item.workspaceName}</span>
      </div>
      {item.type === "decision" ? (
        <>
          <h2>{decisionSummary(item.summary, t)}</h2>
          <RecordDecisionForm
            actor={actor}
            projectId={projectId}
            target={{
              proposalId: item.target.proposalId,
              proposalRevision: item.target.proposalRevision,
              summary: decisionSummary(item.summary, t),
            }}
            token={token}
            onSubmitted={onSubmitted}
            onAbandonRefetch={onAbandonRefetch}
          />
        </>
      ) : item.type === "control-approval" ? (
        <>
          <h2>{approvalTitle(item.summary, t)}</h2>
          <ResolveControlApprovalForm
            actor={actor}
            projectId={projectId}
            approvalId={item.target.approvalId}
            approvalRevision={item.target.approvalRevision}
            summary={item.summary}
            workspaceId={item.workspaceId}
            workspaceNames={workspaceNames}
            token={token}
            onSubmitted={onSubmitted}
            onAbandonRefetch={onAbandonRefetch}
          />
        </>
      ) : item.type === "executable-approval" ? (
        <>
          <h2>{item.target.toolName}</h2>
          <dl className={styles.targetList}>
            <div>
              <dt>{t("views.queuePage.toolVersionLabel")}</dt>
              <dd>
                <MonoText>{item.target.toolVersion}</MonoText>
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.executionLabel")}</dt>
              <dd>
                <TechnicalIdChip
                  id={item.target.executionId}
                  label={t("views.technicalId.execution")}
                  details={[
                    {
                      label: t("views.queuePage.sideEffectLabel"),
                      value: item.target.sideEffectSemantics,
                    },
                  ]}
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.targetResourcesLabel")}</dt>
              <dd>
                {item.target.targetResourceSpaceIds.join(listSeparator) ||
                  t("governance.common.none")}
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.capabilitiesLabel")}</dt>
              <dd>
                {item.target.capabilities.join(listSeparator) ||
                  t("governance.common.none")}
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.sideEffectLabel")}</dt>
              <dd>
                {sideEffectResolved !== null ? (
                  <EnumBadge
                    label={sideEffectResolved.label}
                    raw={sideEffectResolved.raw}
                    known={sideEffectResolved.known}
                    tone="muted"
                  />
                ) : null}
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.expiresAtLabel")}</dt>
              <dd>
                <TimeText at={item.target.expiresAt} />
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.actionDigestLabel")}</dt>
              <dd>
                <TechnicalIdChip
                  id={item.target.actionDigest}
                  label={t("views.technicalId.digest")}
                />
              </dd>
            </div>
          </dl>
          <section aria-label={t("views.queuePage.argumentsPreviewAria")}>
            <pre className={styles.approvalPreview}>
              {item.target.validatedArgumentsPreview}
            </pre>
          </section>
          {Date.parse(item.target.expiresAt) <= Date.now() ? (
            <p className={styles.expiredApproval} role="status">
              {t("views.queuePage.expiredNotice")}
            </p>
          ) : (
            <ResolveExecutableApprovalForm
              actor={actor}
              projectId={projectId}
              approvalId={item.target.approvalId}
              approvalRevision={item.target.revision}
              summary={item.summary}
              token={token}
              onSubmitted={onSubmitted}
              onAbandonRefetch={onAbandonRefetch}
            />
          )}
        </>
      ) : (
        <>
          <h2>{item.objective}</h2>
          <dl className={styles.targetList}>
            <div>
              <dt>{t("views.queuePage.workLabel")}</dt>
              <dd>
                <TechnicalIdChip
                  id={item.workId}
                  label={t("views.technicalId.work")}
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.targetRevisionLabel")}</dt>
              <dd>
                <MonoText>{item.targetWorkRevision}</MonoText>
              </dd>
            </div>
            <div>
              <dt>{t("views.queuePage.verificationLabel")}</dt>
              <dd>
                <TechnicalIdChip
                  id={item.verificationId}
                  label={t("views.technicalId.verification")}
                />
              </dd>
            </div>
          </dl>
          {acceptanceOpen ? (
            <AcceptWorkOutcomeForm
              actor={actor}
              projectId={projectId}
              workId={item.workId}
              targetWorkRevision={item.targetWorkRevision}
              verificationId={item.verificationId}
              token={token}
              onSubmitted={onSubmitted}
              onAbandonRefetch={onAbandonRefetch}
            />
          ) : (
            <Button variant="primary" onClick={onOpenAcceptance}>
              <Icon name="check" size={15} />
              {t("views.queuePage.acceptButton")}
            </Button>
          )}
        </>
      )}
      <Button variant="quiet" onClick={openTarget}>
        <Icon name="arrow-up-right" size={15} />
        {item.type === "acceptance"
          ? t("views.queuePage.openWorkVerification")
          : item.type === "executable-approval"
            ? t("views.queuePage.openWorkspacePolicy")
            : t("views.queuePage.openWorkspaceInbox")}
      </Button>
      {lastReceipt === null ? null : (
        <p
          className={
            lastReceipt.resolution === "Committed"
              ? styles.receiptCommitted
              : styles.receiptRejected
          }
          role="status"
        >
          {lastReceipt.resolution === "Committed"
            ? t("views.queuePage.receiptCommitted")
            : t("views.queuePage.receiptRejected")}
        </p>
      )}
    </div>
  );
}
