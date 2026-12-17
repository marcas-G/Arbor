import type { GlobalSearchHitDto, TreeViewNode } from "@arbor/api-contracts";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "cmdk";
import { useEffect, useState } from "react";
import { queryGlobalSearchApi } from "../api/batch4Platform.js";
import { navigate, navigateToStudio, type Route } from "../api/router.js";
import { Icon } from "../components/Icon.js";
import {
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../components/ui/dialog.js";
import { useCompactLayout } from "../components/useCompactLayout.js";
import { resolveEnumLabel, WORKSPACE_STATUS_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useTheme } from "../theme/ThemeProvider.js";
import type { StudioCanvasMode } from "./StudioContext.js";
import { deriveWorkspaceDotState, StudioStatusDot } from "./StudioStatusDot.js";

const COMMAND_GROUP_CLASS =
  "[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:font-sans [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-subtle";

const COMMAND_ITEM_CLASS =
  "arbor-ui-ease flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-small text-foreground aria-selected:bg-accent/70 aria-selected:text-accent-foreground data-[selected=true]:bg-accent/70 data-[selected=true]:text-accent-foreground";

export function StudioCommandPalette({
  open,
  onOpenChange,
  route,
  projectUnavailable = false,
  token,
  workspaces,
  onOpenProjects,
  onOpenSettingsModal,
  onSelectStudioMode,
  onDiveWorkspace,
  onDismissOverlays,
}: {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly route: Route | null;
  readonly projectUnavailable?: boolean | undefined;
  readonly token?: string | null | undefined;
  readonly workspaces: ReadonlyArray<TreeViewNode>;
  readonly onOpenProjects: () => void;
  readonly onOpenSettingsModal: () => void;
  readonly onSelectStudioMode?: ((mode: StudioCanvasMode) => void) | undefined;
  readonly onDiveWorkspace?: ((workspaceId: string) => void) | undefined;
  readonly onDismissOverlays?: (() => void) | undefined;
}) {
  const { locale, setLocale, t } = useI18n();
  const { resolvedTheme, setPreference } = useTheme();
  const mobileViewport = useCompactLayout(768);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<
    ReadonlyArray<GlobalSearchHitDto>
  >([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) {
      setSearchQuery("");
      setSearchHits([]);
      setSearching(false);
    }
  }, [open]);

  const projectId = route?.projectId ?? null;

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!open || trimmed.length === 0) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = setTimeout(() => {
      void queryGlobalSearchApi(trimmed, projectId ?? undefined, token)
        .then((res) => {
          if (active) setSearchHits(Array.isArray(res.hits) ? res.hits : []);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, projectId, searchQuery, token]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        typeof document === "undefined" ||
        document.querySelector('[data-model-setup-gate="true"]') !== null
      ) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onOpenChange, open]);

  const runAndClose = (action: () => void): void => {
    onOpenChange(false);
    action();
  };

  const openSearchHit = (hit: GlobalSearchHitDto): void => {
    runAndClose(() => {
      onDismissOverlays?.();
      if (hit.workspaceId !== undefined) {
        if (
          route?.name === "workbench" &&
          route.projectId === hit.projectId &&
          onDiveWorkspace !== undefined
        ) {
          onDiveWorkspace(hit.workspaceId);
        } else {
          navigateToStudio(hit.projectId, {
            stream: hit.workspaceId,
            inspect: hit.workspaceId,
            inspector: true,
          });
        }
      } else {
        navigate({ name: "workbench", projectId: hit.projectId });
      }
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="arbor-scrim fixed inset-0 z-[1100] backdrop-blur-xs" />
        <DialogContent
          aria-describedby={undefined}
          className="fixed top-[13vh] left-1/2 z-[1101] flex w-[min(34rem,calc(100%-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-solid border-border/75 bg-popover/98 p-0 text-popover-foreground shadow-float backdrop-blur-md focus:outline-none"
        >
          <DialogTitle className="sr-only">
            {t("studio.commandPaletteTitle")}
          </DialogTitle>
          <Command
            label={t("studio.commandPaletteTitle")}
            className="flex w-full flex-col bg-transparent font-sans"
          >
            <div className="flex items-center gap-2.5 border-0 border-b border-solid border-border/60 px-4 py-3">
              <Icon name="command" size={14} className="shrink-0 text-subtle" />
              <CommandInput
                autoFocus
                value={searchQuery}
                onValueChange={setSearchQuery}
                placeholder={t("studio.commandPalettePlaceholder")}
                className="min-w-0 flex-1 border-0 bg-transparent font-sans text-small text-foreground placeholder:text-subtle focus:outline-none"
              />
              <kbd className="rounded-sm border border-solid border-border/70 bg-surface-subtle/70 px-1.5 py-0.5 font-mono text-caption text-subtle">
                ESC
              </kbd>
            </div>
            <CommandList className="arbor-thin-scroll max-h-80 overflow-y-auto p-2">
              <CommandEmpty className="py-6 text-center text-small text-subtle">
                {searching
                  ? t("studio.cmdSearching")
                  : t("studio.commandPaletteEmpty")}
              </CommandEmpty>

              {searchHits.length > 0 ? (
                <>
                  <CommandGroup
                    heading={t("studio.cmdSearchGroupHeading")}
                    className={COMMAND_GROUP_CLASS}
                  >
                    {searchHits.map((hit) => (
                      <CommandItem
                        key={`search:${hit.kind}:${hit.id}`}
                        value={`${searchQuery} ${hit.title} ${hit.snippet}`}
                        onSelect={() => openSearchHit(hit)}
                        className={COMMAND_ITEM_CLASS}
                      >
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="truncate font-medium">
                            {hit.title}
                          </span>
                          <span className="truncate text-caption text-muted-foreground">
                            {hit.snippet}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-caption text-subtle">
                          {hit.kind === "work"
                            ? t("studio.cmdSearchKindWork")
                            : hit.kind === "workspace"
                              ? t("studio.cmdSearchKindWorkspace")
                              : hit.kind === "message"
                                ? t("studio.cmdSearchKindMessage")
                                : hit.kind}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                  <CommandSeparator className="my-1.5 h-px bg-border/60" />
                </>
              ) : null}

              {projectId !== null && !projectUnavailable ? (
                <CommandGroup
                  heading={t("studio.commandGroupNavigation")}
                  className={COMMAND_GROUP_CLASS}
                >
                  <CommandItem
                    onSelect={() =>
                      runAndClose(() => {
                        if (
                          route?.name === "workbench" &&
                          onSelectStudioMode !== undefined
                        ) {
                          onSelectStudioMode("stream");
                        } else {
                          navigateToStudio(projectId, { mode: "stream" });
                          onSelectStudioMode?.("stream");
                        }
                      })
                    }
                    className={COMMAND_ITEM_CLASS}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon
                        name="conversation"
                        size={14}
                        className="text-subtle"
                      />
                      <span>{t("studio.streamChat")}</span>
                    </span>
                  </CommandItem>

                  <CommandItem
                    onSelect={() =>
                      runAndClose(() => {
                        if (
                          route?.name === "workbench" &&
                          onSelectStudioMode !== undefined
                        ) {
                          onSelectStudioMode("graph");
                        } else {
                          navigateToStudio(projectId, { mode: "graph" });
                          onSelectStudioMode?.("graph");
                        }
                      })
                    }
                    className={COMMAND_ITEM_CLASS}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon name="tree" size={14} className="text-subtle" />
                      <span>{t("studio.cmdSwitchToGraph")}</span>
                    </span>
                  </CommandItem>

                  {mobileViewport ? null : (
                    <CommandItem
                      onSelect={() =>
                        runAndClose(() => {
                          if (
                            route?.name === "workbench" &&
                            onSelectStudioMode !== undefined
                          ) {
                            onSelectStudioMode("split");
                          } else {
                            navigateToStudio(projectId, { mode: "split" });
                            onSelectStudioMode?.("split");
                          }
                        })
                      }
                      className={COMMAND_ITEM_CLASS}
                    >
                      <span className="inline-flex items-center gap-2">
                        <Icon
                          name="workbench"
                          size={14}
                          className="text-subtle"
                        />
                        <span>{t("studio.cmdSwitchToSplit")}</span>
                      </span>
                    </CommandItem>
                  )}

                  <CommandItem
                    onSelect={() =>
                      runAndClose(() => {
                        if (
                          route?.name === "workbench" &&
                          onSelectStudioMode !== undefined
                        ) {
                          onSelectStudioMode("inbox");
                        } else {
                          navigateToStudio(projectId, { mode: "inbox" });
                          onSelectStudioMode?.("inbox");
                        }
                      })
                    }
                    className={COMMAND_ITEM_CLASS}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon name="inbox" size={14} className="text-subtle" />
                      <span>{t("studio.cmdOpenTriageInbox")}</span>
                    </span>
                  </CommandItem>
                </CommandGroup>
              ) : null}

              {projectId !== null &&
              !projectUnavailable &&
              workspaces.length > 0 ? (
                <>
                  <CommandSeparator className="my-1.5 h-px bg-border/60" />
                  <CommandGroup
                    heading={t("studio.commandGroupWorkspaces")}
                    className={COMMAND_GROUP_CLASS}
                  >
                    {workspaces.map((ws) => {
                      const isExecuting = Boolean(
                        ws.isExecuting ||
                          ws.currentWork?.activeExecution != null,
                      );
                      const dot = deriveWorkspaceDotState({
                        status: ws.status,
                        currentWorkStatus: ws.currentWork?.status,
                        activeExecutionPresent: isExecuting,
                        waitingExternal: Boolean(ws.waitingExternal),
                        actionRequired: ws.subtreeAttention.actionRequired,
                        attention: ws.subtreeAttention.attention,
                      });
                      return (
                        <CommandItem
                          key={ws.workspaceId}
                          value={`${ws.name} ${ws.currentWork?.objective ?? ""}`}
                          onSelect={() =>
                            runAndClose(() => {
                              onDismissOverlays?.();
                              if (
                                route?.name === "workbench" &&
                                onDiveWorkspace !== undefined
                              ) {
                                onDiveWorkspace(ws.workspaceId);
                              } else {
                                navigateToStudio(projectId, {
                                  stream: ws.workspaceId,
                                  inspect: ws.workspaceId,
                                  inspector: true,
                                });
                              }
                            })
                          }
                          className={COMMAND_ITEM_CLASS}
                        >
                          <span className="inline-flex min-w-0 items-center gap-2">
                            <StudioStatusDot state={dot} />
                            <span className="truncate">
                              {t("studio.cmdDiveWorkspace", { name: ws.name })}
                            </span>
                          </span>
                          <span className="max-w-44 truncate font-mono text-caption text-subtle">
                            {ws.currentWork?.objective ??
                              (isExecuting
                                ? t("studio.railRunning")
                                : resolveEnumLabel(
                                    WORKSPACE_STATUS_MAP,
                                    ws.status,
                                    t,
                                  ).label)}
                          </span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                </>
              ) : null}

              {projectId !== null && !projectUnavailable ? (
                <CommandSeparator className="my-1.5 h-px bg-border/60" />
              ) : null}
              <CommandGroup
                heading={t("studio.commandGroupSystem")}
                className={COMMAND_GROUP_CLASS}
              >
                <CommandItem
                  onSelect={() => runAndClose(onOpenProjects)}
                  className={COMMAND_ITEM_CLASS}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon
                      name="folder-open"
                      size={14}
                      className="text-subtle"
                    />
                    <span>{t("studio.cmdOpenProjectModal")}</span>
                  </span>
                </CommandItem>

                <CommandItem
                  onSelect={() => runAndClose(onOpenSettingsModal)}
                  className={COMMAND_ITEM_CLASS}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon name="settings" size={14} className="text-subtle" />
                    <span>{t("studio.cmdOpenSettingsModal")}</span>
                  </span>
                </CommandItem>

                <CommandItem
                  onSelect={() =>
                    runAndClose(() =>
                      setPreference(
                        resolvedTheme === "dark" ? "light" : "dark",
                      ),
                    )
                  }
                  className={COMMAND_ITEM_CLASS}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon
                      name={resolvedTheme === "dark" ? "sun" : "moon"}
                      size={14}
                      className="text-subtle"
                    />
                    <span>{t("studio.cmdToggleTheme")}</span>
                  </span>
                </CommandItem>

                <CommandItem
                  onSelect={() =>
                    runAndClose(() =>
                      setLocale(locale === "zh-CN" ? "en" : "zh-CN"),
                    )
                  }
                  className={COMMAND_ITEM_CLASS}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon name="globe" size={14} className="text-subtle" />
                    <span>{t("studio.cmdSwitchLanguage")}</span>
                  </span>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
