/**
 * P14 `04` §2 — conversation composer: the ONLY input face (root workspace).
 *
 * Frozen submission semantics: messageId is caller-preallocated
 * (`msg_<uuid-v7>`) and held across transport-failure retries (same idempotency
 * anchor as commandId — `useCommandSubmission`); a Committed receipt clears the
 * input and invalidates the view cache (the authoritative Human/Assistant
 * turn only arrives through a `/views` refetch — never inserted locally).
 */
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useMemo, useRef } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeSubmitHumanMessageSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import { FormFeedback } from "./FormFeedback.js";

type MessageValues = { bodyRef: string };

export function SubmitHumanMessageForm({
  actor,
  token,
  projectId,
  targetWorkspaceId,
  onSubmitted,
  onMessageSubmitted,
}: {
  readonly actor: string;
  readonly token?: string | undefined;
  readonly projectId: string;
  readonly targetWorkspaceId: string;
  readonly onSubmitted?: ((receipt: CommandReceiptView) => void) | undefined;
  readonly onMessageSubmitted?:
    | ((messageId: string, body: string) => void)
    | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeSubmitHumanMessageSchema(t), [t]);
  const queryClient = useQueryClient();
  const idsRef = useRef<{
    readonly messageId: string;
    readonly bodyRef: string;
  } | null>(null);
  const { handleSubmit, setValue, watch, reset, formState, clearErrors } =
    useForm<MessageValues>({
      resolver: zodResolver(schema) as Resolver<MessageValues>,
      defaultValues: { bodyRef: "" },
    });
  const bodyRef = watch("bodyRef");
  const {
    state,
    isLocked,
    submit,
    retryPending,
    abandonAndUnlock,
    clearCommitted,
  } = useCommandSubmission({
    actor,
    token,
    onSubmitted: (receipt) => {
      const submitted = idsRef.current;
      if (submitted !== null) {
        onMessageSubmitted?.(submitted.messageId, submitted.bodyRef);
      }
      idsRef.current = null;
      reset({ bodyRef: "" });
      clearCommitted();
      void queryClient.invalidateQueries({ queryKey: ["view"] });
      onSubmitted?.(receipt);
    },
    onReleasePending: () => {
      idsRef.current = null;
    },
  });
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) => {
      const ids = idsRef.current ?? {
        messageId: `msg_${uuidv7()}`,
        bodyRef: values.bodyRef,
      };
      idsRef.current = ids;
      void submit("SubmitHumanMessage", projectId, {
        messageId: ids.messageId,
        targetWorkspaceId,
        bodyRef: values.bodyRef,
      });
    })();
  };
  return (
    <form
      className={cn(
        "arbor-command-form arbor-conversation-composer",
        "flex flex-col gap-1.5 rounded-md border border-solid border-border bg-card p-2 transition-colors focus-within:border-primary/70 [&_.arbor-field-label]:sr-only [&_textarea]:min-h-[52px] [&_textarea]:resize-none [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:px-1.5 [&_textarea]:py-1 [&_textarea]:leading-[1.55] [&_textarea:focus-visible]:outline-none",
      )}
      onSubmit={doSubmit}
    >
      <Field
        control="textarea"
        label={t("governance.forms.messageLabel")}
        disabled={isLocked}
        rows={2}
        placeholder={t("governance.forms.messagePlaceholder")}
        error={formState.errors.bodyRef?.message}
        value={bodyRef}
        onChange={(next) => {
          setValue("bodyRef", next);
          clearErrors("bodyRef");
          clearCommitted();
        }}
        onKeyDown={(event) => {
          if (
            !isLocked &&
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229
          ) {
            event.preventDefault();
            doSubmit();
          }
        }}
      />
      <FormFeedback
        state={state}
        onRetry={() => void retryPending()}
        onAbandon={() =>
          abandonAndUnlock(() => {
            void queryClient.invalidateQueries({
              queryKey: ["view", "transcript"],
            });
          })
        }
      />
      <div
        className={cn(
          "arbor-composer-footer",
          "flex items-center justify-between gap-ui-2 border-0 border-t border-solid border-border/60 px-1.5 pt-1.5",
        )}
      >
        <span
          className={cn(
            "arbor-composer-hint",
            "font-mono text-caption text-subtle",
          )}
        >
          {t("governance.forms.messageHint")}
        </span>
        <Button
          variant="primary"
          type="submit"
          disabled={isLocked}
          className="min-h-7 h-7 gap-1.5 px-3 py-0 text-caption"
        >
          <span>{t("governance.forms.messageSubmit")}</span>
          <Icon name="send" size={12} />
        </Button>
      </div>
    </form>
  );
}
