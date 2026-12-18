import type {
  McpServerConfigDto,
  McpTransportKind,
} from "@arbor/api-contracts";
import { useId } from "react";
import { Button } from "../../components/Button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import { Select } from "../../components/ui/select.js";
import { Textarea } from "../../components/ui/textarea.js";
import type { TranslateFn } from "../../i18n/types.js";

export function McpServerForm({
  t,
  editingId,
  editingExisting,
  serverId,
  serverName,
  transport,
  scope,
  url,
  allowLocalhost,
  command,
  argsText,
  cwd,
  envText,
  headersText,
  clearEnv,
  clearHeaders,
  formTestResult,
  testingForm,
  saving,
  transportOptions,
  onChangeServerId,
  onChangeServerName,
  onChangeTransport,
  onChangeScope,
  onChangeUrl,
  onChangeAllowLocalhost,
  onChangeCommand,
  onChangeArgsText,
  onChangeCwd,
  onChangeEnvText,
  onChangeHeadersText,
  onChangeClearEnv,
  onChangeClearHeaders,
  onTestDraft,
  onSave,
  onCancel,
}: {
  readonly t: TranslateFn;
  readonly editingId: string | null;
  readonly editingExisting: McpServerConfigDto | undefined;
  readonly serverId: string;
  readonly serverName: string;
  readonly transport: McpTransportKind;
  readonly scope: "global" | "workspace";
  readonly url: string;
  readonly allowLocalhost: boolean;
  readonly command: string;
  readonly argsText: string;
  readonly cwd: string;
  readonly envText: string;
  readonly headersText: string;
  readonly clearEnv: boolean;
  readonly clearHeaders: boolean;
  readonly formTestResult: string | null;
  readonly testingForm: boolean;
  readonly saving: boolean;
  readonly transportOptions: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
  }>;
  readonly onChangeServerId: (v: string) => void;
  readonly onChangeServerName: (v: string) => void;
  readonly onChangeTransport: (v: McpTransportKind) => void;
  readonly onChangeScope: (v: "global" | "workspace") => void;
  readonly onChangeUrl: (v: string) => void;
  readonly onChangeAllowLocalhost: (v: boolean) => void;
  readonly onChangeCommand: (v: string) => void;
  readonly onChangeArgsText: (v: string) => void;
  readonly onChangeCwd: (v: string) => void;
  readonly onChangeEnvText: (v: string) => void;
  readonly onChangeHeadersText: (v: string) => void;
  readonly onChangeClearEnv: (v: boolean) => void;
  readonly onChangeClearHeaders: (v: boolean) => void;
  readonly onTestDraft: () => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}) {
  const uid = useId();
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border bg-background/80 p-3">
      <div className="font-sans text-small font-medium text-foreground">
        {editingId !== null
          ? t("settings.ext.mcp.editTitle", { id: editingId })
          : t("settings.ext.mcp.addTitle")}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="flex flex-col gap-1 text-caption text-muted-foreground">
          <label htmlFor={`${uid}-id`}>
            {t("settings.ext.mcp.serverIdLabel")}
          </label>
          <Input
            id={`${uid}-id`}
            value={serverId}
            disabled={editingId !== null}
            placeholder="e.g. github / filesystem"
            onChange={(e) => onChangeServerId(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1 text-caption text-muted-foreground">
          <label htmlFor={`${uid}-name`}>
            {t("settings.ext.mcp.displayNameLabel")}
          </label>
          <Input
            id={`${uid}-name`}
            value={serverName}
            placeholder={t("settings.ext.mcp.displayNamePlaceholder")}
            onChange={(e) => onChangeServerName(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1 text-caption text-muted-foreground">
          <label htmlFor={`${uid}-transport`}>
            {t("settings.ext.mcp.transportLabel")}
          </label>
          <Select
            id={`${uid}-transport`}
            value={transport}
            options={transportOptions}
            onValueChange={(next) =>
              onChangeTransport(next as McpTransportKind)
            }
          />
        </div>
        <div className="flex flex-col gap-1 text-caption text-muted-foreground">
          <label htmlFor={`${uid}-scope`}>
            {t("settings.ext.mcp.scopeLabel")}
          </label>
          <Select
            id={`${uid}-scope`}
            value={scope}
            options={[
              {
                value: "global",
                label: t("settings.ext.mcp.globalScopeOption"),
              },
              {
                value: "workspace",
                label: t("settings.ext.mcp.workspaceScopeOption"),
              },
            ]}
            onValueChange={(next) =>
              onChangeScope(next as "global" | "workspace")
            }
          />
        </div>
      </div>

      {transport === "stdio" ? (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-cmd`}>
                {t("settings.ext.mcp.commandLabel")}
              </label>
              <Input
                id={`${uid}-cmd`}
                value={command}
                placeholder="npx / uvx / node / python3"
                onChange={(e) => onChangeCommand(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-cwd`}>
                {t("settings.ext.mcp.cwdLabel")}
              </label>
              <Input
                id={`${uid}-cwd`}
                value={cwd}
                placeholder="."
                onChange={(e) => onChangeCwd(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-args`}>
              {t("settings.ext.mcp.argsLabel")}
            </label>
            <Textarea
              id={`${uid}-args`}
              rows={3}
              className="font-mono text-caption"
              placeholder={"-y\n@modelcontextprotocol/server-filesystem\n."}
              value={argsText}
              onChange={(e) => onChangeArgsText(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-env`}>
              {t("settings.ext.mcp.envLabel")}
            </label>
            <Textarea
              id={`${uid}-env`}
              rows={3}
              className="font-mono text-caption"
              placeholder={
                editingExisting?.envKeys?.length
                  ? t("settings.ext.mcp.envSavedPlaceholder", {
                      keys: editingExisting.envKeys.join(", "),
                    })
                  : "API_TOKEN=..."
              }
              value={envText}
              onChange={(e) => onChangeEnvText(e.target.value)}
            />
          </div>
          {editingExisting?.envKeys?.length ? (
            <Checkbox
              checked={clearEnv}
              onCheckedChange={onChangeClearEnv}
              label={t("settings.ext.mcp.clearEnvLabel")}
            />
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-url`}>
              {t("settings.ext.mcp.urlLabel")}
            </label>
            <Input
              id={`${uid}-url`}
              value={url}
              placeholder="https://mcp.example.com/mcp"
              onChange={(e) => onChangeUrl(e.target.value)}
            />
          </div>
          <Checkbox
            checked={allowLocalhost}
            onCheckedChange={onChangeAllowLocalhost}
            label={t("settings.ext.mcp.allowLocalhostLabel")}
          />
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-headers`}>
              {t("settings.ext.mcp.headersLabel")}
            </label>
            <Textarea
              id={`${uid}-headers`}
              rows={3}
              className="font-mono text-caption"
              placeholder={
                editingExisting?.headerKeys?.length
                  ? t("settings.ext.mcp.headersSavedPlaceholder", {
                      keys: editingExisting.headerKeys.join(", "),
                    })
                  : "Authorization: Bearer ..."
              }
              value={headersText}
              onChange={(e) => onChangeHeadersText(e.target.value)}
            />
          </div>
          {editingExisting?.headersConfigured ? (
            <Checkbox
              checked={clearHeaders}
              onCheckedChange={onChangeClearHeaders}
              label={t("settings.ext.mcp.clearHeadersLabel")}
            />
          ) : null}
        </div>
      )}

      {formTestResult !== null ? (
        <p className="rounded bg-secondary/40 px-2.5 py-1.5 text-caption text-foreground">
          {formTestResult}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" loading={testingForm} onClick={onTestDraft}>
          {t("settings.ext.mcp.testConnectionAction")}
        </Button>
        <Button variant="primary" loading={saving} onClick={onSave}>
          {t("settings.ext.mcp.saveAndSyncAction")}
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          {t("settings.ext.common.cancel")}
        </Button>
      </div>
    </div>
  );
}
