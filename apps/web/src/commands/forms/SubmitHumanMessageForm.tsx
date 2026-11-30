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
import {
  type FormEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { SelectedProjectDraft } from "../../conversation/SelectedProjectDraft.js";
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
  const selected = useContext(SelectedProjectDraft);
  const draft = selected?.projectId === projectId ? selected : null;
  const idsRef = useRef<{
    readonly messageId: string;
    readonly bodyRef: string;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { handleSubmit, setValue, watch, reset, formState, clearErrors } =
    useForm<MessageValues>({
      resolver: zodResolver(schema) as Resolver<MessageValues>,
      defaultValues: { bodyRef: draft?.text ?? "" },
    });
  useEffect(() => {
    draft?.consumed();
  }, [draft]);
  const bodyRef = watch("bodyRef");
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 64), 192)}px`;
  });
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
        "flex flex-col gap-ui-2 [&_textarea]:min-h-[64px] [&_textarea]:max-h-48 [&_textarea]:resize-none [&_textarea]:overflow-y-auto [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:px-0 [&_textarea]:py-1.5 [&_textarea]:leading-[1.5] [&_textarea:focus]:border-primary",
      )}
      onSubmit={doSubmit}
    >
      <Field
        control="textarea"
        label={t("governance.forms.messageLabel")}
        disabled={isLocked}
        rows={2}
        inputRef={textareaRef}
        placeholder={t("governance.forms.messagePlaceholder")}
        error={formState.errors.bodyRef?.message}
        value={bodyRef}
        onChange={(next) => {
          setValue("bodyRef", next);
          clearErrors("bodyRef");
          clearCommitted();
        }}
        onInput={(event) => {
          event.currentTarget.style.height = "auto";
          event.currentTarget.style.height = `${Math.min(Math.max(event.currentTarget.scrollHeight, 64), 192)}px`;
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
          "flex items-center justify-between gap-ui-3",
        )}
      >
        <span className={cn("arbor-composer-hint", "text-subtle text-caption")}>
          {t("governance.forms.messageHint")}
        </span>
        <Button
          variant="primary"
          type="submit"
          disabled={isLocked}
          aria-label={t("governance.forms.messageSubmit")}
          aria-keyshortcuts="Enter"
          title={t("governance.forms.messageSubmit")}
          className="size-8 min-h-8 p-0"
        >
          <Icon name="arrow-up" size={16} />
        </Button>
      </div>
    </form>
  );
}
