import type { AttentionRow } from "@arbor/api-contracts";
import { useState } from "react";
import { useViewQuery } from "../api/useViewQuery.js";
import { DecideSandboxPolicyForm } from "../commands/forms/DecideSandboxPolicyForm.js";
import { RetryVerificationForm } from "../commands/forms/RetryVerificationForm.js";
import { WorkspaceSandboxAuthorizationForm } from "../commands/forms/WorkspaceSandboxAuthorizationForm.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { ConversationAttentionActions } from "../pages/attention/ConversationAttentionActions.js";
import {
  deriveAttentionSelfHealingScenario,
  SelfHealingBlockCard,
  type SelfHealingWorkBinding,
} from "../problems/SelfHealingBlockCard.js";
import { InlineWorkspaceActivateButton } from "../studio/WorkspaceActivationActionBar.js";
import {
  AttentionDiagnosticDetails,
  DismissBlockerButton,
  isWorkEpisodeBlockedRow,
} from "./AttentionBlockerActions.js";
import {
  AbandonVerificationButton,
  AttentionAcknowledgeButton,
  QuickWorkActionButtons,
} from "./AttentionQuickButtons.js";
import { Button } from "./Button.js";
import { Empty } from "./Empty.js";
import { Sheet } from "./Sheet.js";

function SandboxPolicyInlineAction({
  projectId,
  workspaceId,
  executionId,
  actor,
  token,
  onResolved,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly executionId?: string | undefined;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onResolved: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const detail = useViewQuery(
    "workspace-detail",
    open ? { workspaceId: workspaceId as never } : null,
  );
  const effectiveExecutionId =
    executionId ?? detail.data?.currentWork?.activeExecution?.executionId;

  return (
    <>
      <Button type="button" variant="primary" onClick={() => setOpen(true)}>
        {t("views.attentionPage.authorizeSandboxButton")}
      </Button>
      <Sheet
        open={open}
        title={t("views.attentionPage.authorizeSandboxButton")}
        mobileFullscreen
        onClose={() => setOpen(false)}
      >
        {detail.isPending ? (
          <Empty>{t("views.loading")}</Empty>
        ) : detail.data === undefined ? (
          <Empty>{t("views.attentionPage.actionFailed")}</Empty>
        ) : (
          <div className="flex flex-col gap-4">
            {detail.data.workspaceSandboxAuthorization !== undefined ? (
              <WorkspaceSandboxAuthorizationForm
                projectId={projectId}
                workspaceId={workspaceId}
                actor={actor}
                token={token}
                authorization={detail.data.workspaceSandboxAuthorization}
                candidateRead={detail.data.sandboxPolicyCandidateRead}
                onSubmitted={(receipt) => {
                  if (receipt.resolution === "Committed") {
                    setOpen(false);
                    onResolved();
                  }
                }}
                onAbandonRefetch={onResolved}
              />
            ) : null}
            {detail.data.sandboxPolicyCandidateRead !== undefined &&
            effectiveExecutionId !== undefined ? (
              <DecideSandboxPolicyForm
                projectId={projectId}
                workspaceId={workspaceId}
                executionId={effectiveExecutionId}
                actor={actor}
                token={token}
                candidateRead={detail.data.sandboxPolicyCandidateRead}
                onSubmitted={(receipt) => {
                  if (receipt.resolution === "Committed") {
                    setOpen(false);
                    onResolved();
                  }
                }}
                onStaleReceipt={() => {
                  void detail.refetch();
                }}
                onCandidateSelected={() => undefined}
                onAbandonRefetch={() => {
                  void detail.refetch();
                }}
              />
            ) : null}
          </div>
        )}
      </Sheet>
    </>
  );
}

const RETRYABLE_FALLBACK_SOURCES = new Set<string>([
  "RuntimeSafetyEnvelope",
  "ToolObservationReplayEvidenceFailure",
  "DeliverReplayFailure",
  "F18VerificationSignalReconciliation",
  "VerificationSignalReconciliation",
]);

export function AttentionResolutionActions({
  projectId,
  row,
  actor,
  token,
  rootWorkspaceId,
  workBinding,
  embedded = false,
  onSubmitted,
  onResolved,
}: {
  readonly projectId: string;
  readonly row: AttentionRow;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly rootWorkspaceId?: string | undefined;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly embedded?: boolean | undefined;
  readonly onSubmitted?: ((receipt: CommandReceiptView) => void) | undefined;
  readonly onResolved: () => void;
}) {
  const { t } = useI18n();
  const handleCommandSubmitted = (receipt: CommandReceiptView): void => {
    onSubmitted?.(receipt);
    if (receipt.resolution === "Committed") {
      onResolved();
    }
  };

  if (
    row.source === "ConversationNeedsAttention" &&
    row.conversationAttention !== undefined
  ) {
    return (
      <ConversationAttentionActions
        conversationAttention={row.conversationAttention}
        projectId={projectId}
        actor={actor}
        token={token}
        onSubmitted={handleCommandSubmitted}
      />
    );
  }

  if (row.source === "WorkspaceResourceActivationPending") {
    return (
      <InlineWorkspaceActivateButton
        workspaceId={row.targetWorkspaceId}
        onActivated={onResolved}
      />
    );
  }

  if (isWorkEpisodeBlockedRow(row)) {
    return (
      <div className="flex flex-col gap-2">
        <AttentionDiagnosticDetails row={row} />
        <div className="flex flex-wrap items-center gap-2">
          <DismissBlockerButton
            row={row}
            token={token}
            onDismissed={onResolved}
          />
          {workBinding !== undefined ? (
            <QuickWorkActionButtons
              projectId={projectId}
              workspaceId={row.targetWorkspaceId}
              workBinding={workBinding}
              showCancel
              actor={actor}
              token={token}
              onSubmitted={onSubmitted}
              onResolved={onResolved}
            />
          ) : null}
        </div>
      </div>
    );
  }

  if (row.source === "VerifierOrphan") {
    const canRetry =
      row.availableActions?.includes("RetryVerification") === true &&
      row.workId !== undefined &&
      row.verificationId !== undefined &&
      row.targetWorkRevision !== undefined;
    return (
      <div className="flex flex-col gap-2">
        {canRetry &&
        row.workId !== undefined &&
        row.verificationId !== undefined &&
        row.targetWorkRevision !== undefined ? (
          <RetryVerificationForm
            embedded={embedded}
            defaultSummary={
              embedded
                ? t("views.work.retryVerificationDefaultSummary")
                : undefined
            }
            actor={actor}
            projectId={projectId}
            workId={row.workId}
            verificationId={row.verificationId}
            expectedWorkRevision={row.targetWorkRevision}
            token={token}
            onSubmitted={handleCommandSubmitted}
            onAbandonRefetch={onResolved}
          />
        ) : null}
        {row.verificationId !== undefined ? (
          <div className="flex flex-wrap items-center gap-2">
            <AbandonVerificationButton
              projectId={projectId}
              verificationId={row.verificationId}
              token={token}
              onAbandoned={onResolved}
            />
          </div>
        ) : (
          <AttentionAcknowledgeButton
            projectId={projectId}
            row={row}
            token={token}
            onAcknowledged={onResolved}
          />
        )}
      </div>
    );
  }

  if (row.source === "SandboxPolicyDecisionRequired") {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <SandboxPolicyInlineAction
            projectId={projectId}
            workspaceId={row.targetWorkspaceId}
            executionId={row.executionId}
            actor={actor}
            token={token}
            onResolved={onResolved}
          />
          <AttentionAcknowledgeButton
            projectId={projectId}
            row={row}
            token={token}
            onAcknowledged={onResolved}
          />
        </div>
        <QuickWorkActionButtons
          projectId={projectId}
          workspaceId={row.targetWorkspaceId}
          workBinding={workBinding}
          executionId={row.executionId}
          showStop={row.executionId !== undefined}
          showCancel={workBinding !== undefined}
          actor={actor}
          token={token}
          onSubmitted={onSubmitted}
          onResolved={onResolved}
        />
      </div>
    );
  }

  const selfHealScenario = deriveAttentionSelfHealingScenario(row);
  if (selfHealScenario !== null) {
    return (
      <SelfHealingBlockCard
        embedded={embedded}
        scenario={selfHealScenario}
        projectId={projectId}
        workspaceId={row.targetWorkspaceId}
        rootWorkspaceId={rootWorkspaceId}
        workBinding={workBinding}
        attentionRow={row}
        onResolved={onResolved}
        showFailureBadge={false}
      />
    );
  }

  const showRetry =
    workBinding !== undefined &&
    RETRYABLE_FALLBACK_SOURCES.has(String(row.source));

  return (
    <div className="flex flex-col gap-2">
      <AttentionDiagnosticDetails row={row} />
      <QuickWorkActionButtons
        projectId={projectId}
        workspaceId={row.targetWorkspaceId}
        workBinding={workBinding}
        executionId={row.executionId}
        showRetry={showRetry}
        showStop={row.executionId !== undefined}
        showCancel={workBinding !== undefined}
        actor={actor}
        token={token}
        onSubmitted={onSubmitted}
        onResolved={onResolved}
      />
      <div className="flex flex-wrap items-center gap-2">
        <AttentionAcknowledgeButton
          projectId={projectId}
          row={row}
          token={token}
          onAcknowledged={onResolved}
        />
      </div>
    </div>
  );
}
