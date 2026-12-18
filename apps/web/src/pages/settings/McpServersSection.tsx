import type {
  McpServerConfigDto,
  McpServerStatusDto,
  McpToolDescriptorDto,
  McpTransportKind,
} from "@arbor/api-contracts";
import { useCallback, useEffect, useState } from "react";
import {
  fetchMcpServersResult,
  importMcpServersJsonResult,
  removeMcpServerResult,
  testMcpServerResult,
  upsertMcpServerResult,
} from "../../api/mcpHooksTerminal.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import { Textarea } from "../../components/ui/textarea.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { McpServerCard } from "./McpServerCard.js";
import { McpServerForm } from "./McpServerForm.js";

const parseKeyValueLines = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    const colonIdx = trimmed.indexOf(":");
    const sep =
      eqIdx > 0 && (colonIdx < 0 || eqIdx < colonIdx) ? eqIdx : colonIdx;
    if (sep <= 0) continue;
    const key = trimmed.slice(0, sep).trim();
    const value = trimmed.slice(sep + 1).trim();
    if (key.length > 0) out[key] = value;
  }
  return out;
};

const parseArgsInput = (raw: string): ReadonlyArray<string> => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.includes("\n")) {
    return trimmed
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  const tokens: string[] = [];
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/gu;
  for (const match of trimmed.matchAll(regex)) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    if (token.length > 0) tokens.push(token);
  }
  return tokens;
};

const SAMPLE_MCP_JSON = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}`;

export function McpServersSection({
  token,
  workspaceId,
}: {
  readonly token?: string | null | undefined;
  readonly workspaceId?: string | undefined;
}) {
  const { t } = useI18n();

  const [servers, setServers] = useState<ReadonlyArray<McpServerConfigDto>>([]);
  const [tools, setTools] = useState<ReadonlyArray<McpToolDescriptorDto>>([]);
  const [statuses, setStatuses] = useState<ReadonlyArray<McpServerStatusDto>>(
    [],
  );
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [expandedToolsFor, setExpandedToolsFor] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  // Quick-add inline bar state
  const [quickId, setQuickId] = useState("");
  const [quickEndpoint, setQuickEndpoint] = useState("");

  // Add / Edit form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [serverId, setServerId] = useState("");
  const [serverName, setServerName] = useState("");
  const [transport, setTransport] =
    useState<McpTransportKind>("streamable-http");
  const [scope, setScope] = useState<"global" | "workspace">("global");
  const [url, setUrl] = useState("");
  const [allowLocalhost, setAllowLocalhost] = useState(false);
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [cwd, setCwd] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [envText, setEnvText] = useState("");
  const [clearHeaders, setClearHeaders] = useState(false);
  const [clearEnv, setClearEnv] = useState(false);
  const [testingForm, setTestingForm] = useState(false);
  const [formTestResult, setFormTestResult] = useState<string | null>(null);

  // Import JSON state
  const [importOpen, setImportOpen] = useState(false);
  const [importJson, setImportJson] = useState("");
  const [importAllowLocalhost, setImportAllowLocalhost] = useState(false);
  const [importing, setImporting] = useState(false);

  const loadServers = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const res = await fetchMcpServersResult(token, workspaceId);
    setLoading(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setServers(res.data.servers);
    setTools(res.data.discoveredTools);
    setStatuses(res.data.serverStatuses ?? []);
  }, [token, workspaceId]);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  const resetForm = (): void => {
    setEditingId(null);
    setServerId("");
    setServerName("");
    setTransport("streamable-http");
    setScope("global");
    setUrl("");
    setAllowLocalhost(false);
    setCommand("");
    setArgsText("");
    setCwd("");
    setHeadersText("");
    setEnvText("");
    setClearHeaders(false);
    setClearEnv(false);
    setFormTestResult(null);
  };

  const openCreateForm = (): void => {
    resetForm();
    setImportOpen(false);
    setFormOpen(true);
  };

  const openEditForm = (srv: McpServerConfigDto): void => {
    setEditingId(srv.id);
    setServerId(srv.id);
    setServerName(srv.name);
    setTransport(srv.transport);
    setScope(srv.scope);
    setUrl(srv.url ?? "");
    setAllowLocalhost(srv.allowLocalhost === true);
    setCommand(srv.command ?? "");
    setArgsText((srv.args ?? []).join("\n"));
    setCwd(srv.cwd ?? "");
    setHeadersText("");
    setEnvText("");
    setClearHeaders(false);
    setClearEnv(false);
    setFormTestResult(null);
    setImportOpen(false);
    setFormOpen(true);
  };

  const buildDraftPayload = (): McpServerConfigDto | null => {
    const cleanId = serverId.trim();
    if (cleanId.length === 0) return null;
    const parsedHeaders = parseKeyValueLines(headersText);
    const parsedEnv = parseKeyValueLines(envText);
    const existing = servers.find((s) => s.id === cleanId);
    if (transport === "stdio") {
      const cleanCmd = command.trim();
      if (cleanCmd.length === 0) return null;
      return {
        id: cleanId,
        name: serverName.trim() || cleanId,
        transport: "stdio",
        enabled: existing?.enabled ?? true,
        scope,
        command: cleanCmd,
        args: parseArgsInput(argsText),
        ...(cwd.trim().length > 0 ? { cwd: cwd.trim() } : {}),
        ...(clearEnv
          ? { clearEnv: true }
          : Object.keys(parsedEnv).length > 0
            ? { env: parsedEnv }
            : {}),
      };
    }
    const cleanUrl = url.trim();
    if (cleanUrl.length === 0) return null;
    return {
      id: cleanId,
      name: serverName.trim() || cleanId,
      transport,
      enabled: existing?.enabled ?? true,
      scope,
      url: cleanUrl,
      ...(allowLocalhost ? { allowLocalhost: true } : {}),
      ...(clearHeaders
        ? { clearHeaders: true }
        : Object.keys(parsedHeaders).length > 0
          ? { headers: parsedHeaders }
          : {}),
    };
  };

  const handleQuickAdd = async (): Promise<void> => {
    const cleanId = quickId.trim();
    const cleanTarget = quickEndpoint.trim();
    if (cleanId.length === 0 || cleanTarget.length === 0) return;
    const isHttp = /^https?:\/\//iu.test(cleanTarget);
    const parts = cleanTarget.split(/\s+/u).filter((p) => p.length > 0);
    const payload: McpServerConfigDto = isHttp
      ? {
          id: cleanId,
          name: cleanId,
          transport: "streamable-http",
          enabled: true,
          scope: "global",
          url: cleanTarget,
        }
      : {
          id: cleanId,
          name: cleanId,
          transport: "stdio",
          enabled: true,
          scope: "global",
          command: parts[0] ?? cleanTarget,
          args: parts.slice(1),
        };
    setBusyId("__quick__");
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await upsertMcpServerResult(payload, token, workspaceId);
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setServers(res.data.servers);
    setTools(res.data.discoveredTools);
    setStatuses(res.data.serverStatuses ?? []);
    setQuickId("");
    setQuickEndpoint("");
    setStatusMsg(t("settings.extensions.mcpSavedNotice", { id: cleanId }));
  };

  const handleSaveServer = async (): Promise<void> => {
    const draft = buildDraftPayload();
    if (draft === null) {
      setErrorMsg(t("settings.ext.mcp.missingFieldsError"));
      return;
    }
    setBusyId("__form__");
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await upsertMcpServerResult(draft, token, workspaceId);
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setServers(res.data.servers);
    setTools(res.data.discoveredTools);
    setStatuses(res.data.serverStatuses ?? []);
    setFormOpen(false);
    resetForm();
    setStatusMsg(t("settings.extensions.mcpSavedNotice", { id: draft.id }));
  };

  const handleTestDraft = async (): Promise<void> => {
    const draft = buildDraftPayload();
    if (draft === null) {
      setFormTestResult(t("settings.ext.mcp.missingDraftFieldsError"));
      return;
    }
    setTestingForm(true);
    setFormTestResult(null);
    const res = await testMcpServerResult(draft.id, {
      server: { ...draft, enabled: true },
      token,
      ...(workspaceId ? { workspaceId } : {}),
    });
    setTestingForm(false);
    if (!res.ok) {
      setFormTestResult(
        t("settings.ext.mcp.testFailedPrefix", { error: res.error }),
      );
      return;
    }
    const st = res.data.status;
    if (st.state === "connected") {
      setFormTestResult(
        t("settings.ext.mcp.testConnectedSummary", {
          count: st.toolCount,
          latency: st.latencyMs ?? 0,
        }),
      );
    } else {
      setFormTestResult(
        t("settings.ext.mcp.testNotConnectedPrefix", {
          detail: st.error ?? st.state,
        }),
      );
    }
  };

  const handleToggleServer = async (srv: McpServerConfigDto): Promise<void> => {
    setBusyId(srv.id);
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await upsertMcpServerResult(
      { ...srv, enabled: !srv.enabled },
      token,
      workspaceId,
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setServers(res.data.servers);
    setTools(res.data.discoveredTools);
    setStatuses(res.data.serverStatuses ?? []);
  };

  const handleTestExisting = async (srv: McpServerConfigDto): Promise<void> => {
    setBusyId(srv.id);
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await testMcpServerResult(srv.id, {
      token,
      ...(workspaceId ? { workspaceId } : {}),
    });
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    const nextStatus = res.data.status;
    setStatuses((prev) => [
      ...prev.filter((s) => s.serverId !== srv.id),
      nextStatus,
    ]);
    if (nextStatus.state === "connected") {
      setTools((prev) => [
        ...prev.filter((item) => item.serverId !== srv.id),
        ...res.data.discoveredTools,
      ]);
      setStatusMsg(
        t("settings.ext.mcp.serverConnectedSummary", {
          name: srv.name,
          count: nextStatus.toolCount,
          latency: nextStatus.latencyMs ?? 0,
        }),
      );
    } else {
      setErrorMsg(`[${srv.name}] ${nextStatus.error ?? nextStatus.state}`);
    }
  };

  const handleRemoveServer = async (id: string): Promise<void> => {
    setBusyId(id);
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await removeMcpServerResult(id, token, workspaceId);
    setBusyId(null);
    setConfirmRemoveId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setServers(res.data.servers);
    setTools(res.data.discoveredTools);
    setStatuses(res.data.serverStatuses ?? []);
    setStatusMsg(t("settings.extensions.mcpRemovedNotice", { id }));
  };

  const handleImportJson = async (): Promise<void> => {
    setErrorMsg(null);
    setStatusMsg(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(importJson);
    } catch {
      setErrorMsg(t("settings.ext.mcp.invalidJsonError"));
      return;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      setErrorMsg(t("settings.ext.mcp.invalidImportRootError"));
      return;
    }
    setImporting(true);
    const res = await importMcpServersJsonResult(
      {
        ...(parsed as Record<string, unknown>),
        allowLocalhost: importAllowLocalhost,
      },
      token,
      workspaceId,
    );
    setImporting(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setServers(res.data.servers);
    setTools(res.data.discoveredTools);
    setStatuses(res.data.serverStatuses ?? []);
    setImportOpen(false);
    setImportJson("");
    setStatusMsg(
      res.data.skipped.length > 0
        ? t("settings.ext.mcp.importedWithSkippedNotice", {
            count: res.data.importedIds.length,
            skippedCount: res.data.skipped.length,
            reasons: res.data.skipped
              .map((s) => `${s.id}: ${s.reason}`)
              .join("; "),
          })
        : t("settings.ext.mcp.importedNotice", {
            count: res.data.importedIds.length,
          }),
    );
  };

  const statusById = new Map(statuses.map((s) => [s.serverId, s]));
  const connectedCount = statuses.filter((s) => s.state === "connected").length;
  const transportOptions = [
    {
      value: "streamable-http",
      label: t("settings.extensions.transportStreamableHttp"),
    },
    { value: "sse", label: t("settings.extensions.transportSse") },
    { value: "stdio", label: t("settings.extensions.transportStdio") },
  ] as const;

  const editingExisting =
    editingId !== null ? servers.find((s) => s.id === editingId) : undefined;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-sans text-small font-medium text-foreground">
            {t("settings.extensions.mcpServersHeading", {
              count: servers.length,
            })}
          </span>
          <Badge tone={connectedCount > 0 ? "leaf" : "muted"}>
            {t("settings.ext.mcp.connectedSummary", {
              connected: connectedCount,
              total: servers.length,
            })}
          </Badge>
          <Badge tone="muted">
            {t("settings.extensions.discoveredToolsCount", {
              count: tools.length,
            })}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="quiet"
            loading={loading}
            onClick={() => void loadServers()}
          >
            {t("settings.ext.mcp.refreshReconnect")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              setFormOpen(false);
              setImportOpen((v) => !v);
            }}
          >
            {t("settings.ext.mcp.importJsonAction")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              if (formOpen) {
                setFormOpen(false);
                resetForm();
              } else {
                openCreateForm();
              }
            }}
          >
            {formOpen
              ? t("settings.ext.mcp.hideAdvancedAction")
              : t("settings.ext.mcp.advancedAction")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-background/70 p-2.5">
        <Input
          aria-label="MCP Server ID"
          placeholder={t("settings.extensions.serverIdPlaceholder")}
          value={quickId}
          onChange={(e) => setQuickId(e.target.value)}
          className="w-40"
        />
        <Input
          aria-label="MCP URL or Command"
          placeholder={t("settings.extensions.endpointPlaceholder")}
          value={quickEndpoint}
          onChange={(e) => setQuickEndpoint(e.target.value)}
          className="min-w-48 flex-1 font-mono text-caption"
        />
        <Button
          variant="primary"
          loading={busyId === "__quick__"}
          disabled={
            quickId.trim().length === 0 || quickEndpoint.trim().length === 0
          }
          onClick={() => void handleQuickAdd()}
        >
          {t("settings.extensions.addMcpAction")}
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
      {statusMsg !== null ? (
        <div
          role="status"
          className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-caption text-foreground"
        >
          {statusMsg}
        </div>
      ) : null}

      {importOpen ? (
        <div className="flex flex-col gap-2.5 rounded-md border border-border bg-background/80 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-sans text-small font-medium text-foreground">
              {t("settings.ext.mcp.importTitle")}
            </span>
            <Button
              variant="quiet"
              onClick={() => setImportJson(SAMPLE_MCP_JSON)}
            >
              {t("settings.ext.mcp.insertExample")}
            </Button>
          </div>
          <Textarea
            rows={7}
            className="font-mono text-caption"
            aria-label={t("settings.ext.mcp.importJsonAria")}
            placeholder={SAMPLE_MCP_JSON}
            value={importJson}
            onChange={(e) => setImportJson(e.target.value)}
          />
          <Checkbox
            checked={importAllowLocalhost}
            onCheckedChange={setImportAllowLocalhost}
            label={t("settings.ext.mcp.importAllowLocalhost")}
          />
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              loading={importing}
              disabled={importJson.trim().length === 0}
              onClick={() => void handleImportJson()}
            >
              {t("settings.ext.mcp.importAndConnect")}
            </Button>
            <Button variant="quiet" onClick={() => setImportOpen(false)}>
              {t("settings.ext.common.cancel")}
            </Button>
          </div>
        </div>
      ) : null}

      {formOpen ? (
        <McpServerForm
          t={t}
          editingId={editingId}
          editingExisting={editingExisting}
          serverId={serverId}
          serverName={serverName}
          transport={transport}
          scope={scope}
          url={url}
          allowLocalhost={allowLocalhost}
          command={command}
          argsText={argsText}
          cwd={cwd}
          envText={envText}
          headersText={headersText}
          clearEnv={clearEnv}
          clearHeaders={clearHeaders}
          formTestResult={formTestResult}
          testingForm={testingForm}
          saving={busyId === "__form__"}
          transportOptions={transportOptions}
          onChangeServerId={setServerId}
          onChangeServerName={setServerName}
          onChangeTransport={setTransport}
          onChangeScope={setScope}
          onChangeUrl={setUrl}
          onChangeAllowLocalhost={setAllowLocalhost}
          onChangeCommand={setCommand}
          onChangeArgsText={setArgsText}
          onChangeCwd={setCwd}
          onChangeEnvText={setEnvText}
          onChangeHeadersText={setHeadersText}
          onChangeClearEnv={setClearEnv}
          onChangeClearHeaders={setClearHeaders}
          onTestDraft={() => void handleTestDraft()}
          onSave={() => void handleSaveServer()}
          onCancel={() => {
            setFormOpen(false);
            resetForm();
          }}
        />
      ) : null}

      {servers.length === 0 && !loading ? (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">
          {t("settings.ext.mcp.emptyHint")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {servers.map((srv) => {
            const serverTools = tools.filter(
              (item) => item.serverId === srv.id,
            );
            return (
              <McpServerCard
                key={srv.id}
                t={t}
                srv={srv}
                status={statusById.get(srv.id)}
                serverTools={serverTools}
                toolsOpen={expandedToolsFor === srv.id}
                busy={busyId === srv.id}
                confirmingRemove={confirmRemoveId === srv.id}
                onToggleTools={() =>
                  setExpandedToolsFor(
                    expandedToolsFor === srv.id ? null : srv.id,
                  )
                }
                onToggleEnabled={() => void handleToggleServer(srv)}
                onTest={() => void handleTestExisting(srv)}
                onEdit={() => openEditForm(srv)}
                onStartRemove={() => setConfirmRemoveId(srv.id)}
                onConfirmRemove={() => void handleRemoveServer(srv.id)}
                onCancelRemove={() => setConfirmRemoveId(null)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
