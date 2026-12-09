import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { useViewQuery } from "../api/useViewQuery.js";
import { fetchWorkspacePermissionMode } from "../api/workspacePermissionMode.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { SessionContext } from "../session/SessionContext.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "./ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

export type PermissionMode = "Plan" | "Ask" | "Bypass";

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "Plan",
  "Ask",
  "Bypass",
] as const;

const MODE_RANK: Readonly<Record<PermissionMode, number>> = {
  Plan: 0,
  Ask: 1,
  Bypass: 2,
};

const isPermissionMode = (value: unknown): value is PermissionMode =>
  value === "Plan" || value === "Ask" || value === "Bypass";

export function resolveWorkspacePermissionMode(
  detail?: WorkspaceDetailRes | null,
): PermissionMode {
  if (detail != null && typeof detail === "object") {
    const projected: unknown = Reflect.get(detail, "permissionMode");
    if (isPermissionMode(projected)) {
      return projected;
    }
  }
  const current = detail?.workspaceSandboxAuthorization?.current;
  if (
    current !== null &&
    current !== undefined &&
    typeof current === "object"
  ) {
    const authMode: unknown = Reflect.get(current, "permissionMode");
    if (isPermissionMode(authMode)) {
      return authMode;
    }
    if (current.state === "Revoked") {
      return "Plan";
    }
    if (current.state === "Granted") {
      return current.profile === "ReadOnly" ? "Plan" : "Ask";
    }
  }
  return "Ask";
}

function resolveProjectedCeiling(
  detail?: WorkspaceDetailRes | null,
  explicitCeiling?: PermissionMode,
): PermissionMode | undefined {
  if (explicitCeiling !== undefined) {
    return explicitCeiling;
  }
  if (detail != null && typeof detail === "object") {
    const permissionCeiling: unknown = Reflect.get(detail, "permissionCeiling");
    if (isPermissionMode(permissionCeiling)) {
      return permissionCeiling;
    }
    const ceiling: unknown = Reflect.get(detail, "ceilingMode");
    if (isPermissionMode(ceiling)) {
      return ceiling;
    }
  }
  return undefined;
}

function modeLabel(mode: PermissionMode, t: TranslateFn): string {
  return mode === "Plan"
    ? t("governance.permissionsSelfHeal.permissionMode.planLabel")
    : mode === "Ask"
      ? t("governance.permissionsSelfHeal.permissionMode.askLabel")
      : t("governance.permissionsSelfHeal.permissionMode.bypassLabel");
}

function modeDescription(mode: PermissionMode, t: TranslateFn): string {
  return mode === "Plan"
    ? t("governance.permissionsSelfHeal.permissionMode.planShortDesc")
    : mode === "Ask"
      ? t("governance.permissionsSelfHeal.permissionMode.askShortDesc")
      : t("governance.permissionsSelfHeal.permissionMode.bypassShortDesc");
}

export function PermissionModeSwitch({
  projectId,
  workspaceId,
  detail: providedDetail,
  ceilingMode,
  variant = "segmented",
  onModeCommitted,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly detail?: WorkspaceDetailRes | undefined;
  readonly ceilingMode?: PermissionMode | undefined;
  readonly variant?: "segmented" | "dropdown" | undefined;
  readonly onModeCommitted?: ((mode: PermissionMode) => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const shouldFetchDetail =
    providedDetail === undefined &&
    session !== null &&
    queryClient !== undefined;
  const detailQuery = useViewQuery(
    "workspace-detail",
    shouldFetchDetail ? { workspaceId: workspaceId as never } : null,
  );
  const detail = providedDetail ?? detailQuery.data;
  const modeQuery = useQuery({
    queryKey: ["workspace-permission-mode", workspaceId],
    staleTime: 0,
    enabled:
      session !== null && session.token !== null && queryClient !== undefined,
    queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
      fetchWorkspacePermissionMode(
        workspaceId,
        session?.token ?? null,
        signal,
        session?.reportUnauthenticated,
      ),
  });

  const [bypassDialogOpen, setBypassDialogOpen] = useState(false);
  const [committedOverride, setCommittedOverride] = useState<{
    readonly workspaceId: string;
    readonly mode: PermissionMode;
    readonly baselineServerMode: PermissionMode;
  } | null>(null);
  const pendingTargetRef = useRef<PermissionMode | null>(null);
  const buttonRefs = useRef<Record<PermissionMode, HTMLButtonElement | null>>({
    Plan: null,
    Ask: null,
    Bypass: null,
  });

  const effectiveCeiling = resolveProjectedCeiling(detail, ceilingMode);
  const baseMode =
    modeQuery.data?.effectiveMode ??
    modeQuery.data?.permissionMode ??
    resolveWorkspacePermissionMode(detail);

  const activeMode: PermissionMode = useMemo(() => {
    const useOverride =
      committedOverride !== null &&
      committedOverride.workspaceId === workspaceId &&
      committedOverride.baselineServerMode === baseMode;
    const candidate: PermissionMode = useOverride
      ? committedOverride.mode
      : baseMode;
    if (
      effectiveCeiling !== undefined &&
      MODE_RANK[candidate] > MODE_RANK[effectiveCeiling]
    ) {
      return effectiveCeiling;
    }
    return candidate;
  }, [baseMode, committedOverride, effectiveCeiling, workspaceId]);

  const {
    state,
    isLocked: submissionLocked,
    submit,
    retryPending,
    abandonAndUnlock,
  } = useCommandSubmission({
    actor: session?.actor ?? "user:local",
    token: session?.token ?? undefined,
    onSubmitted: () => {
      const committedTarget = pendingTargetRef.current;
      pendingTargetRef.current = null;
      setBypassDialogOpen(false);
      if (committedTarget !== null) {
        setCommittedOverride({
          workspaceId,
          mode: committedTarget,
          baselineServerMode: baseMode,
        });
        onModeCommitted?.(committedTarget);
      }
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
      void queryClient?.invalidateQueries({
        queryKey: ["workspace-permission-mode"],
      });
    },
    onReleasePending: () => {
      pendingTargetRef.current = null;
    },
  });

  const isLockedByCeiling = (mode: PermissionMode): boolean =>
    effectiveCeiling !== undefined &&
    MODE_RANK[mode] > MODE_RANK[effectiveCeiling];

  const executeModeSubmit = (targetMode: PermissionMode): void => {
    pendingTargetRef.current = targetMode;
    void submit("SetWorkspacePermissionMode", projectId, {
      workspaceId,
      permissionMode: targetMode,
    });
  };

  const requestModeSelect = (targetMode: PermissionMode): void => {
    if (submissionLocked || isLockedByCeiling(targetMode)) {
      return;
    }
    if (targetMode === activeMode) {
      return;
    }
    if (targetMode === "Bypass") {
      setBypassDialogOpen(true);
      return;
    }
    executeModeSubmit(targetMode);
  };

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    current: PermissionMode,
  ): void => {
    const unlocked = PERMISSION_MODES.filter((m) => !isLockedByCeiling(m));
    if (unlocked.length === 0) return;
    const index = unlocked.indexOf(current);
    let nextMode: PermissionMode | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      nextMode = unlocked[(index + 1) % unlocked.length];
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      nextMode = unlocked[(index - 1 + unlocked.length) % unlocked.length];
    } else if (event.key === "Home") {
      event.preventDefault();
      nextMode = unlocked[0];
    } else if (event.key === "End") {
      event.preventDefault();
      nextMode = unlocked[unlocked.length - 1];
    }
    if (nextMode !== undefined) {
      buttonRefs.current[nextMode]?.focus();
      requestModeSelect(nextMode);
    }
  };

  return (
    <div className="flex flex-col items-start gap-1.5">
      {variant === "dropdown" ? (
        <fieldset
          aria-label={t(
            "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
          )}
          className="m-0 border-0 p-0"
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={submissionLocked}
                title={modeDescription(activeMode, t)}
                className={cn(
                  "arbor-ui-ease inline-flex h-[30px] min-h-[30px] cursor-pointer items-center gap-1.5 rounded-lg border-0 px-2.5 py-0 font-sans text-small font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
                  activeMode === "Bypass"
                    ? "bg-[color-mix(in_srgb,var(--arbor-attention)_14%,transparent)] text-attention"
                    : "bg-surface-subtle text-foreground hover:bg-accent",
                )}
              >
                <Icon
                  name="shield"
                  size={13}
                  className={cn(
                    "shrink-0",
                    activeMode === "Bypass"
                      ? "text-attention"
                      : "text-muted-foreground",
                  )}
                />
                <span>{modeLabel(activeMode, t)}</span>
                <Icon
                  name="chevron-down"
                  size={12}
                  className="shrink-0 opacity-70"
                />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="end"
              className="w-60 rounded-lg border-border/75 p-1.5 shadow-float"
            >
              {PERMISSION_MODES.map((mode) => {
                const checked = activeMode === mode;
                const ceilingLocked = isLockedByCeiling(mode);
                return (
                  <DropdownMenuItem
                    key={mode}
                    disabled={submissionLocked || ceilingLocked}
                    onSelect={() => requestModeSelect(mode)}
                    className="flex flex-col items-start gap-0.5 py-2"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="font-sans text-small font-medium text-foreground">
                        {modeLabel(mode, t)}
                      </span>
                      {checked ? (
                        <Icon
                          name="check"
                          size={13}
                          className="shrink-0 text-primary"
                        />
                      ) : null}
                    </div>
                    <span className="font-sans text-caption text-muted-foreground">
                      {ceilingLocked && effectiveCeiling !== undefined
                        ? t(
                            "governance.permissionsSelfHeal.permissionMode.ceilingLockedNote",
                            { ceiling: modeLabel(effectiveCeiling, t) },
                          )
                        : modeDescription(mode, t)}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </fieldset>
      ) : (
        <fieldset
          aria-label={t(
            "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
          )}
          className="arbor-segmented m-0 inline-flex flex-wrap items-center gap-0.5 rounded-md border-0 bg-transparent p-0.5 transition-colors hover:bg-surface-subtle/60"
        >
          {PERMISSION_MODES.map((mode) => {
            const checked = activeMode === mode;
            const ceilingLocked = isLockedByCeiling(mode);
            const disabled = submissionLocked || ceilingLocked;
            return (
              <button
                key={mode}
                ref={(node) => {
                  buttonRefs.current[mode] = node;
                }}
                type="button"
                aria-pressed={checked}
                aria-disabled={disabled || undefined}
                disabled={disabled}
                tabIndex={checked ? 0 : -1}
                title={
                  ceilingLocked && effectiveCeiling !== undefined
                    ? t(
                        "governance.permissionsSelfHeal.permissionMode.ceilingLockedNote",
                        { ceiling: modeLabel(effectiveCeiling, t) },
                      )
                    : modeDescription(mode, t)
                }
                onClick={() => requestModeSelect(mode)}
                onKeyDown={(event) => handleKeyDown(event, mode)}
                className={cn(
                  "arbor-ui-ease inline-flex min-h-6 min-w-11 cursor-pointer items-center justify-center gap-1 rounded-sm border border-solid px-2 py-0.5 font-sans text-caption transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40",
                  checked
                    ? mode === "Bypass"
                      ? "border-attention/25 bg-[color-mix(in_srgb,var(--arbor-attention)_12%,transparent)] font-medium text-attention"
                      : "border-transparent bg-surface-subtle font-medium text-foreground"
                    : "border-transparent bg-transparent font-normal text-subtle hover:bg-surface-subtle/60 hover:text-foreground",
                )}
              >
                <span>{modeLabel(mode, t)}</span>
              </button>
            );
          })}
        </fieldset>
      )}

      {variant !== "dropdown" &&
      effectiveCeiling !== undefined &&
      effectiveCeiling !== "Bypass" ? (
        <p className="m-0 text-caption text-muted-foreground" role="note">
          {t(
            "governance.permissionsSelfHeal.permissionMode.ceilingLockedNote",
            {
              ceiling: modeLabel(effectiveCeiling, t),
            },
          )}
        </p>
      ) : null}

      {state.phase === "retry-locked" ||
      state.phase === "failed-editable" ||
      state.phase === "terminal-rejected" ||
      state.abandonedNotice !== null ? (
        <FormFeedback
          state={state}
          onRetry={() => {
            void retryPending();
          }}
          onAbandon={() => {
            abandonAndUnlock(() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
              void queryClient?.invalidateQueries({
                queryKey: ["workspace-permission-mode"],
              });
            });
          }}
        />
      ) : null}

      <Dialog
        open={bypassDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!submissionLocked) {
            setBypassDialogOpen(nextOpen);
          }
        }}
      >
        <DialogPortal>
          <DialogOverlay className="arbor-scrim fixed inset-0 z-[1000] backdrop-blur-[2px]" />
          <DialogContent
            aria-describedby="arbor-bypass-dialog-desc"
            className="fixed top-1/2 left-1/2 z-[1001] flex w-[min(30rem,calc(100%-2rem))] -translate-1/2 flex-col gap-4 rounded-md border border-solid border-border bg-popover p-4 text-popover-foreground shadow-float"
          >
            <DialogTitle className="m-0 font-sans text-title font-bold text-foreground">
              {t(
                "governance.permissionsSelfHeal.permissionMode.bypassDialogTitle",
              )}
            </DialogTitle>
            <p
              id="arbor-bypass-dialog-desc"
              className="m-0 text-small leading-relaxed text-foreground"
            >
              {t(
                "governance.permissionsSelfHeal.permissionMode.bypassDialogBody",
              )}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <DialogClose asChild>
                <Button
                  type="button"
                  variant="quiet"
                  disabled={submissionLocked}
                >
                  {t(
                    "governance.permissionsSelfHeal.permissionMode.bypassCancelButton",
                  )}
                </Button>
              </DialogClose>
              <Button
                type="button"
                variant="primary"
                disabled={submissionLocked}
                onClick={() => executeModeSubmit("Bypass")}
              >
                {t(
                  "governance.permissionsSelfHeal.permissionMode.bypassConfirmButton",
                )}
              </Button>
            </div>
          </DialogContent>
        </DialogPortal>
      </Dialog>
    </div>
  );
}
