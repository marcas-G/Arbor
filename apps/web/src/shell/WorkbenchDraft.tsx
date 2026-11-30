import { useId } from "react";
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
  return (
    <section
      className="relative isolate w-full min-w-0 px-6 pt-[max(2rem,calc(25.375dvh-1.5rem))] pb-8"
      aria-label={t("shell.nav.workbench")}
    >
      <div className="mx-auto w-full max-w-[880px]">
        <h1 className="mx-auto mb-8 flex max-w-[720px] justify-center">
          <span className="sr-only">Arbor</span>
          <ArborWordmark />
        </h1>
        <div className="grid min-w-0 rounded-lg border border-border bg-card px-3 pt-3 pb-2 shadow-card focus-within:border-border-strong">
          <textarea
            aria-label={t("shell.draft.label")}
            aria-describedby={hint}
            placeholder={t("shell.draft.placeholder")}
            rows={2}
            value={text}
            onChange={(event) => onChange(event.target.value)}
            className="box-border w-full resize-y rounded-sm border-0 bg-transparent px-1 py-1 font-sans text-body leading-relaxed text-foreground placeholder:text-muted-foreground"
          />
          <div className="flex min-h-7 items-center justify-end">
            <span id={hint} className="text-caption text-muted-foreground">
              {t("shell.draft.hint")}
            </span>
          </div>
        </div>
        <Button
          onClick={onChoose}
          aria-haspopup="dialog"
          aria-keyshortcuts="Control+K Meta+K"
          className="mt-3 min-h-7 gap-1.5 px-2 font-normal text-muted-foreground"
        >
          <Icon name="folder" size={16} />
          {t("shell.projectSwitcher.selectProject")}
          <Icon name="chevron" size={12} className="rotate-90" />
        </Button>
      </div>
    </section>
  );
}
