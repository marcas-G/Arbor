import type { Problem } from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type HostModelDeployment,
  type HostModelsSnapshot,
  mutateHostModelsConfig,
} from "../api/hostConfig.js";
import type { ModelProtocolFamily } from "../api/modelCatalog.js";
import {
  notifyModelConfigured,
  readBootModelName,
  recordBootModelName,
  requestModelSetupDialog,
} from "../api/modelConfigurationEvents.js";
import { Icon } from "../components/Icon.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { MessageKey } from "../i18n/types.js";

const protocolGroupLabelKey: Readonly<Record<ModelProtocolFamily, MessageKey>> =
  {
    "openai-responses": "settings.modelServices.protocols.openaiResponses",
    "anthropic-messages": "settings.modelServices.protocols.anthropicMessages",
    "google-gemini": "settings.modelServices.protocols.googleGemini",
  };

function formatEndpointHost(raw: string | null): string | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

/**
 * Open-source agent style composer model switcher dropdown (modeled after
 * OpenCode / LobeChat / Cline):
 * - Displays ONLY real configured host deployments (never fake/default models).
 * - Supports instant 1-click hot-switching in multi-model mode, fuzzy search
 *   when >= 5 deployments exist, and direct entry to Model Settings / Setup.
 */
export function StudioModelSwitcher({
  token,
  hostModels,
  loading = false,
  onUnauthenticated,
  onOpenModelSettings,
}: {
  readonly token: string | null;
  readonly hostModels: HostModelsSnapshot | undefined;
  readonly loading?: boolean | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onOpenModelSettings: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  const deployments = useMemo<ReadonlyArray<HostModelDeployment>>(() => {
    if (hostModels?.ok === true && hostModels.mode === "multi-model") {
      return hostModels.deployments;
    }
    return [];
  }, [hostModels]);

  useEffect(() => {
    if (open && deployments.length >= 5) {
      queueMicrotask(() => {
        searchInputRef.current?.focus();
      });
    }
  }, [deployments.length, open]);

  const activeModelLabel = useMemo<string | null>(() => {
    if (hostModels?.ok === true) {
      if (hostModels.mode === "multi-model") {
        const active =
          hostModels.deployments.find((d) => d.isDefault) ??
          hostModels.deployments[0];
        return active?.model ?? null;
      }
      if (hostModels.configured && hostModels.activeModel !== null) {
        return hostModels.activeModel;
      }
      return null;
    }
    return readBootModelName();
  }, [hostModels]);

  const isConfigured = activeModelLabel !== null;

  const filteredDeployments = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (q === "") return deployments;
    return deployments.filter((dep) =>
      `${dep.model} ${dep.label ?? ""} ${dep.endpoint}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [deployments, search]);

  const groupedDeployments = useMemo(() => {
    const groups = new Map<ModelProtocolFamily, HostModelDeployment[]>();
    for (const dep of filteredDeployments) {
      const bucket = groups.get(dep.protocol);
      if (bucket === undefined) {
        groups.set(dep.protocol, [dep]);
      } else {
        bucket.push(dep);
      }
    }
    return Array.from(groups.entries());
  }, [filteredDeployments]);

  const handleSelectDeployment = async (dep: HostModelDeployment) => {
    if (dep.isDefault || switchingId !== null) return;
    setSwitchError(null);
    setSwitchingId(dep.deploymentId);
    try {
      const outcome = await mutateHostModelsConfig(
        {
          action: "set-default",
          deploymentId: dep.deploymentId,
          deployment: dep,
        },
        { token, onUnauthenticated },
      );
      if (!outcome.ok) {
        setSwitchError(t("studio.modelSwitchFailed"));
        return;
      }
      recordBootModelName(dep.model);
      void queryClient.invalidateQueries({
        queryKey: ["host-config", "models"],
      });
      notifyModelConfigured();
      setOpen(false);
    } finally {
      setSwitchingId(null);
    }
  };

  const legacyEndpointHost =
    hostModels?.ok === true && hostModels.mode === "legacy-single-model"
      ? formatEndpointHost(hostModels.endpoint)
      : null;

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setSearch("");
          setSwitchError(null);
        }
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={activeModelLabel ?? t("studio.dockModelConfigure")}
          aria-busy={switchingId !== null || undefined}
          className={
            isConfigured
              ? "arbor-ui-ease inline-flex h-[30px] min-h-[30px] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border border-solid border-transparent bg-transparent px-2.5 py-0 font-sans text-small text-muted-foreground hover:bg-surface-subtle hover:text-foreground data-[state=open]:bg-surface-subtle data-[state=open]:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-sm:gap-1 max-sm:px-1.5"
              : "arbor-ui-ease inline-flex h-[30px] min-h-[30px] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border border-solid border-border/70 bg-surface-subtle/60 px-2.5 py-0 font-sans text-small font-medium text-foreground hover:border-border-strong hover:bg-surface-subtle data-[state=open]:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-sm:gap-1 max-sm:px-1.5"
          }
        >
          <Icon
            name="spark"
            size={13}
            className={
              isConfigured
                ? "shrink-0 text-accent-foreground max-sm:hidden"
                : "shrink-0 text-primary"
            }
          />
          <span className="max-w-40 truncate max-sm:max-w-[4.25rem]">
            {activeModelLabel ?? t("studio.dockModelConfigure")}
          </span>
          <Icon name="chevron-down" size={12} className="shrink-0 opacity-65" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        side="top"
        align="start"
        className="w-[17.5rem] rounded-lg border-border/75 p-1.5 shadow-float"
      >
        {deployments.length >= 5 ? (
          <div className="mb-1 flex items-center gap-1.5 rounded-sm border border-solid border-border bg-background px-2 py-1 focus-within:border-primary">
            <Icon
              name="command"
              size={12}
              className="pointer-events-none shrink-0 text-subtle"
            />
            <input
              ref={searchInputRef}
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setOpen(false);
                  return;
                }
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
                  event.stopPropagation();
                }
              }}
              placeholder={t("studio.modelSearchPlaceholder")}
              aria-label={t("studio.modelSearchAria")}
              className="h-5 min-w-0 flex-1 border-0 bg-transparent font-sans text-caption text-foreground placeholder:text-muted-foreground focus-visible:outline-none"
            />
          </div>
        ) : null}

        {hostModels?.ok === true && hostModels.mode === "multi-model" ? (
          deployments.length === 0 ? (
            <p className="m-0 px-2.5 py-2 text-caption text-muted-foreground">
              {t("studio.modelEmpty")}
            </p>
          ) : filteredDeployments.length === 0 ? (
            <p className="m-0 px-2.5 py-2 text-caption text-muted-foreground">
              {t("studio.modelNoMatch")}
            </p>
          ) : (
            <div className="arbor-thin-scroll max-h-60 overflow-y-auto">
              {groupedDeployments.map(([protocol, items], groupIdx) => (
                <div key={protocol}>
                  {groupIdx > 0 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuLabel>
                    {groupedDeployments.length > 1
                      ? t(protocolGroupLabelKey[protocol])
                      : t("studio.modelGroupConfigured")}
                  </DropdownMenuLabel>
                  {items.map((dep) => {
                    const isSwitching = switchingId === dep.deploymentId;
                    const hasIssue =
                      !dep.hasConfiguredKey || dep.lastCheckStatus === "failed";
                    const issueLabel = !dep.hasConfiguredKey
                      ? t("studio.modelIssueMissingKey")
                      : t("studio.modelIssueCheckFailed");
                    return (
                      <DropdownMenuItem
                        key={dep.deploymentId}
                        disabled={switchingId !== null}
                        aria-busy={isSwitching || undefined}
                        onSelect={(event) => {
                          event.preventDefault();
                          void handleSelectDeployment(dep);
                        }}
                        className="min-h-8 justify-between gap-2 px-2.5 py-1.5"
                      >
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate font-mono text-caption font-medium text-foreground">
                            {dep.model}
                          </span>
                          {dep.label !== null && dep.label !== dep.model ? (
                            <span className="truncate font-sans text-caption text-muted-foreground">
                              {dep.label}
                            </span>
                          ) : null}
                        </div>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {isSwitching ? (
                            <span className="font-sans text-caption text-muted-foreground">
                              {t("studio.modelSwitching")}
                            </span>
                          ) : (
                            <>
                              {hasIssue ? (
                                <span
                                  role="img"
                                  title={issueLabel}
                                  aria-label={issueLabel}
                                  className="inline-flex"
                                >
                                  <Icon
                                    name="attention"
                                    size={12}
                                    className="text-attention"
                                  />
                                </span>
                              ) : null}
                              {dep.isDefault ? (
                                <Icon
                                  name="check"
                                  size={13}
                                  className="text-accent-foreground"
                                />
                              ) : null}
                            </>
                          )}
                        </span>
                      </DropdownMenuItem>
                    );
                  })}
                </div>
              ))}
            </div>
          )
        ) : activeModelLabel !== null ? (
          <div>
            <DropdownMenuLabel>
              {t("studio.modelActiveLabel")}
            </DropdownMenuLabel>
            <DropdownMenuItem
              onSelect={() => setOpen(false)}
              className="min-h-8 justify-between gap-2 px-2.5 py-1.5"
            >
              <div className="flex min-w-0 flex-col">
                <span className="truncate font-mono text-caption font-medium text-foreground">
                  {activeModelLabel}
                </span>
                {legacyEndpointHost !== null ? (
                  <span className="truncate font-mono text-caption text-muted-foreground">
                    {legacyEndpointHost}
                  </span>
                ) : null}
              </div>
              <Icon
                name="check"
                size={13}
                className="shrink-0 text-accent-foreground"
              />
            </DropdownMenuItem>
          </div>
        ) : hostModels === undefined && loading ? (
          <p className="m-0 px-2.5 py-2 text-caption text-muted-foreground">
            {t("studio.modelLoading")}
          </p>
        ) : (
          <p className="m-0 px-2.5 py-2 text-caption text-muted-foreground">
            {t("studio.modelEmpty")}
          </p>
        )}

        {switchError !== null ? (
          <p
            role="alert"
            className="m-0 px-2.5 py-1 text-caption text-destructive"
          >
            {switchError}
          </p>
        ) : null}

        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            setOpen(false);
            if (!isConfigured) {
              requestModelSetupDialog("manual");
            } else {
              onOpenModelSettings();
            }
          }}
          className="min-h-8 gap-2 px-2.5 py-1.5 text-caption text-muted-foreground hover:text-foreground"
        >
          <Icon name="settings" size={13} className="shrink-0" />
          <span>
            {isConfigured
              ? t("studio.modelManageAction")
              : t("studio.modelConfigureAction")}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
