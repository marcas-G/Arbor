import type {
  McpServerConfigDto,
  McpServerStatusDto,
  McpToolDescriptorDto,
} from "@arbor/api-contracts";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import type { TranslateFn } from "../../i18n/types.js";

export function McpServerCard({
  t,
  srv,
  status,
  serverTools,
  toolsOpen,
  busy,
  confirmingRemove,
  onToggleTools,
  onToggleEnabled,
  onTest,
  onEdit,
  onStartRemove,
  onConfirmRemove,
  onCancelRemove,
}: {
  readonly t: TranslateFn;
  readonly srv: McpServerConfigDto;
  readonly status: McpServerStatusDto | undefined;
  readonly serverTools: ReadonlyArray<McpToolDescriptorDto>;
  readonly toolsOpen: boolean;
  readonly busy: boolean;
  readonly confirmingRemove: boolean;
  readonly onToggleTools: () => void;
  readonly onToggleEnabled: () => void;
  readonly onTest: () => void;
  readonly onEdit: () => void;
  readonly onStartRemove: () => void;
  readonly onConfirmRemove: () => void;
  readonly onCancelRemove: () => void;
}) {
  const statusTone =
    !srv.enabled || status?.state === "disabled"
      ? "muted"
      : status?.state === "connected"
        ? "leaf"
        : status?.state === "error"
          ? "danger"
          : "attention";
  const statusLabel = !srv.enabled
    ? t("settings.ext.common.disabled")
    : status === undefined
      ? t("settings.ext.mcp.statusPending")
      : status.state === "connected"
        ? status.latencyMs !== undefined
          ? t("settings.ext.mcp.statusConnectedLatency", {
              count: status.toolCount,
              latency: status.latencyMs,
            })
          : t("settings.ext.mcp.statusConnected", {
              count: status.toolCount,
            })
        : status.state === "error"
          ? t("settings.ext.mcp.statusError")
          : t("settings.ext.mcp.statusSkipped");
  const targetSummary =
    srv.transport === "stdio"
      ? [srv.command ?? "", ...(srv.args ?? [])].join(" ").trim()
      : (srv.url ?? "");

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-background/60 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-sans text-small font-medium text-foreground">
              {srv.name} [{srv.transport}]
            </span>
            <Badge tone={statusTone}>{statusLabel}</Badge>
            <Badge tone="muted">
              {srv.scope === "workspace"
                ? t("settings.ext.common.workspaceScope")
                : t("settings.ext.common.globalScope")}
            </Badge>
          </div>
          <div className="break-all font-mono text-caption text-muted-foreground">
            {targetSummary}
          </div>
          {(srv.envKeys?.length ?? 0) > 0 ||
          (srv.headerKeys?.length ?? 0) > 0 ||
          srv.headersConfigured ? (
            <div className="flex flex-wrap gap-1">
              {(srv.envKeys ?? []).map((k) => (
                <span
                  key={`env-${k}`}
                  className="rounded bg-secondary/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  env:{k}
                </span>
              ))}
              {(srv.headerKeys ?? []).map((k) => (
                <span
                  key={`hdr-${k}`}
                  className="rounded bg-secondary/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  header:{k}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="quiet" disabled={busy} onClick={onToggleEnabled}>
            {srv.enabled
              ? t("settings.ext.common.disable")
              : t("settings.ext.common.enable")}
          </Button>
          <Button variant="secondary" loading={busy} onClick={onTest}>
            {t("settings.ext.common.test")}
          </Button>
          <Button variant="quiet" onClick={onEdit}>
            {t("settings.ext.common.edit")}
          </Button>
          {confirmingRemove ? (
            <>
              <Button variant="danger" loading={busy} onClick={onConfirmRemove}>
                {t("settings.ext.common.confirmRemove")}
              </Button>
              <Button variant="quiet" onClick={onCancelRemove}>
                {t("settings.ext.common.cancel")}
              </Button>
            </>
          ) : (
            <Button variant="quiet" onClick={onStartRemove}>
              {t("settings.extensions.removeMcpAction")}
            </Button>
          )}
        </div>
      </div>

      {status?.error ? (
        <p className="rounded bg-destructive/10 px-2.5 py-1.5 text-caption text-destructive">
          {status.error}
        </p>
      ) : null}

      {serverTools.length > 0 ? (
        <div className="border-t border-border/60 pt-2">
          <button
            type="button"
            className="text-caption font-medium text-muted-foreground hover:text-foreground"
            onClick={onToggleTools}
          >
            {toolsOpen
              ? `▾ ${t("settings.ext.mcp.hideTools", { count: serverTools.length })}`
              : `▸ ${t("settings.ext.mcp.showTools", { count: serverTools.length })}`}
          </button>
          {toolsOpen ? (
            <ul className="mt-2 flex flex-col gap-1.5">
              {serverTools.map((tool) => (
                <li
                  key={tool.qualifiedName}
                  className="rounded border border-border/50 bg-secondary/20 px-2.5 py-1.5 text-caption"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-medium text-foreground">
                      {tool.name}
                    </span>
                    <Badge
                      tone={
                        tool.destructive
                          ? "danger"
                          : tool.readOnly
                            ? "muted"
                            : "attention"
                      }
                    >
                      {tool.destructive
                        ? t("settings.ext.mcp.toolDestructive")
                        : tool.readOnly
                          ? t("settings.ext.mcp.toolReadOnly")
                          : t("settings.ext.mcp.toolWrite")}
                    </Badge>
                  </div>
                  {tool.description ? (
                    <p className="mt-0.5 text-muted-foreground">
                      {tool.description}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
