import type { ConversationAttentionView } from "@arbor/api-contracts";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Button } from "../../components/Button.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";

export function ConversationAttentionActions({
  conversationAttention,
  projectId,
  actor,
  token,
  onSubmitted,
}: {
  readonly conversationAttention: ConversationAttentionView;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const { state, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
    });
  const locked = state.phase === "submitting" || state.phase === "retry-locked";
  const chooseAction = (
    commandType: "ResumeConversationResponse" | "CancelConversationResponse",
  ) => {
    if (locked) return;
    void submit(commandType, projectId, {
      messageId: conversationAttention.messageId,
      expectedJobRevision: conversationAttention.jobRevision,
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {conversationAttention.canResume ? (
          <Button
            variant="primary"
            disabled={locked}
            onClick={() => chooseAction("ResumeConversationResponse")}
          >
            {t("views.attentionPage.resumeConversation")}
          </Button>
        ) : null}
        {conversationAttention.canCancel ? (
          <Button
            variant="quiet"
            disabled={locked}
            onClick={() => chooseAction("CancelConversationResponse")}
          >
            {t("views.attentionPage.cancelConversation")}
          </Button>
        ) : null}
      </div>
      {state.problem !== null ? (
        <ProblemCard
          problem={state.problem}
          onRetry={
            state.phase === "retry-locked"
              ? () => {
                  void retryPending();
                }
              : undefined
          }
          onAbandon={
            state.phase === "retry-locked"
              ? () => {
                  abandonAndUnlock();
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
