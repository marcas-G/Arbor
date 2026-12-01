import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { useViewQuery } from "../api/useViewQuery.js";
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
  compact = false,
  onModeCommitted,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly detail?: WorkspaceDetailRes | undefined;
  readonly ceilingMode?: PermissionMode | undefined;
  readonly compact?: boolean | undefined;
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

  const [bypassDialogOpen, setBypassDialogOpen] = useState(false);
  const [uninitializedWarning, setUninitializedWarning] = useState(false);
  const [confirmedBypassKey, setConfirmedBypassKey] = useState<string | null>(
    null,
  );
  const pendingTargetRef = useRef<PermissionMode | null>(null);
  const buttonRefs = useRef<Record<PermissionMode, HTMLButtonElement | null>>({
    Plan: null,
    Ask: null,
    Bypass: null,
  });

  const effectiveCeiling = resolveProjectedCeiling(detail, ceilingMode);
  const baseMode = resolveWorkspacePermissionMode(detail);
  const authRev =
    detail?.workspaceSandboxAuthorization?.expectedAuthorizationRevision;
  const hasExplicitServerMode =
    detail != null &&
    typeof detail === "object" &&
    isPermissionMode(Reflect.get(detail, "permissionMode"));
  const bypassBindingKey = `${workspaceId}:${String(authRev ?? "none")}`;

  const activeMode: PermissionMode = useMemo(() => {
    const candidate: PermissionMode =
      !hasExplicitServerMode &&
      baseMode === "Ask" &&
      confirmedBypassKey === bypassBindingKey &&
      detail?.workspaceSandboxAuthorization?.current?.state === "Granted" &&
      detail.workspaceSandboxAuthorization.current.profile === "WorkspaceWrite"
        ? "Bypass"
        : baseMode;
    if (
      effectiveCeiling !== undefined &&
      MODE_RANK[candidate] > MODE_RANK[effectiveCeiling]
    ) {
      return effectiveCeiling;
    }
    return candidate;
  }, [
    baseMode,
    bypassBindingKey,
    confirmedBypassKey,
    detail,
    effectiveCeiling,
    hasExplicitServerMode,
  ]);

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
      if (committedTarget === "Bypass") {
        setConfirmedBypassKey(bypassBindingKey);
      } else {
        setConfirmedBypassKey(null);
      }
      if (committedTarget !== null) {
        onModeCommitted?.(committedTarget);
      }
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
    },
    onReleasePending: () => {
      pendingTargetRef.current = null;
    },
  });

  const isLockedByCeiling = (mode: PermissionMode): boolean =>
    effectiveCeiling !== undefined &&
    MODE_RANK[mode] > MODE_RANK[effectiveCeiling];

  const buildAuthorizationPayload = (
    targetMode: PermissionMode,
  ): Record<string, unknown> | null => {
    const auth = detail?.workspaceSandboxAuthorization;
    if (auth === undefined || auth.current === null) {
      return null;
    }
    const targetProfile: "ReadOnly" | "WorkspaceWrite" =
      targetMode === "Plan" ? "ReadOnly" : "WorkspaceWrite";

    if (auth.current.state === "Granted") {
      return {
        workspaceId,
        expectedAuthorizationRevision: auth.expectedAuthorizationRevision,
        expectedResourceBoundaryRevision: auth.resourceBoundaryRevision,
        expectedWorkspacePolicyRevision: auth.workspacePolicyRevision,
        profile: targetProfile,
        providerId: auth.current.providerId,
        networkPolicy: auth.current.networkPolicy,
        expiresAt: auth.current.expiresAt,
        source: { kind: "Human" },
      };
    }

    const candidates = detail?.sandboxPolicyCandidateRead?.candidates ?? [];
    const osCandidate =
      candidates.find(
        (c) => c.kind === "OsEnforced" && c.profile === targetProfile,
      ) ?? candidates.find((c) => c.kind === "OsEnforced");
    if (osCandidate === undefined || osCandidate.kind !== "OsEnforced") {
      return null;
    }
    return {
      workspaceId,
      expectedAuthorizationRevision: auth.expectedAuthorizationRevision,
      expectedResourceBoundaryRevision: auth.resourceBoundaryRevision,
      expectedWorkspacePolicyRevision: auth.workspacePolicyRevision,
      profile: targetProfile,
      providerId: osCandidate.providerId,
      networkPolicy: {
        version: 1,
        mode:
          osCandidate.networkMode === "Restricted"
            ? "Disabled"
            : osCandidate.networkMode,
        destinations: [],
      },
      expiresAt: null,
      source: { kind: "Human" },
    };
  };

  const executeModeSubmit = (targetMode: PermissionMode): void => {
    const payload = buildAuthorizationPayload(targetMode);
    if (payload === null) {
      setUninitializedWarning(true);
      setBypassDialogOpen(false);
      return;
    }
    setUninitializedWarning(false);
    pendingTargetRef.current = targetMode;
    void submit("AuthorizeWorkspaceSandbox", projectId, payload);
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

  const compactControl = compact ? (
    <fieldset
      aria-label={t(
        "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
      )}
      className="m-0 inline-flex border-0 p-0"
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="inline-flex min-h-7 min-w-0 items-center gap-1.5 rounded-sm border border-transparent bg-surface-subtle px-2 py-1 font-sans text-caption font-semibold text-foreground transition-colors hover:border-border hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-wait disabled:opacity-60"
            aria-label={t(
              "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
            )}
            title={modeDescription(activeMode, t)}
            disabled={submissionLocked}
          >
            <Icon name="settings" size={13} className="shrink-0 text-branch" />
            <span className="truncate">{modeLabel(activeMode, t)}</span>
            <Icon name="chevron" size={12} className="shrink-0 text-subtle" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          aria-label={t(
            "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
          )}
          className="w-[min(18rem,calc(100vw-1.5rem))]"
        >
          <div className="px-3 py-2">
            <p className="m-0 text-small font-semibold text-foreground">
              {t(
                "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
              )}
            </p>
            <p className="m-0 mt-0.5 text-caption text-muted-foreground">
              {modeDescription(activeMode, t)}
            </p>
          </div>
          {PERMISSION_MODES.map((mode) => {
            const checked = activeMode === mode;
            const ceilingLocked = isLockedByCeiling(mode);
            return (
              <DropdownMenuItem
                key={mode}
                disabled={submissionLocked || ceilingLocked || checked}
                onSelect={() => requestModeSelect(mode)}
                className="items-start gap-2 px-3 py-2"
                title={
                  ceilingLocked && effectiveCeiling !== undefined
                    ? t(
                        "governance.permissionsSelfHeal.permissionMode.ceilingLockedNote",
                        { ceiling: modeLabel(effectiveCeiling, t) },
                      )
                    : modeDescription(mode, t)
                }
              >
                <span className="mt-0.5 grid size-4 shrink-0 place-items-center">
                  {checked ? <Icon name="check" size={14} /> : null}
                </span>
                <span className="grid min-w-0 gap-0.5">
                  <span className="font-medium">{modeLabel(mode, t)}</span>
                  <span className="text-caption text-muted-foreground">
                    {modeDescription(mode, t)}
                  </span>
                </span>
              </DropdownMenuItem>
            );
          })}
          {effectiveCeiling !== undefined && effectiveCeiling !== "Bypass" ? (
            <p className="m-0 border-t border-solid border-border px-3 py-2 text-caption text-muted-foreground">
              {t(
                "governance.permissionsSelfHeal.permissionMode.ceilingLockedNote",
                {
                  ceiling: modeLabel(effectiveCeiling, t),
                },
              )}
            </p>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </fieldset>
  ) : null;

  return (
    <div className="flex flex-col items-start gap-1.5">
      {compactControl ?? (
        <fieldset
          aria-label={t(
            "governance.permissionsSelfHeal.permissionMode.groupAriaLabel",
          )}
          className="arbor-segmented m-0 inline-flex flex-wrap items-center gap-0.5 rounded-sm border border-solid border-border bg-surface-subtle p-0.5"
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
                  "inline-flex min-h-6 min-w-11 cursor-pointer items-center justify-center gap-1 rounded-sm border border-solid px-2.5 py-0.5 font-sans text-caption font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
                  checked
                    ? mode === "Bypass"
                      ? "border-attention bg-[color-mix(in_srgb,var(--arbor-attention)_16%,var(--arbor-surface))] text-attention"
                      : "border-primary bg-primary text-primary-foreground"
                    : "border-transparent bg-transparent text-muted-foreground hover:bg-card hover:text-foreground",
                )}
              >
                <span>{modeLabel(mode, t)}</span>
              </button>
            );
          })}
        </fieldset>
      )}

      {effectiveCeiling !== undefined && effectiveCeiling !== "Bypass" ? (
        <p className="m-0 text-caption text-muted-foreground" role="note">
          {t(
            "governance.permissionsSelfHeal.permissionMode.ceilingLockedNote",
            {
              ceiling: modeLabel(effectiveCeiling, t),
            },
          )}
        </p>
      ) : null}

      {uninitializedWarning ? (
        <p className="m-0 text-caption text-attention" role="status">
          {t("governance.permissionsSelfHeal.permissionMode.uninitializedNote")}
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
          <DialogOverlay className="fixed inset-0 z-[1000] bg-foreground/30" />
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
