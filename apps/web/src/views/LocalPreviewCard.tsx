/**
 * F3.1 — Controlled Sandbox Web Service Local Preview Card (`Q-012` user side).
 *
 * - Displays a prominent owning Workspace Name badge so multiple workspaces
 *   running internal `:5173` / `:3000` are never confused;
 * - Allows one-click enable/disable of isolated `127.0.0.1` preview forwarding
 *   via `/host-preview` and opens in a new tab with `rel="noopener noreferrer"`;
 * - Automatically marks preview closed when `activeExecution` stops;
 * - Zero unsolicited polling on mount (preserves strict `/views/*` page baseline
 *   until ports are projected or the user refreshes/toggles preview).
 */
import { useEffect, useRef, useState } from "react";
import {
  extractProjectedPreviewPorts,
  fetchHostPreviewStatus,
  type SandboxPreviewPortEntry,
  sanitizeLoopbackPreviewUrl,
  toggleHostPreviewPort,
} from "../api/hostDevtools.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { Icon } from "../components/Icon.js";
import { MonoText } from "../components/MonoText.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useSession } from "../session/SessionContext.js";

export interface LocalPreviewCardProps {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly activeExecutionPresent: boolean;
  readonly projectedSource?: unknown;
  readonly initialPorts?: ReadonlyArray<SandboxPreviewPortEntry> | undefined;
  readonly compact?: boolean | undefined;
}

export function LocalPreviewCard({
  projectId,
  workspaceId,
  workspaceName,
  activeExecutionPresent,
  projectedSource,
  initialPorts,
  compact = false,
}: LocalPreviewCardProps) {
  const { t } = useI18n();
  const session = useSession();

  const projectedPorts =
    initialPorts ?? extractProjectedPreviewPorts(projectedSource);

  const [hostPorts, setHostPorts] =
    useState<ReadonlyArray<SandboxPreviewPortEntry> | null>(null);
  const [endpointMounted, setEndpointMounted] = useState<boolean>(true);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [togglingPort, setTogglingPort] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [closedByExecutionStop, setClosedByExecutionStop] =
    useState<boolean>(false);

  const prevWorkspaceRef = useRef<string>(workspaceId);
  const hadActivePreviewRef = useRef<boolean>(false);

  const effectivePorts = hostPorts ?? projectedPorts;

  useEffect(() => {
    if (prevWorkspaceRef.current !== workspaceId) {
      prevWorkspaceRef.current = workspaceId;
      setHostPorts(null);
      setEndpointMounted(true);
      setErrorMessage(null);
      setClosedByExecutionStop(false);
      hadActivePreviewRef.current = false;
    }
  }, [workspaceId]);

  useEffect(() => {
    const anyEnabled = effectivePorts.some((port) => port.enabled);
    if (activeExecutionPresent && anyEnabled) {
      hadActivePreviewRef.current = true;
      setClosedByExecutionStop(false);
      return;
    }
    if (
      !activeExecutionPresent &&
      (hadActivePreviewRef.current ||
        anyEnabled ||
        effectivePorts.some((port) => port.stoppedWithExecution === true))
    ) {
      setClosedByExecutionStop(true);
    }
  }, [activeExecutionPresent, effectivePorts]);

  const syncPreview = async (): Promise<void> => {
    setSyncing(true);
    setErrorMessage(null);
    try {
      const result = await fetchHostPreviewStatus(projectId, workspaceId, {
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      if (!result.ok) {
        setErrorMessage(t("devtoolsOps.preview.toggleError"));
        return;
      }
      setEndpointMounted(result.dto.endpointMounted);
      if (result.dto.endpointMounted) {
        setHostPorts(result.dto.ports);
      }
    } finally {
      setSyncing(false);
    }
  };

  const handleToggle = async (port: SandboxPreviewPortEntry): Promise<void> => {
    setTogglingPort(port.internalPort);
    setErrorMessage(null);
    try {
      const nextEnabled = !(port.enabled && activeExecutionPresent);
      const result = await toggleHostPreviewPort(
        {
          projectId,
          workspaceId,
          internalPort: port.internalPort,
          enabled: nextEnabled,
        },
        {
          token: session.token,
          onUnauthenticated: session.reportUnauthenticated,
        },
      );
      if (!result.ok) {
        setErrorMessage(t("devtoolsOps.preview.toggleError"));
        return;
      }
      setEndpointMounted(result.dto.endpointMounted);
      if (result.dto.endpointMounted) {
        setHostPorts(result.dto.ports);
        if (nextEnabled && activeExecutionPresent) {
          hadActivePreviewRef.current = true;
          setClosedByExecutionStop(false);
        }
      }
    } finally {
      setTogglingPort(null);
    }
  };

  const headerRow = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-caption font-semibold text-muted-foreground">
          <Icon name="globe" size={15} />
          <span>{t("devtoolsOps.preview.workspaceBadgePrefix")}</span>
        </span>
        <Badge tone="leaf">{workspaceName}</Badge>
        {closedByExecutionStop ? (
          <Badge tone="attention">
            {t("devtoolsOps.preview.stoppedWithExecution")}
          </Badge>
        ) : null}
      </div>
      <Button
        variant="quiet"
        disabled={syncing}
        onClick={() => {
          void syncPreview();
        }}
      >
        <Icon name="refresh" size={14} />
        <span>
          {syncing
            ? t("devtoolsOps.preview.syncingButton")
            : t("devtoolsOps.preview.syncButton")}
        </span>
      </Button>
    </div>
  );

  const body = (
    <div className="flex flex-col gap-ui-3">
      {headerRow}
      {closedByExecutionStop ? (
        <p className="m-0 rounded-sm border border-solid border-border bg-surface-subtle px-ui-3 py-ui-2 text-small text-muted-foreground">
          {t("devtoolsOps.preview.stoppedWithExecutionDetail")}
        </p>
      ) : null}
      {!endpointMounted ? (
        <p className="m-0 text-caption text-muted-foreground">
          {t("devtoolsOps.preview.endpointUnavailableNote")}
        </p>
      ) : null}
      {errorMessage === null ? null : (
        <p role="alert" className="m-0 text-small text-destructive">
          {errorMessage}
        </p>
      )}
      {effectivePorts.length === 0 ? (
        <p
          className={
            compact
              ? "m-0 text-caption text-muted-foreground"
              : "m-0 rounded-sm border border-dashed border-border px-ui-3 py-ui-2 text-small text-muted-foreground"
          }
        >
          {t("devtoolsOps.preview.emptyPorts")}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-ui-2 p-0">
          {effectivePorts.map((port) => {
            const liveActive = port.enabled && activeExecutionPresent;
            const safeUrl = liveActive
              ? sanitizeLoopbackPreviewUrl(port.isolatedOriginUrl)
              : null;
            const hasRawUnsafeUrl =
              liveActive && port.isolatedOriginUrl !== null && safeUrl === null;
            const busy = togglingPort === port.internalPort;

            return (
              <li
                key={port.internalPort}
                className="flex flex-col gap-ui-2 rounded-md border border-solid border-border bg-surface-subtle p-ui-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-caption text-muted-foreground">
                      {t("devtoolsOps.preview.internalPortLabel")}
                    </span>
                    <MonoText>{`:${String(port.internalPort)}`}</MonoText>
                    {port.label === undefined ? null : (
                      <span className="text-small font-semibold text-foreground">
                        {port.label}
                      </span>
                    )}
                    <Badge tone={liveActive ? "leaf" : "muted"}>
                      {liveActive
                        ? t("devtoolsOps.preview.statusActive")
                        : t("devtoolsOps.preview.statusInactive")}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant={liveActive ? "quiet" : "primary"}
                      disabled={busy || !activeExecutionPresent}
                      onClick={() => {
                        void handleToggle(port);
                      }}
                    >
                      {busy
                        ? t("devtoolsOps.preview.togglingButton")
                        : liveActive
                          ? t("devtoolsOps.preview.disableButton")
                          : t("devtoolsOps.preview.enableButton")}
                    </Button>
                    {safeUrl === null ? null : (
                      <a
                        href={safeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={cn(
                          "inline-flex min-h-[var(--arbor-row-height)] items-center gap-1.5 rounded-sm border border-solid border-primary bg-accent px-ui-3 py-ui-1 font-sans text-small font-semibold text-primary no-underline transition hover:bg-primary hover:text-primary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                        )}
                      >
                        <Icon name="globe" size={15} />
                        <span>{t("devtoolsOps.preview.openIsolatedLink")}</span>
                      </a>
                    )}
                  </div>
                </div>
                {liveActive ? (
                  <p className="m-0 text-caption text-muted-foreground">
                    {port.hmrSupported !== false
                      ? t("devtoolsOps.preview.hmrSupportedNote")
                      : t("devtoolsOps.preview.loopbackOnlyNote")}
                  </p>
                ) : null}
                {hasRawUnsafeUrl ? (
                  <p role="alert" className="m-0 text-caption text-destructive">
                    {t("devtoolsOps.preview.unsafeOriginBlocked")}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  if (compact) {
    return (
      <section
        aria-label={t("devtoolsOps.preview.cardTitle")}
        className="flex flex-col gap-ui-2 rounded-md border border-solid border-border bg-card p-ui-3"
      >
        <strong className="font-sans text-small font-semibold text-foreground">
          {t("devtoolsOps.preview.cardTitle")}
        </strong>
        {body}
      </section>
    );
  }

  return <Card title={t("devtoolsOps.preview.cardTitle")}>{body}</Card>;
}
