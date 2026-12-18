import { useState } from "react";
import { Button } from "../../components/Button.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { LifecycleHooksSection } from "./LifecycleHooksSection.js";
import { McpServersSection } from "./McpServersSection.js";
import { PluginsSection } from "./PluginsSection.js";
import { SkillsPanel } from "./SkillsPanel.js";

export function McpAndPluginsPanel({
  token,
  workspaceId,
  projectId,
  defaultExpanded = false,
  showCollapsedHeading = true,
}: {
  readonly token?: string | null;
  readonly workspaceId?: string;
  readonly projectId?: string;
  readonly defaultExpanded?: boolean | undefined;
  readonly showCollapsedHeading?: boolean | undefined;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const wsProps = workspaceId ? { workspaceId } : {};
  const projectProps = projectId ? { projectId } : {};

  if (!expanded) {
    return (
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/40 px-4 py-3">
        {showCollapsedHeading ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-sans text-small font-semibold text-foreground">
              {t("studio.settingsNavExtensions")}
            </span>
            <span className="text-caption text-muted-foreground">
              {t("studio.settingsExtensionsDesc")}
            </span>
          </div>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          {t("settings.extensions.manageAction")}
        </Button>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-5 rounded-lg border border-border bg-card/40 p-4">
      {!defaultExpanded ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2.5">
          <span className="font-sans text-small font-semibold text-foreground">
            {t("studio.settingsNavExtensions")}
          </span>
          <Button
            type="button"
            variant="quiet"
            aria-expanded={true}
            onClick={() => setExpanded(false)}
          >
            {t("settings.ext.common.collapseAction")}
          </Button>
        </div>
      ) : null}

      <McpServersSection token={token} {...wsProps} />
      <div className="border-t border-border/60 pt-4">
        <SkillsPanel token={token} {...wsProps} {...projectProps} />
      </div>
      <div className="border-t border-border/60 pt-4">
        <LifecycleHooksSection token={token} {...wsProps} />
      </div>
      <div className="border-t border-border/60 pt-4">
        <PluginsSection token={token} {...wsProps} />
      </div>
    </section>
  );
}
