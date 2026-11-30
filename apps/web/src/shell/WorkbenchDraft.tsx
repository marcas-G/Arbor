import { useId } from "react";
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
  return (
    <section
      className="mx-auto my-auto grid w-full max-w-[42rem] min-w-0 gap-5 px-1 pb-[8vh] sm:px-4"
      aria-label={t("shell.nav.workbench")}
    >
      <h1 className="m-0 inline-flex items-center gap-2.5 text-[1.75rem] font-semibold leading-none tracking-tight text-foreground">
        <ArborMark className="size-8 text-primary" />
        Arbor
      </h1>
      <div className="grid min-w-0 gap-2 rounded-lg border border-solid border-border-strong bg-card p-3 focus-within:border-primary sm:p-4">
        <textarea
          aria-label={t("shell.draft.label")}
          aria-describedby={hint}
          placeholder={t("shell.draft.placeholder")}
          rows={3}
          value={text}
          onChange={(event) => onChange(event.target.value)}
          className="box-border w-full resize-y rounded-sm border-0 bg-transparent px-1 py-1 font-sans text-body leading-relaxed text-foreground placeholder:text-muted-foreground"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            onClick={onChoose}
            aria-haspopup="dialog"
            className="min-h-10 gap-2 border-border px-2.5"
          >
            <Icon name="folder" size={16} />
            {t("shell.projectSwitcher.selectProject")}
            <Icon name="chevron" size={12} />
          </Button>
          <span id={hint} className="text-caption text-muted-foreground">
            {t("shell.draft.hint")}
          </span>
        </div>
      </div>
    </section>
  );
}
