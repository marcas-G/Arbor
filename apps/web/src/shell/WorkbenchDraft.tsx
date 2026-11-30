import { useId, useRef } from "react";
import { ArborWordmark } from "../components/ArborMark.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";

export function WorkbenchDraft({
  text,
  onChange,
  onChoose,
}: {
  readonly text: string;
  readonly onChange: (text: string) => void;
  readonly onChoose: () => void;
}) {
  const { t } = useI18n();
  const hint = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  return (
    <section
      className="relative isolate flex w-full min-w-0 flex-1 flex-col px-6 pt-[max(2rem,calc(25.375dvh-1.5rem))] pb-8"
      aria-label={t("shell.nav.workbench")}
    >
      <div className="mx-auto w-full max-w-[900px]">
        <div className="mb-4 flex items-center justify-center gap-2 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase">
          <span
            className="size-1.5 rounded-full bg-primary/70"
            aria-hidden="true"
          />
          {t("shell.brand.tagline")}
        </div>
        <h1 className="mx-auto mb-7 flex max-w-[720px] justify-center">
          <span className="sr-only">Arbor</span>
          <ArborWordmark />
        </h1>
        <div className="grid min-w-0 rounded-xl border border-border bg-card px-4 pt-3.5 pb-2.5 shadow-card transition-colors focus-within:border-border-strong focus-within:shadow-float">
          <textarea
            ref={textareaRef}
            aria-label={t("shell.draft.label")}
            aria-describedby={hint}
            placeholder={t("shell.draft.placeholder")}
            rows={2}
            value={text}
            onChange={(event) => {
              const textarea = event.currentTarget;
              textarea.style.height = "auto";
              textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 88), 208)}px`;
              onChange(textarea.value);
            }}
            className="box-border min-h-[88px] max-h-[208px] w-full resize-none overflow-y-auto rounded-sm border-0 bg-transparent px-1 py-1 font-sans text-body leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:outline-none"
          />
          <div className="flex min-h-8 items-center justify-between gap-3 border-0 border-t border-solid border-border pt-2">
            <Button
              onClick={onChoose}
              aria-haspopup="dialog"
              aria-keyshortcuts="Control+K Meta+K"
              className="min-h-8 gap-1.5 px-1.5 font-normal text-muted-foreground"
            >
              <Icon name="folder" size={16} />
              {t("shell.projectSwitcher.selectProject")}
              <Icon name="chevron" size={12} className="rotate-90" />
            </Button>
            <span
              id={hint}
              className="text-right text-caption text-muted-foreground"
            >
              {t("shell.draft.hint")}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
