import type { AttentionRow, Problem } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { type ReactNode, useContext, useState } from "react";
import {
  AttentionAcknowledgeButton,
  QuickWorkActionButtons,
} from "../components/AttentionQuickButtons.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { MonoText } from "../components/MonoText.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { SessionContext } from "../session/SessionContext.js";
import type { SelfHealingWorkBinding } from "./selfHealingScenarios.js";

export function SelfHealContainer({
  embedded,
  title,
  actions,
  children,
}: {
  readonly embedded: boolean;
  readonly title: string;
  readonly actions: ReactNode;
  readonly children: ReactNode;
}) {
  if (embedded) {
    return <div className="flex flex-col gap-3">{children}</div>;
  }
  return (
    <Card title={title} actions={actions}>
      {children}
    </Card>
  );
}

export function SandboxMissingBlock({
  embedded,
  projectId,
  workspaceId,
  workBinding,
  executionId,
  attentionRow,
  onResolved,
}: {
  readonly embedded: boolean;
  readonly projectId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly executionId?: string | undefined;
  readonly attentionRow?: AttentionRow | undefined;
  readonly onResolved?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [reprobing, setReprobing] = useState(false);
  const [reprobeResult, setReprobeResult] = useState<
    "available" | "unavailable" | null
  >(null);

  const installCmd = "arbor sandbox setup";
  const copyCommand = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(installCmd);
      setCopiedCmd(true);
    } catch {
      setCopiedCmd(false);
    }
  };

  const triggerReprobe = async (): Promise<void> => {
    if (reprobing) return;
    setReprobing(true);
    setReprobeResult(null);
    let hasQualified = false;
    try {
      const response = await fetch("/api/v1/environment/recheck", {
        method: "POST",
        headers: session?.token
          ? { Authorization: `Bearer ${session.token}` }
          : {},
      });
      let parsed: {
        readonly ok?: boolean;
        readonly problem?: Problem;
        readonly body?: {
          readonly sandboxStatus?: string;
          readonly processExecutionMode?: string;
        };
      } | null = null;
      try {
        parsed = (await response.json()) as {
          readonly ok?: boolean;
          readonly problem?: Problem;
          readonly body?: {
            readonly sandboxStatus?: string;
            readonly processExecutionMode?: string;
          };
        };
      } catch {
        parsed = null;
      }
      if (
        response.status === 401 ||
        parsed?.problem?.category === "unauthenticated"
      ) {
        session?.reportUnauthenticated(
          parsed?.problem &&
            typeof parsed.problem.code === "string" &&
            typeof parsed.problem.message === "string"
            ? parsed.problem
            : {
                code: "auth/unauthenticated",
                category: "unauthenticated",
                retryDisposition: "non-retryable",
                correlationId: "",
                message: "Authentication required",
                safeDetails: {},
              },
        );
        setReprobing(false);
        return;
      }
      if (response.ok && parsed?.ok === true) {
        hasQualified =
          parsed.body?.sandboxStatus === "Available" &&
          parsed.body?.processExecutionMode === "NativeOsSupportedOnly";
      }
    } catch {
      hasQualified = false;
    }
    await queryClient?.invalidateQueries({ queryKey: ["project-resources"] });
    await queryClient?.invalidateQueries({
      queryKey: ["environment-recheck"],
    });
    await queryClient?.invalidateQueries({ queryKey: ["view"] });
    setReprobing(false);
    setReprobeResult(hasQualified ? "available" : "unavailable");
  };

  return (
    <SelfHealContainer
      embedded={embedded}
      title={t("governance.permissionsSelfHeal.selfHeal.sandboxMissing.title")}
      actions={
        <Badge tone="danger">
          {t("governance.permissionsSelfHeal.selfHeal.sandboxMissing.badge")}
        </Badge>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-small leading-relaxed text-muted-foreground">
          {t(
            "governance.permissionsSelfHeal.selfHeal.sandboxMissing.description",
          )}
        </p>
        <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-small text-foreground">
          <li>
            {t(
              "governance.permissionsSelfHeal.selfHeal.sandboxMissing.checkBwrap",
            )}
          </li>
          <li>
            {t(
              "governance.permissionsSelfHeal.selfHeal.sandboxMissing.checkUserns",
            )}
          </li>
          <li>
            {t(
              "governance.permissionsSelfHeal.selfHeal.sandboxMissing.checkContext",
            )}
          </li>
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-surface-subtle/60 px-3 py-2">
          <div className="flex flex-col gap-0.5">
            <span className="text-caption font-semibold text-muted-foreground">
              {t(
                "governance.permissionsSelfHeal.selfHeal.sandboxMissing.commandLabel",
              )}
            </span>
            <MonoText>{installCmd}</MonoText>
          </div>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              void copyCommand();
            }}
          >
            {copiedCmd
              ? t(
                  "governance.permissionsSelfHeal.selfHeal.sandboxMissing.copiedCommand",
                )
              : t(
                  "governance.permissionsSelfHeal.selfHeal.sandboxMissing.copyCommand",
                )}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="primary"
            disabled={reprobing}
            onClick={() => {
              void triggerReprobe();
            }}
          >
            {reprobing
              ? t(
                  "governance.permissionsSelfHeal.selfHeal.sandboxMissing.reprobing",
                )
              : t(
                  "governance.permissionsSelfHeal.selfHeal.sandboxMissing.reprobeButton",
                )}
          </Button>
          {projectId !== undefined && attentionRow !== undefined ? (
            <AttentionAcknowledgeButton
              projectId={projectId}
              row={attentionRow}
              onAcknowledged={onResolved}
            />
          ) : null}
        </div>
        {projectId !== undefined &&
        (workBinding !== undefined || executionId !== undefined) ? (
          <QuickWorkActionButtons
            projectId={projectId}
            workspaceId={workspaceId ?? ""}
            workBinding={workspaceId !== undefined ? workBinding : undefined}
            executionId={executionId}
            showRetry={workspaceId !== undefined && workBinding !== undefined}
            showStop={executionId !== undefined}
            showCancel={workspaceId !== undefined && workBinding !== undefined}
            retryLabel={t(
              "governance.permissionsSelfHeal.selfHeal.sandboxMissing.retryAfterSetupButton",
            )}
            stopLabel={t(
              "governance.permissionsSelfHeal.selfHeal.sandboxMissing.stopExecutionButton",
            )}
            cancelLabel={t(
              "governance.permissionsSelfHeal.selfHeal.providerBlocked.cancelWorkButton",
            )}
            onResolved={onResolved}
          />
        ) : null}
        {reprobeResult === null ? null : (
          <p
            role="status"
            className={cn(
              "m-0 text-small",
              reprobeResult === "available" ? "text-primary" : "text-attention",
            )}
          >
            {reprobeResult === "available"
              ? t(
                  "governance.permissionsSelfHeal.selfHeal.sandboxMissing.reprobeAvailable",
                )
              : t(
                  "governance.permissionsSelfHeal.selfHeal.sandboxMissing.reprobeStillUnavailable",
                )}
          </p>
        )}
      </div>
    </SelfHealContainer>
  );
}
