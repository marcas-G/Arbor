import type {
  AttentionRow,
  ClarificationRequestDto,
  InlineToolEventSummary,
  ToolProposalDetails,
  TranscriptRes,
} from "@arbor/api-contracts";
import { navigate, navigateToStudio } from "../../api/router.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { AcceptWorkOutcomeForm } from "../../commands/forms/AcceptWorkOutcomeForm.js";
import { RecordDecisionForm } from "../../commands/forms/RecordDecisionForm.js";
import {
  approvalTitle,
  ResolveControlApprovalForm,
} from "../../commands/forms/ResolveControlApprovalForm.js";
import { ResolveExecutableApprovalForm } from "../../commands/forms/ResolveExecutableApprovalForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { ClearExpiredExecutableApprovalButton } from "../../components/AttentionQuickButtons.js";
import { AttentionResolutionActions } from "../../components/AttentionResolutionActions.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { MonoText } from "../../components/MonoText.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { ClarificationCard } from "../../conversation/ClarificationCard.js";
import { extractTransparentApprovalDetails } from "../../conversation/inline-approval-details.js";
import { resolveProposalDetailsFromTool } from "../../conversation/ToolCallDetailView.js";
import {
  ATTENTION_SOURCE_LABEL_MAP,
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
  SIDE_EFFECT_SEMANTICS_MAP,
} from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import type { SelfHealingWorkBinding } from "../../problems/SelfHealingBlockCard.js";
import type {
  ControlApprovalTarget,
  ExecutableApprovalTarget,
  GovernanceTarget,
} from "../../queue/governance-target.js";
import { formatAttentionRowSummary } from "../../studio/WorkspaceActivationActionBar.js";
import { statusTone } from "../../tokens.js";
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
  readonly proposalDetails?: ToolProposalDetails | undefined;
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

export type AttentionActionItem = {
  readonly type: "attention-action";
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workId?: string | undefined;
  readonly row: AttentionRow;
};

export type ClarificationItem = {
  readonly type: "clarification";
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly request: ClarificationRequestDto;
};

export type QueueItem =
  | DecisionItem
  | AcceptanceItem
  | ControlApprovalItem
  | ExecutableApprovalItem
  | AttentionActionItem
  | ClarificationItem;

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

const extractProposalNameFromSummary = (summary: string): string | null => {
  const match =
    /^formation proposal "(.+)" revision \d+ awaiting human decision$/.exec(
      summary,
    );
  return match?.[1] ?? null;
};

const extractToolsFromTranscriptEntry = (
  entry: TranscriptRes["entries"][number] | undefined,
): ReadonlyArray<InlineToolEventSummary> => {
  if (
    entry === undefined ||
    (entry.kind !== "AssistantConversationTurn" &&
      entry.kind !== "HumanConversationTurn")
  ) {
    return [];
  }
  const candidate = entry as {
    readonly trace?: {
      readonly toolCalls?: ReadonlyArray<InlineToolEventSummary>;
    };
    readonly toolEvents?: ReadonlyArray<InlineToolEventSummary>;
  };
  return [
    ...(candidate.trace?.toolCalls ?? []),
    ...(candidate.toolEvents ?? []),
  ];
};

export const findProposalDetailsInTranscript = (
  transcript: TranscriptRes | undefined,
  proposalId: string,
  summary: string,
): ToolProposalDetails | undefined => {
  const entries = transcript?.entries;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const fallbackName = extractProposalNameFromSummary(summary);
  let nameMatch: ToolProposalDetails | undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const tools = extractToolsFromTranscriptEntry(entries[i]);
    for (let j = tools.length - 1; j >= 0; j -= 1) {
      const tool = tools[j];
      if (tool === undefined) continue;
      const details = resolveProposalDetailsFromTool(tool);
      if (details === undefined) continue;
      if (details.proposalId === proposalId) {
        return details;
      }
      if (
        nameMatch === undefined &&
        fallbackName !== null &&
        details.workspaceName === fallbackName
      ) {
        nameMatch = details;
      }
    }
  }
  return nameMatch;
};

export function QueueDetail({
  item,
  workspaceNames,
  rootWorkspaceId,
  workBinding,
  projectId,
  actor,
  token,
  embedded = false,
  acceptanceOpen,
  lastReceipt,
  onOpenAcceptance,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly item: QueueItem | null;
  readonly workspaceNames: ReadonlyMap<string, string>;
  readonly rootWorkspaceId?: string | undefined;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly embedded?: boolean | undefined;
  readonly acceptanceOpen: boolean;
  readonly lastReceipt: CommandReceiptView | null;
  readonly onOpenAcceptance: () => void;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const listSeparator = locale === "zh-CN" ? "、" : ", ";
  const decisionTranscript = useViewQuery(
    "transcript",
    item?.type === "decision"
      ? { workspaceId: item.workspaceId as never, limit: 50 }
      : null,
  );
  if (item === null) {
    return <Empty>{t("views.queuePage.selectPrompt")}</Empty>;
  }
  const proposalDetails =
    item.type === "decision"
      ? (item.proposalDetails ??
        findProposalDetailsInTranscript(
          decisionTranscript.data,
          item.target.proposalId,
          item.summary,
        ))
      : undefined;
  const openTarget = (): void => {
    if (item.type === "acceptance") {
      navigate({
        name: "work",
        projectId,
        workspaceId: item.workspaceId,
        workId: item.workId,
      });
      return;
    }
    navigateToStudio(projectId, {
      stream: item.workspaceId,
      inspect: item.workspaceId,
      inspector: true,
    });
  };
  const sideEffectResolved =
    item.type === "executable-approval"
      ? resolveEnumLabel(
          SIDE_EFFECT_SEMANTICS_MAP,
          item.target.sideEffectSemantics,
          t,
        )
      : null;
  const attentionSourceResolved =
    item.type === "attention-action"
      ? resolveEnumLabel(ATTENTION_SOURCE_LABEL_MAP, item.row.source, t)
      : null;
  const attentionProviderFailure =
    item.type === "attention-action" &&
    item.row.terminalProviderFailure !== undefined
      ? resolveEnumLabel(
          PROVIDER_FAILURE_CODE_MAP,
          item.row.terminalProviderFailure.failureCode,
          t,
        )
      : null;
  return (
    <div className={styles.detailContent}>
      {embedded ? null : (
        <div className={styles.detailTopline}>
          <Badge
            tone={
              item.type === "acceptance"
                ? "leaf"
                : item.type === "attention-action"
                  ? "danger"
                  : item.type === "clarification"
                    ? "sky"
                    : "attention"
            }
          >
            {item.type === "decision"
              ? t("views.queuePage.detailBadgeDecision")
              : item.type === "control-approval"
                ? t("views.queuePage.detailBadgeControlApproval")
                : item.type === "executable-approval"
                  ? t("views.queuePage.detailBadgeExecutableApproval")
                  : item.type === "attention-action"
                    ? t("views.queuePage.detailBadgeAttentionAction")
                    : item.type === "clarification"
                      ? t("views.queuePage.detailBadgeClarification")
                      : t("views.queuePage.detailBadgeAcceptance")}
          </Badge>
          <span className={styles.detailWorkspace}>{item.workspaceName}</span>
        </div>
      )}
      {item.type === "decision" ? (
        <>
          <h2>{decisionSummary(item.summary, t)}</h2>
          {proposalDetails !== undefined ? (
            <dl
              className={styles.targetList}
              data-testid="proposal-structured-details"
            >
              {proposalDetails.formationDepthHint !== undefined ? (
                <div>
                  <dt>{t("views.queuePage.proposalDepthHintLabel")}</dt>
                  <dd>
                    <Badge
                      tone={
                        proposalDetails.formationDepthHint === "Recursive"
                          ? "sky"
                          : "muted"
                      }
                    >
                      {proposalDetails.formationDepthHint === "Recursive"
                        ? t("studio.toolProposalDepthRecursive")
                        : t("studio.toolProposalDepthSingle")}
                    </Badge>
                  </dd>
                </div>
              ) : null}
              {proposalDetails.plannedSubdivisions &&
              proposalDetails.plannedSubdivisions.length > 0 ? (
                <div className="md:col-span-2">
                  <dt>
                    {t("views.queuePage.proposalPlannedSubdivisionsLabel")}
                  </dt>
                  <dd>
                    <div className="flex flex-wrap gap-1">
                      {proposalDetails.plannedSubdivisions.map((sub) => (
                        <span
                          key={sub}
                          className="rounded-xs border border-solid border-border/65 bg-surface-subtle/80 px-1.5 py-0.5 font-sans text-caption text-foreground"
                        >
                          {sub}
                        </span>
                      ))}
                    </div>
                  </dd>
                </div>
              ) : null}
              {proposalDetails.purpose ? (
                <div className="md:col-span-2">
                  <dt>{t("views.queuePage.proposalPurposeLabel")}</dt>
                  <dd className="leading-[1.65]">{proposalDetails.purpose}</dd>
                </div>
              ) : null}
              {proposalDetails.includes &&
              proposalDetails.includes.length > 0 ? (
                <div>
                  <dt>{t("views.queuePage.proposalIncludesLabel")}</dt>
                  <dd>
                    <MonoText>
                      {proposalDetails.includes.join(listSeparator)}
                    </MonoText>
                  </dd>
                </div>
              ) : null}
              {proposalDetails.excludes &&
              proposalDetails.excludes.length > 0 ? (
                <div>
                  <dt>{t("views.queuePage.proposalExcludesLabel")}</dt>
                  <dd>
                    <MonoText>
                      {proposalDetails.excludes.join(listSeparator)}
                    </MonoText>
                  </dd>
                </div>
              ) : null}
              {proposalDetails.initialPrompt ? (
                <div className="md:col-span-2">
                  <dt>{t("views.queuePage.proposalInitialPromptLabel")}</dt>
                  <dd className="mt-1">
                    <div className="arbor-thin-scroll max-h-56 overflow-y-auto rounded-md border border-solid border-border/60 bg-surface-subtle/60 px-3 py-2">
                      <MarkdownContent
                        content={proposalDetails.initialPrompt}
                        className="text-caption leading-[1.6]"
                      />
                    </div>
                  </dd>
                </div>
              ) : null}
              {proposalDetails.rationale ? (
                <div className="md:col-span-2">
                  <dt>{t("views.queuePage.proposalRationaleLabel")}</dt>
                  <dd className="leading-[1.65]">
                    {proposalDetails.rationale}
                  </dd>
                </div>
              ) : null}
            </dl>
          ) : null}
          <RecordDecisionForm
            actor={actor}
            projectId={projectId}
            workspaceId={item.workspaceId}
            embedded={embedded}
            target={{
              proposalId: item.target.proposalId,
              proposalRevision: item.target.proposalRevision,
              summary: decisionSummary(item.summary, t),
              proposalName:
                proposalDetails?.workspaceName ??
                extractProposalNameFromSummary(item.summary) ??
                item.summary,
              ...(proposalDetails !== undefined ? { proposalDetails } : {}),
            }}
            token={token}
            transcript={decisionTranscript.data}
            onOpenConversation={openTarget}
            onSubmitted={onSubmitted}
            onAbandonRefetch={onAbandonRefetch}
          />
        </>
      ) : item.type === "control-approval" ? (
        <>
          <h2>{approvalTitle(item.summary, t, { locale, workspaceNames })}</h2>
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
          <span className="sr-only">
            {`${item.target.executionId} ${item.target.actionDigest} ${item.target.sideEffectSemantics}`}
          </span>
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
            <pre
              className={`${styles.approvalPreview} arbor-thin-scroll max-h-48 overflow-y-auto whitespace-pre-wrap break-words`}
            >
              {extractTransparentApprovalDetails(item.target).command}
            </pre>
          </section>
          {Date.parse(item.target.expiresAt) <= Date.now() ? (
            <div className="flex flex-col gap-2">
              <p className={styles.expiredApproval} role="status">
                {t("views.queuePage.expiredNotice")}
              </p>
              <ClearExpiredExecutableApprovalButton
                actor={actor}
                projectId={projectId}
                approvalId={item.target.approvalId}
                expectedRevision={item.target.revision}
                token={token}
                onSubmitted={onSubmitted}
                onAbandonRefetch={onAbandonRefetch}
              />
            </div>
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
      ) : item.type === "attention-action" ? (
        <>
          <h2>{attentionSourceResolved?.label ?? item.row.source}</h2>
          <dl className={styles.targetList}>
            <div>
              <dt>{t("views.attentionPage.fields.source")}</dt>
              <dd>
                {attentionSourceResolved === null ? null : (
                  <EnumBadge
                    label={attentionSourceResolved.label}
                    raw={attentionSourceResolved.raw}
                    known={attentionSourceResolved.known}
                    tone={
                      attentionSourceResolved.known
                        ? statusTone(attentionSourceResolved.raw)
                        : "muted"
                    }
                  />
                )}
              </dd>
            </div>
            <div className="md:col-span-2">
              <dt>{t("views.attentionPage.fields.summaryRef")}</dt>
              <dd className="leading-[1.65]">
                {formatAttentionRowSummary(item.row, t, {
                  workspaceName: item.workspaceName,
                })}
              </dd>
            </div>
            <div>
              <dt>{t("views.attentionPage.fields.occurredAt")}</dt>
              <dd>
                <TimeText at={item.row.occurredAt} />
              </dd>
            </div>
            {item.row.terminalProviderFailure === undefined ||
            attentionProviderFailure === null ? null : (
              <div>
                <dt>{t("views.attentionPage.fields.providerFailure")}</dt>
                <dd>
                  <EnumBadge
                    label={attentionProviderFailure.label}
                    raw={attentionProviderFailure.raw}
                    known={attentionProviderFailure.known}
                    tone={
                      attentionProviderFailure.known
                        ? statusTone(attentionProviderFailure.raw)
                        : "muted"
                    }
                  />
                </dd>
              </div>
            )}
            {item.workId === undefined ? null : (
              <div>
                <dt>{t("views.queuePage.workLabel")}</dt>
                <dd>
                  <TechnicalIdChip
                    id={item.workId}
                    label={t("views.technicalId.work")}
                  />
                </dd>
              </div>
            )}
            {item.row.verificationId === undefined ? null : (
              <div>
                <dt>{t("views.queuePage.verificationLabel")}</dt>
                <dd>
                  <TechnicalIdChip
                    id={item.row.verificationId}
                    label={t("views.technicalId.verification")}
                  />
                </dd>
              </div>
            )}
          </dl>
          <AttentionResolutionActions
            embedded={embedded}
            projectId={projectId}
            row={item.row}
            actor={actor}
            token={token}
            rootWorkspaceId={rootWorkspaceId}
            workBinding={workBinding}
            onSubmitted={onSubmitted}
            onResolved={() => onAbandonRefetch?.()}
          />
        </>
      ) : item.type === "clarification" ? (
        <>
          <h2>{t("studio.clarificationTitle")}</h2>
          <ClarificationCard
            embedded
            request={item.request}
            projectId={projectId}
            actor={actor}
            token={token}
            onAnswered={() => onAbandonRefetch?.()}
            onDismissed={() => onAbandonRefetch?.()}
          />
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
              {t("views.queuePage.acceptButton")}
            </Button>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant={item.type === "attention-action" ? "primary" : "quiet"}
          onClick={openTarget}
        >
          {item.type === "acceptance"
            ? t("views.queuePage.openWorkVerification")
            : item.type === "attention-action" || item.type === "clarification"
              ? t("views.queuePage.openWorkspace")
              : item.type === "executable-approval"
                ? t("views.queuePage.openWorkspacePolicy")
                : t("views.queuePage.openWorkspaceInbox")}
        </Button>
        {item.type === "attention-action" ? (
          <Button
            variant="quiet"
            onClick={() => {
              navigate({ name: "attention", projectId });
            }}
          >
            {t("views.queuePage.openAttentionPage")}
          </Button>
        ) : null}
      </div>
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
