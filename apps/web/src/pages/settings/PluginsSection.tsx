import type { PluginBundleDto } from "@arbor/api-contracts";
import { useCallback, useEffect, useState } from "react";
import {
  fetchPluginBundlesResult,
  togglePluginBundleResult,
} from "../../api/mcpHooksTerminal.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { useI18n } from "../../i18n/I18nProvider.js";

export function PluginsSection({
  token,
  workspaceId,
}: {
  readonly token?: string | null | undefined;
  readonly workspaceId?: string | undefined;
}) {
  const { t } = useI18n();

  const [plugins, setPlugins] = useState<ReadonlyArray<PluginBundleDto>>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadPlugins = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const res = await fetchPluginBundlesResult(workspaceId, token);
    setLoading(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setPlugins(res.data);
  }, [token, workspaceId]);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  const handleToggle = async (plugin: PluginBundleDto): Promise<void> => {
    setBusyId(plugin.id);
    setErrorMsg(null);
    const res = await togglePluginBundleResult(
      plugin.id,
      !plugin.enabled,
      token,
      workspaceId,
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setPlugins(res.data);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-sans text-small font-medium text-foreground">
          {t("settings.extensions.pluginsHeading", { count: plugins.length })}
        </span>
        <Button
          variant="quiet"
          loading={loading}
          onClick={() => void loadPlugins()}
        >
          {t("settings.ext.common.refresh")}
        </Button>
      </div>

      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}

      {plugins.length === 0 && !loading ? (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">
          {t("settings.extensions.pluginsEmptyHint")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {plugins.map((p) => (
            <div
              key={p.id}
              className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border bg-background/60 p-3"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-sans text-small font-medium text-foreground">
                    {p.name}
                  </span>
                  <span className="font-mono text-caption text-muted-foreground">
                    v{p.version}
                  </span>
                  <Badge tone={p.enabled ? "leaf" : "muted"}>
                    {p.enabled
                      ? t("settings.ext.common.enabled")
                      : t("settings.ext.common.disabled")}
                  </Badge>
                  <Badge tone="muted">
                    {p.scope === "workspace"
                      ? t("settings.ext.common.workspaceScope")
                      : t("settings.ext.common.globalScope")}
                  </Badge>
                </div>
                {p.description ? (
                  <p className="text-caption text-muted-foreground">
                    {p.description}
                  </p>
                ) : null}
                <div className="text-caption text-muted-foreground">
                  {t("settings.extensions.pluginMetaLine", {
                    skills: p.skillCount,
                    agents: p.agentCount,
                    hooks: p.hookCount,
                    mcp: p.mcpServerCount,
                  })}
                </div>
                <div className="truncate font-mono text-[11px] text-muted-foreground/80">
                  {p.sourcePath}
                </div>
              </div>
              <Button
                variant="secondary"
                loading={busyId === p.id}
                onClick={() => void handleToggle(p)}
              >
                {p.enabled
                  ? t("settings.ext.common.disable")
                  : t("settings.ext.common.enable")}
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
