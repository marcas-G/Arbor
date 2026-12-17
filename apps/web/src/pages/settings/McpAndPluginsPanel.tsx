import type {
  LifecycleHookEvent,
  LifecycleHookRuleDto,
  McpServerConfigDto,
  McpToolDescriptorDto,
  McpTransportKind,
  PluginBundleDto,
} from "@arbor/api-contracts";
import { useEffect, useState } from "react";
import {
  fetchLifecycleHooks,
  fetchMcpServers,
  fetchPluginBundles,
  removeMcpServer,
  saveLifecycleHooks,
  upsertMcpServer,
} from "../../api/mcpHooksTerminal.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { Select } from "../../components/ui/select.js";
import { useI18n } from "../../i18n/I18nProvider.js";

const HOOK_EVENTS: ReadonlyArray<LifecycleHookEvent> = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PreClaimCompletion",
  "OnStop",
];

export function McpAndPluginsPanel({
  token,
  defaultExpanded = false,
  showCollapsedHeading = true,
}: {
  readonly token?: string | null;
  readonly defaultExpanded?: boolean | undefined;
  readonly showCollapsedHeading?: boolean | undefined;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [servers, setServers] = useState<ReadonlyArray<McpServerConfigDto>>([]);
  const [tools, setTools] = useState<ReadonlyArray<McpToolDescriptorDto>>([]);
  const [plugins, setPlugins] = useState<ReadonlyArray<PluginBundleDto>>([]);
  const [hooks, setHooks] = useState<ReadonlyArray<LifecycleHookRuleDto>>([]);

  const [newServerId, setNewServerId] = useState("");
  const [newServerTransport, setNewServerTransport] =
    useState<McpTransportKind>("streamable-http");
  const [newServerEndpoint, setNewServerEndpoint] = useState("");

  const [newHookEvent, setNewHookEvent] =
    useState<LifecycleHookEvent>("PreToolUse");
  const [newHookMatcher, setNewHookMatcher] = useState("shell");
  const [newHookCommand, setNewHookCommand] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const transportOptions = [
    {
      value: "streamable-http",
      label: t("settings.extensions.transportStreamableHttp"),
    },
    { value: "sse", label: t("settings.extensions.transportSse") },
    { value: "stdio", label: t("settings.extensions.transportStdio") },
  ] as const;

  const hookEventOptions = HOOK_EVENTS.map((ev) => ({
    value: ev,
    label: t(`settings.extensions.hookEvents.${ev}`),
  }));

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void Promise.all([
      fetchMcpServers(token),
      fetchPluginBundles(undefined, token),
      fetchLifecycleHooks(token),
    ]).then(([mcpData, pluginList, hookList]) => {
      if (!active) return;
      if (mcpData !== null) {
        setServers(Array.isArray(mcpData.servers) ? mcpData.servers : []);
        setTools(
          Array.isArray(mcpData.discoveredTools) ? mcpData.discoveredTools : [],
        );
      }
      setPlugins(pluginList);
      setHooks(hookList);
    });
    return () => {
      active = false;
    };
  }, [expanded, token]);

  const handleAddServer = async (): Promise<void> => {
    const id = newServerId.trim();
    const target = newServerEndpoint.trim();
    if (id.length === 0 || target.length === 0) return;
    const server: McpServerConfigDto = {
      id,
      name: id,
      transport: newServerTransport,
      enabled: true,
      scope: "global",
      ...(newServerTransport === "stdio"
        ? { command: target, args: [] }
        : { url: target }),
    };
    const updated = await upsertMcpServer(server, token);
    if (updated !== null) {
      if (Array.isArray(updated.servers)) {
        setServers(updated.servers);
      }
      setNewServerId("");
      setNewServerEndpoint("");
      setStatusMsg(t("settings.extensions.mcpSavedNotice", { id }));
    }
  };

  const handleRemoveServer = async (id: string): Promise<void> => {
    const updated = await removeMcpServer(id, token);
    if (updated !== null) {
      if (Array.isArray(updated.servers)) {
        setServers(updated.servers);
      }
      setStatusMsg(t("settings.extensions.mcpRemovedNotice", { id }));
    }
  };

  const handleAddHook = async (): Promise<void> => {
    const cmd = newHookCommand.trim();
    if (cmd.length === 0) return;
    const next: ReadonlyArray<LifecycleHookRuleDto> = [
      ...hooks,
      {
        id: `hook-${Date.now().toString(36)}`,
        event: newHookEvent,
        enabled: true,
        matcher: newHookMatcher.trim() || "*",
        kind: "command",
        command: cmd,
        args: [],
      },
    ];
    const saved = await saveLifecycleHooks(next, token);
    if (saved !== null) {
      setHooks(saved);
      setNewHookCommand("");
      setStatusMsg(t("settings.extensions.hookSavedNotice"));
    }
  };

  return (
    <div className="flex flex-col gap-ui-3">
      {!expanded ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-card px-4 py-3.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {showCollapsedHeading ? (
              <span className="font-sans text-small font-medium text-foreground">
                {t("studio.settingsNavExtensions")}
              </span>
            ) : null}
            <span
              className={
                showCollapsedHeading
                  ? "text-caption text-muted-foreground"
                  : "text-small text-muted-foreground"
              }
            >
              {t("studio.settingsExtensionsDesc")}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setExpanded(true)}
          >
            {t("settings.extensions.manageAction")}
          </Button>
        </div>
      ) : (
        <div
          className={
            defaultExpanded
              ? "flex flex-col divide-y divide-border/60 text-small"
              : "flex flex-col divide-y divide-border/60 rounded-lg border border-solid border-border/65 bg-card p-4 text-small"
          }
        >
          {!defaultExpanded ? (
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5">
              <span className="text-caption text-muted-foreground">
                {t("studio.settingsExtensionsDesc")}
              </span>
              <Button
                type="button"
                variant="quiet"
                className="h-7 min-h-7 px-2.5 text-caption"
                onClick={() => setExpanded(false)}
              >
                {t("settings.budget.collapseAction")}
              </Button>
            </div>
          ) : null}
          <div
            className={
              defaultExpanded
                ? "flex flex-col gap-3 pb-5"
                : "flex flex-col gap-3 py-4"
            }
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 font-sans text-small font-semibold text-foreground">
                {t("settings.extensions.mcpServersHeading", {
                  count: servers.length,
                })}
              </h3>
              <span className="text-caption text-muted-foreground">
                {t("settings.extensions.discoveredToolsCount", {
                  count: tools.length,
                })}
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[8rem_11.25rem_1fr_auto]">
              <Input
                type="text"
                aria-label="MCP Server ID"
                placeholder={t("settings.extensions.serverIdPlaceholder")}
                value={newServerId}
                onChange={(e) => setNewServerId(e.target.value)}
              />
              <Select
                aria-label="MCP Transport"
                value={newServerTransport}
                options={transportOptions}
                onValueChange={(v) =>
                  setNewServerTransport(v as McpTransportKind)
                }
              />
              <Input
                type="text"
                aria-label="MCP URL or Command"
                placeholder={t("settings.extensions.endpointPlaceholder")}
                value={newServerEndpoint}
                onChange={(e) => setNewServerEndpoint(e.target.value)}
              />
              <Button
                type="button"
                variant="primary"
                disabled={
                  newServerId.trim().length === 0 ||
                  newServerEndpoint.trim().length === 0
                }
                onClick={() => void handleAddServer()}
              >
                {t("settings.extensions.addMcpAction")}
              </Button>
            </div>
            {servers.length > 0 ? (
              <ul className="m-0 flex list-none flex-col divide-y divide-border/55 rounded-lg bg-surface-subtle/60 px-3 py-1">
                {servers.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between gap-2 py-2"
                  >
                    <span className="font-mono text-caption text-foreground">
                      {s.id} [{s.transport}] {s.url ?? s.command ?? ""}
                    </span>
                    <Button
                      type="button"
                      variant="quiet"
                      onClick={() => void handleRemoveServer(s.id)}
                    >
                      {t("settings.extensions.removeMcpAction")}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex flex-col gap-2 py-5">
            <h3 className="m-0 font-sans text-small font-semibold text-foreground">
              {t("settings.extensions.pluginsHeading", {
                count: plugins.length,
              })}
            </h3>
            {plugins.length === 0 ? (
              <span className="text-caption text-muted-foreground">
                {t("settings.extensions.pluginsEmptyHint")}
              </span>
            ) : (
              <ul className="m-0 flex list-none flex-col divide-y divide-border/55 p-0">
                {plugins.map((p) => (
                  <li
                    key={p.id}
                    className="py-2 text-caption text-foreground first:pt-1 last:pb-0"
                  >
                    <strong className="font-medium">{p.name}</strong> v
                    {p.version} ({p.scope}) ·{" "}
                    {t("settings.extensions.pluginMetaLine", {
                      skills: p.skillCount,
                      agents: p.agentCount,
                      hooks: p.hookCount,
                      mcp: p.mcpServerCount,
                    })}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-3 pt-5">
            <h3 className="m-0 font-sans text-small font-semibold text-foreground">
              {t("settings.extensions.hooksHeading", { count: hooks.length })}
            </h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[13rem_7rem_1fr_auto]">
              <Select
                aria-label="Hook Event"
                value={newHookEvent}
                options={hookEventOptions}
                onValueChange={(v) => setNewHookEvent(v as LifecycleHookEvent)}
              />
              <Input
                type="text"
                aria-label="Hook Matcher"
                placeholder={t("settings.extensions.hookMatcherPlaceholder")}
                value={newHookMatcher}
                onChange={(e) => setNewHookMatcher(e.target.value)}
              />
              <Input
                type="text"
                aria-label="Hook Command"
                placeholder={t("settings.extensions.hookCommandPlaceholder")}
                value={newHookCommand}
                onChange={(e) => setNewHookCommand(e.target.value)}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={newHookCommand.trim().length === 0}
                onClick={() => void handleAddHook()}
              >
                {t("settings.extensions.addHookAction")}
              </Button>
            </div>
            {hooks.length > 0 ? (
              <ul className="m-0 flex list-none flex-col divide-y divide-border/55 rounded-lg bg-surface-subtle/60 px-3 py-1">
                {hooks.map((h) => (
                  <li
                    key={h.id}
                    className="py-2 font-mono text-caption text-foreground"
                  >
                    [{h.event}] {h.matcher ?? "*"} →{" "}
                    {h.command ?? h.webhookUrl ?? ""}
                  </li>
                ))}
              </ul>
            ) : null}

            {statusMsg !== null ? (
              <span
                role="status"
                className="text-caption text-muted-foreground"
              >
                {statusMsg}
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
