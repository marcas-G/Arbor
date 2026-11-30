import { useId, useRef } from "react";
import { ArborMark } from "../components/ArborMark.js";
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
      className="relative isolate flex w-full min-w-0 flex-1 flex-col px-4 py-5 sm:px-8 sm:py-8"
      aria-label={t("shell.nav.workbench")}
    >
      <div className="mx-auto flex w-full max-w-[820px] flex-1 flex-col justify-center">
        <header className="mb-4 flex items-start gap-2.5">
          <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-sm bg-surface-subtle text-branch">
            <ArborMark className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase">
              {t("shell.nav.workbench")}
            </p>
            <h1 className="m-0 text-title font-semibold leading-tight tracking-[-0.02em] text-foreground">
              {t("shell.draft.title")}
            </h1>
          </div>
        </header>
        <p className="m-0 mb-4 max-w-[620px] text-small leading-relaxed text-muted-foreground">
          {t("shell.draft.description")}
        </p>
        <div className="grid min-w-0 rounded-lg border border-border bg-card px-3.5 pt-3 pb-2.5 shadow-card transition-colors focus-within:border-border-strong focus-within:shadow-float sm:px-4">
          <textarea
            ref={textareaRef}
            aria-label={t("shell.draft.label")}
            aria-describedby={hint}
            placeholder={t("shell.draft.placeholder")}
            rows={3}
            value={text}
            onChange={(event) => {
              const textarea = event.currentTarget;
              textarea.style.height = "auto";
              textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 104), 200)}px`;
              onChange(textarea.value);
            }}
            className="box-border min-h-[104px] max-h-[200px] w-full resize-none overflow-y-auto rounded-sm border-0 bg-transparent px-1 py-1 font-sans text-body leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:outline-none"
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
