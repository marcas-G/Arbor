import { MarkdownContent } from "../../components/MarkdownContent.js";
import type { ConversationMessage } from "../../conversation/useConversation.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { TimeText } from "../../views/shared.js";

/** One authoritative turn in the longitudinal conversation stream. */
export function ConversationMessageRow({
  message,
}: {
  readonly message: ConversationMessage;
}) {
  const { t } = useI18n();
  const isHuman = message.role === "human";
  return (
    <article
      className={cn(
        "group flex w-full min-w-0 flex-col gap-1.5 py-ui-2.5 text-foreground outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring",
        isHuman
          ? "ml-auto max-w-[min(90%,48rem)] rounded-2xl rounded-br-md bg-accent px-4 py-3"
          : "max-w-[72ch] px-1",
      )}
      data-phase="authoritative"
      data-role={message.role}
    >
      <header
        className={cn(
          "flex flex-wrap items-center gap-2 font-mono text-caption",
          isHuman
            ? "opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 group-focus-within:opacity-100"
            : "text-muted-foreground",
        )}
      >
        {isHuman ? (
          <span className="font-semibold text-foreground">
            {t("views.transcript.you")}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-semibold text-primary">
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent-foreground"
              aria-hidden="true"
            />
            {t("views.transcript.arbor")}
          </span>
        )}
        <span className="opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 group-focus-within:opacity-100">
          <span className="mr-2 text-border-strong" aria-hidden="true">
            ·
          </span>
          <TimeText
            at={message.occurredAt}
            className="font-mono text-caption text-subtle tabular-nums"
          />
        </span>
      </header>
      <div className="min-w-0 text-body leading-[1.6] wrap-anywhere">
        {message.role === "assistant" ? (
          <MarkdownContent content={message.body} />
        ) : (
          <span className="whitespace-pre-wrap">{message.body}</span>
        )}
      </div>
    </article>
  );
}
