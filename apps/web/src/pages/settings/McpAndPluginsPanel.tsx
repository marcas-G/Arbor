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
import { Card } from "../../components/Card.js";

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
}: {
  readonly token?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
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
        setServers(mcpData.servers);
        setTools(mcpData.discoveredTools);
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
      setServers(updated.servers);
      setNewServerId("");
      setNewServerEndpoint("");
      setStatusMsg(`MCP server "${id}" saved.`);
    }
  };

  const handleRemoveServer = async (id: string): Promise<void> => {
    const updated = await removeMcpServer(id, token);
    if (updated !== null) {
      setServers(updated.servers);
      setStatusMsg(`MCP server "${id}" removed.`);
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
      setStatusMsg("Lifecycle hook saved.");
    }
  };

  return (
    <Card title="MCP 生态、插件包与生命周期 Hooks / MCP, Plugins & Hooks">
      {!expanded ? (
        <div className="flex items-center justify-between gap-3 text-caption">
          <span className="text-muted-foreground">
            管理外部 MCP 服务器、arbor-plugin.json 插件包以及 PreToolUse /
            PreClaimCompletion 确定性 Hooks。
          </span>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setExpanded(true)}
          >
            展开管理 / Manage Extensions
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4 text-caption">
          <div className="flex flex-col gap-2">
            <h3 className="m-0 font-semibold text-foreground">
              MCP Servers ({servers.length}) · Discovered Tools ({tools.length})
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="MCP Server ID"
                placeholder="server-id (e.g. github)"
                value={newServerId}
                onChange={(e) => setNewServerId(e.target.value)}
                className="rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <select
                aria-label="MCP Transport"
                value={newServerTransport}
                onChange={(e) =>
                  setNewServerTransport(e.target.value as McpTransportKind)
                }
                className="rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              >
                <option value="streamable-http">Streamable HTTP</option>
                <option value="sse">SSE</option>
                <option value="stdio">Sandboxed stdio</option>
              </select>
              <input
                type="text"
                aria-label="MCP URL or Command"
                placeholder="https://... or command"
                value={newServerEndpoint}
                onChange={(e) => setNewServerEndpoint(e.target.value)}
                className="min-w-[200px] flex-1 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleAddServer()}
              >
                添加 MCP
              </Button>
            </div>
            {servers.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {servers.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between rounded border border-solid border-border bg-surface-subtle px-2 py-1"
                  >
                    <span className="font-mono text-foreground">
                      {s.id} [{s.transport}] {s.url ?? s.command ?? ""}
                    </span>
                    <Button
                      type="button"
                      variant="quiet"
                      onClick={() => void handleRemoveServer(s.id)}
                    >
                      移除
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <h3 className="m-0 font-semibold text-foreground">
              Plugin Bundles ({plugins.length})
            </h3>
            {plugins.length === 0 ? (
              <span className="text-muted-foreground">
                将 arbor-plugin.json 放入 .arbor/plugins/ 或 ~/.arbor/plugins/
                即可自动发现。
              </span>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {plugins.map((p) => (
                  <li
                    key={p.id}
                    className="rounded border border-solid border-border bg-surface-subtle px-2 py-1 text-foreground"
                  >
                    <strong>{p.name}</strong> v{p.version} ({p.scope}) · Skills{" "}
                    {p.skillCount} · Agents {p.agentCount} · Hooks {p.hookCount}{" "}
                    · MCP {p.mcpServerCount}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <h3 className="m-0 font-semibold text-foreground">
              Deterministic Lifecycle Hooks ({hooks.length})
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Hook Event"
                value={newHookEvent}
                onChange={(e) =>
                  setNewHookEvent(e.target.value as LifecycleHookEvent)
                }
                className="rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              >
                {HOOK_EVENTS.map((ev) => (
                  <option key={ev} value={ev}>
                    {ev}
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label="Hook Matcher"
                placeholder="matcher (e.g. shell or *)"
                value={newHookMatcher}
                onChange={(e) => setNewHookMatcher(e.target.value)}
                className="w-36 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <input
                type="text"
                aria-label="Hook Command"
                placeholder="command (exit 2 blocks & feeds stderr)"
                value={newHookCommand}
                onChange={(e) => setNewHookCommand(e.target.value)}
                className="min-w-[200px] flex-1 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleAddHook()}
              >
                添加 Hook
              </Button>
            </div>
            {hooks.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {hooks.map((h) => (
                  <li
                    key={h.id}
                    className="rounded border border-solid border-border bg-surface-subtle px-2 py-1 font-mono text-foreground"
                  >
                    [{h.event}] matcher={h.matcher ?? "*"} →{" "}
                    {h.command ?? h.webhookUrl ?? ""}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {statusMsg !== null ? (
            <span className="text-muted-foreground">{statusMsg}</span>
          ) : null}
        </div>
      )}
    </Card>
  );
}
