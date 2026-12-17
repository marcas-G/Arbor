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

const HOOK_EVENT_LABELS_ZH: Readonly<Record<LifecycleHookEvent, string>> = {
  UserPromptSubmit: "提交消息前",
  PreToolUse: "调用工具前",
  PostToolUse: "调用工具后",
  PreCompact: "压缩上下文前",
  PreClaimCompletion: "声明完成前",
  OnStop: "会话停止时",
};

const HOOK_EVENT_LABELS_EN: Readonly<Record<LifecycleHookEvent, string>> = {
  UserPromptSubmit: "Before prompt submit",
  PreToolUse: "Before tool call",
  PostToolUse: "After tool call",
  PreCompact: "Before context compact",
  PreClaimCompletion: "Before completion claim",
  OnStop: "On session stop",
};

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
}: {
  readonly token?: string | null;
  readonly defaultExpanded?: boolean | undefined;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === "en";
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

  const transportOptions = isEn
    ? ([
        { value: "streamable-http", label: "Streamable HTTP" },
        { value: "sse", label: "SSE stream" },
        { value: "stdio", label: "Sandboxed stdio" },
      ] as const)
    : ([
        { value: "streamable-http", label: "HTTP 流式传输" },
        { value: "sse", label: "SSE 事件流" },
        { value: "stdio", label: "沙箱命令行 (stdio)" },
      ] as const);

  const hookEventOptions = HOOK_EVENTS.map((ev) => ({
    value: ev,
    label: isEn ? HOOK_EVENT_LABELS_EN[ev] : HOOK_EVENT_LABELS_ZH[ev],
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
      setStatusMsg(
        isEn ? `MCP server "${id}" saved.` : `已保存 MCP 服务「${id}」。`,
      );
    }
  };

  const handleRemoveServer = async (id: string): Promise<void> => {
    const updated = await removeMcpServer(id, token);
    if (updated !== null) {
      if (Array.isArray(updated.servers)) {
        setServers(updated.servers);
      }
      setStatusMsg(
        isEn ? `MCP server "${id}" removed.` : `已移除 MCP 服务「${id}」。`,
      );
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
      setStatusMsg(isEn ? "Lifecycle hook saved." : "生命周期拦截钩子已保存。");
    }
  };

  return (
    <div className="flex flex-col gap-ui-3">
      {!expanded ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-card px-4 py-3.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-sans text-small font-medium text-foreground">
              {t("studio.settingsNavExtensions")}
            </span>
            <span className="text-caption text-muted-foreground">
              {t("studio.settingsExtensionsDesc")}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setExpanded(true)}
          >
            {isEn ? "Manage" : "展开管理"}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-border/60 text-small">
          <div className="flex flex-col gap-3 pb-5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 font-sans text-small font-semibold text-foreground">
                {isEn
                  ? `MCP Servers (${servers.length})`
                  : `MCP 服务 (${servers.length})`}
              </h3>
              <span className="text-caption text-muted-foreground">
                {isEn
                  ? `Discovered tools: ${tools.length}`
                  : `已发现工具 ${tools.length}`}
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[8rem_11.25rem_1fr_auto]">
              <Input
                type="text"
                aria-label="MCP Server ID"
                placeholder={isEn ? "id, e.g. github" : "标识，如 github"}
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
                placeholder={
                  isEn ? "https://... or command" : "https://... 或启动命令"
                }
                value={newServerEndpoint}
                onChange={(e) => setNewServerEndpoint(e.target.value)}
              />
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleAddServer()}
              >
                {isEn ? "Add MCP" : "添加 MCP"}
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
                      {isEn ? "Remove" : "移除"}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex flex-col gap-2 py-5">
            <h3 className="m-0 font-sans text-small font-semibold text-foreground">
              {isEn
                ? `Plugin Bundles (${plugins.length})`
                : `本地插件包 (${plugins.length})`}
            </h3>
            {plugins.length === 0 ? (
              <span className="text-caption text-muted-foreground">
                {isEn
                  ? "Place arbor-plugin.json in .arbor/plugins/ or ~/.arbor/plugins/ for auto-discovery."
                  : "将 arbor-plugin.json 放入仓库 .arbor/plugins/ 或全局 ~/.arbor/plugins/ 目录即可自动加载。"}
              </span>
            ) : (
              <ul className="m-0 flex list-none flex-col divide-y divide-border/55 p-0">
                {plugins.map((p) => (
                  <li
                    key={p.id}
                    className="py-2 text-caption text-foreground first:pt-1 last:pb-0"
                  >
                    <strong className="font-medium">{p.name}</strong> v
                    {p.version} ({p.scope}) · {isEn ? "Skills" : "技能"}{" "}
                    {p.skillCount} · {isEn ? "Agents" : "代理"} {p.agentCount} ·{" "}
                    {isEn ? "Hooks" : "钩子"} {p.hookCount} · MCP{" "}
                    {p.mcpServerCount}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-3 pt-5">
            <h3 className="m-0 font-sans text-small font-semibold text-foreground">
              {isEn
                ? `Lifecycle Hooks (${hooks.length})`
                : `生命周期拦截钩子 (${hooks.length})`}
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
                placeholder={isEn ? "shell or *" : "如 shell 或 *"}
                value={newHookMatcher}
                onChange={(e) => setNewHookMatcher(e.target.value)}
              />
              <Input
                type="text"
                aria-label="Hook Command"
                placeholder={
                  isEn ? "Shell command to execute" : "执行的 Shell 命令"
                }
                value={newHookCommand}
                onChange={(e) => setNewHookCommand(e.target.value)}
              />
              <Button
                type="button"
                variant="secondary"
                onClick={() => void handleAddHook()}
              >
                {isEn ? "Add Hook" : "添加钩子"}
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
