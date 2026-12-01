import type { ViewRequestMap } from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { Virtuoso } from "react-virtuoso";
import {
  fetchHostModelsConfig,
  type HostModelsSnapshot,
  mutateHostModelsConfig,
} from "../../api/hostConfig.js";
import { navigate } from "../../api/router.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { StopExecutionForm } from "../../commands/forms/StopExecutionForm.js";
import { SubmitHumanMessageForm } from "../../commands/forms/SubmitHumanMessageForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { ArborMark } from "../../components/ArborMark.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { PermissionModeSwitch } from "../../components/PermissionModeSwitch.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu.js";
import { InlineApprovalCard } from "../../conversation/InlineApprovalCard.js";
import {
  type ConversationMessage,
  useConversation,
} from "../../conversation/useConversation.js";
import { useConversationProgress } from "../../conversation/useConversationProgress.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import { TimeText } from "../../views/shared.js";
import { presentResponsibilityTree } from "../tree/treePresentation.js";

interface ConversationVirtuosoContext {
  readonly olderFetching: boolean;
  readonly loadingOlderLabel: string;
}

function ConversationListHeader({
  context,
}: {
  readonly context?: ConversationVirtuosoContext | undefined;
}) {
  return (
    <div className="pt-1">
      {context?.olderFetching ? (
        <p className="m-0 py-1.5 text-center font-mono text-caption text-muted-foreground">
          {context.loadingOlderLabel}
        </p>
      ) : null}
    </div>
  );
}

function ConversationListFooter() {
  return <div className="pb-1" aria-hidden="true" />;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(media.matches);
    const onChange = (event: MediaQueryListEvent): void => {
      setReduced(event.matches);
    };
    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
    };
  }, []);

  return reduced;
}

/** The browser displays one server-authoritative longitudinal engineering timeline. */
function MessageRow({ message }: { readonly message: ConversationMessage }) {
  const { t } = useI18n();
  const isHuman = message.role === "human";
  return (
    <article
      className={cn(
        "group flex w-full min-w-0 flex-col gap-1.5 py-ui-2.5 text-foreground outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring",
        isHuman
          ? "ml-auto max-w-[min(90%,48rem)] rounded-2xl rounded-br-md bg-accent px-4 py-3"
          : "max-w-[72ch] px-1",
      )}
      data-phase="authoritative"
      data-role={message.role}
    >
      <header
        className={cn(
          "flex flex-wrap items-center gap-2 font-mono text-caption",
          isHuman
            ? "opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 group-focus-within:opacity-100"
            : "text-muted-foreground",
        )}
      >
        {isHuman ? (
          <span className="font-semibold text-foreground">
            {t("views.transcript.you")}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-semibold text-primary">
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent-foreground"
              aria-hidden="true"
            />
            {t("views.transcript.arbor")}
          </span>
        )}
        <span className="opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 group-focus-within:opacity-100">
          <span className="mr-2 text-border-strong" aria-hidden="true">
            ·
          </span>
          <TimeText
            at={message.occurredAt}
            className="font-mono text-caption text-subtle tabular-nums"
          />
        </span>
      </header>
      <div className="min-w-0 text-body leading-[1.6] wrap-anywhere">
        {message.role === "assistant" ? (
          <MarkdownContent content={message.body} />
        ) : (
          <span className="whitespace-pre-wrap">{message.body}</span>
        )}
      </div>
    </article>
  );
}

function defaultModelLabel(
  snapshot: HostModelsSnapshot | undefined,
  modelQueryFailed: boolean,
  t: TranslateFn,
): string {
  if (snapshot === undefined) {
    return modelQueryFailed
      ? t("views.conversationTab.modelUnavailable")
      : t("views.conversationTab.modelLoading");
  }
  if (!snapshot.ok) {
    return t("views.conversationTab.modelUnavailable");
  }
  if (snapshot.mode === "legacy-single-model") {
    return snapshot.configured && snapshot.activeModel !== null
      ? snapshot.activeModel
      : t("views.conversationTab.modelNotConfigured");
  }
  const deployment =
    snapshot.deployments.find((item) => item.isDefault) ??
    snapshot.deployments.find(
      (item) => item.deploymentId === snapshot.activeDeploymentId,
    ) ??
    snapshot.deployments[0];
  if (deployment === undefined) {
    return t("views.conversationTab.modelNotConfigured");
  }
  return deployment.label === null || deployment.label === deployment.model
    ? deployment.model
    : `${deployment.label} · ${deployment.model}`;
}

function defaultDeployment(snapshot: HostModelsSnapshot | undefined) {
  if (snapshot?.ok !== true || snapshot.mode !== "multi-model") {
    return undefined;
  }
  return (
    snapshot.deployments.find((item) => item.isDefault) ??
    snapshot.deployments.find(
      (item) => item.deploymentId === snapshot.activeDeploymentId,
    ) ??
    snapshot.deployments[0]
  );
}

function capabilitySummary(
  detail: ReturnType<typeof useViewQuery<"workspace-detail">>,
  t: TranslateFn,
): { readonly label: string; readonly tone: "muted" | "leaf" | "attention" } {
  const current = detail.data?.workspaceSandboxAuthorization?.current;
  if (detail.isPending) {
    return {
      label: t("views.conversationTab.capabilityLoading"),
      tone: "muted",
    };
  }
  if (current === undefined || current === null) {
    return {
      label: t("views.conversationTab.capabilityUnavailable"),
      tone: "muted",
    };
  }
  if (current.state === "Revoked") {
    return {
      label: t("views.conversationTab.capabilityRevoked"),
      tone: "attention",
    };
  }
  const profile =
    current.profile === "ReadOnly"
      ? t("views.sandboxPolicy.profile.ReadOnly")
      : t("views.sandboxPolicy.profile.WorkspaceWrite");
  const network =
    current.networkPolicy.mode === "Disabled"
      ? t("views.sandboxPolicy.networkMode.Disabled")
      : current.networkPolicy.mode === "Restricted"
        ? t("views.sandboxPolicy.networkMode.Restricted")
        : t("views.sandboxPolicy.networkMode.Enabled");
  return {
    label: `${profile} · ${network}`,
    tone: "leaf",
  };
}

function ComposerContextBar({
  projectId,
  workspaceId,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const detail = useViewQuery("workspace-detail", {
    workspaceId:
      workspaceId as ViewRequestMap["workspace-detail"]["workspaceId"],
  });
  const models = useQuery({
    queryKey: ["host-config", "models", session.token],
    queryFn: ({ signal }) =>
      fetchHostModelsConfig({
        token: session.token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.token !== null,
    retry: false,
  });
  const capability = capabilitySummary(detail, t);
  const model = defaultModelLabel(models.data, models.isError, t);
  const selectedDeployment = defaultDeployment(models.data);
  const [switchingModel, setSwitchingModel] = useState<string | null>(null);
  const [modelActionMessage, setModelActionMessage] = useState<string | null>(
    null,
  );
  const chooseModel = async (deploymentId: string): Promise<void> => {
    if (
      switchingModel !== null ||
      selectedDeployment?.deploymentId === deploymentId
    ) {
      return;
    }
    setSwitchingModel(deploymentId);
    setModelActionMessage(null);
    const outcome = await mutateHostModelsConfig(
      { action: "set-default", deploymentId },
      {
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      },
    );
    if (outcome.ok) {
      setModelActionMessage(t("views.conversationTab.modelSwitchSucceeded"));
      await queryClient.invalidateQueries({
        queryKey: ["host-config", "models", session.token],
      });
    } else {
      setModelActionMessage(t("views.conversationTab.modelSwitchFailed"));
    }
    setSwitchingModel(null);
  };
  const modelControl =
    models.data?.ok === true &&
    models.data.mode === "multi-model" &&
    models.data.deployments.length > 0 ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-sm border border-transparent bg-surface-subtle px-2 py-1 text-left font-medium text-foreground transition-colors hover:border-border hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-wait disabled:opacity-60"
            aria-label={t("views.conversationTab.chooseModel")}
            title={t("views.conversationTab.chooseModel")}
            disabled={switchingModel !== null}
          >
            <Icon name="spark" size={14} className="shrink-0 text-branch" />
            <span className="shrink-0 text-muted-foreground">
              {t("views.conversationTab.modelLabel")}
            </span>
            <span className="truncate">{model}</span>
            <Icon name="chevron" size={13} className="shrink-0 text-subtle" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          aria-label={t("views.conversationTab.chooseModel")}
          className="w-[min(25rem,calc(100vw-1.5rem))]"
        >
          <div className="px-3 py-2">
            <p className="m-0 text-small font-semibold text-foreground">
              {t("views.conversationTab.chooseModel")}
            </p>
            <p className="m-0 mt-0.5 text-caption text-muted-foreground">
              {t("views.conversationTab.modelMenuHint")}
            </p>
          </div>
          {models.data.deployments.map((deployment) => {
            const active =
              deployment.deploymentId === selectedDeployment?.deploymentId;
            const label =
              deployment.label === null || deployment.label === deployment.model
                ? deployment.model
                : deployment.label;
            return (
              <DropdownMenuItem
                key={deployment.deploymentId}
                disabled={switchingModel !== null || active}
                onSelect={() => {
                  void chooseModel(deployment.deploymentId);
                }}
                className="items-start gap-2 px-3 py-2"
              >
                <span className="mt-0.5 grid size-4 shrink-0 place-items-center">
                  {active ? <Icon name="check" size={14} /> : null}
                </span>
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="truncate font-medium">{label}</span>
                  {label === deployment.model ? null : (
                    <span className="truncate font-mono text-caption text-muted-foreground">
                      {deployment.model}
                    </span>
                  )}
                </span>
                <Badge
                  tone={
                    deployment.qualification === "Verified"
                      ? "leaf"
                      : "attention"
                  }
                >
                  {deployment.qualification === "Verified"
                    ? t("settings.modelServices.qualification.verifiedBadge")
                    : t(
                        "settings.modelServices.qualification.experimentalBadge",
                      )}
                </Badge>
              </DropdownMenuItem>
            );
          })}
          <div className="mt-1 border-t border-solid border-border px-3 py-2">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 border-0 bg-transparent p-0 text-caption text-accent-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={() => {
                navigate({ name: "settings", projectId });
              }}
            >
              <Icon name="settings" size={13} />
              {t("views.conversationTab.manageModel")}
            </button>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : (
      <button
        type="button"
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-sm border border-transparent bg-surface-subtle px-2 py-1 text-left font-medium text-foreground transition-colors hover:border-border hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        title={t("views.conversationTab.manageModel")}
        onClick={() => {
          navigate({ name: "settings", projectId });
        }}
      >
        <Icon name="spark" size={14} className="shrink-0 text-branch" />
        <span className="shrink-0 text-muted-foreground">
          {t("views.conversationTab.modelLabel")}
        </span>
        <span className="truncate">{model}</span>
        <Icon name="settings" size={13} className="shrink-0 text-subtle" />
      </button>
    );
  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1 text-caption text-muted-foreground">
      <span className="sr-only">{t("views.conversationTab.contextLabel")}</span>
      {modelControl}
      <span className="sr-only" role="status" aria-live="polite">
        {modelActionMessage}
      </span>
      <span
        className="h-4 w-px bg-border max-[48rem]:hidden"
        aria-hidden="true"
      />
      <button
        type="button"
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-sm border border-transparent bg-transparent px-1.5 py-1 text-left text-muted-foreground transition-colors hover:border-border hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        title={t("views.conversationTab.manageCapability")}
        aria-label={t("views.conversationTab.manageCapability")}
        onClick={() => {
          navigate({
            name: "workspace",
            projectId,
            workspaceId,
            tab: "overview",
          });
        }}
      >
        <Icon name="shield-check" size={14} className="shrink-0 text-branch" />
        <span>{t("views.conversationTab.capabilityLabel")}</span>
        <Badge tone={capability.tone}>{capability.label}</Badge>
      </button>
      <span
        className="h-4 w-px bg-border max-[48rem]:hidden"
        aria-hidden="true"
      />
      <div className="inline-flex min-w-0 items-center gap-1.5 max-[48rem]:basis-full">
        <span className="inline-flex shrink-0 items-center gap-1.5 px-1.5 text-muted-foreground">
          <Icon name="settings" size={14} className="shrink-0 text-branch" />
          <span>{t("views.conversationTab.permissionModeLabel")}</span>
        </span>
        <PermissionModeSwitch
          projectId={projectId}
          workspaceId={workspaceId}
          detail={detail.data}
        />
      </div>
    </div>
  );
}

function ResponseStatusPanel({
  message,
  projectId,
  actor,
  token,
  onChanged,
}: {
  readonly message: ConversationMessage;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onChanged: () => void;
}) {
  const { t } = useI18n();
  const { state, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: onChanged,
    });
  const status = message.responseStatus;
  const progress = useConversationProgress(
    message.messageId,
    status?.state === "Running",
  );
  if (message.messageId === undefined || status === undefined) return null;
  if (status.state === "Answered") return null;
  if (status.state === "Running") {
    const stageLabel =
      progress === null
        ? t("views.conversationTab.stageConnecting")
        : progress.stage === "connecting"
          ? t("views.conversationTab.stageConnectingLive")
          : progress.stage === "tool"
            ? t("views.conversationTab.stageTool")
            : progress.stage === "retrying"
              ? t("views.conversationTab.stageRetrying")
              : progress.stage === "answering"
                ? t("views.conversationTab.stageAnswering")
                : progress.stage === "done"
                  ? t("views.conversationTab.stageDone")
                  : progress.stage === "error"
                    ? t("views.conversationTab.stageError")
                    : t("views.conversationTab.stageAnalyzing");
    const toolNames = progress?.toolNames ?? [];
    const hasProcessDetails = toolNames.length > 0 || progress?.text;
    const processLabel =
      toolNames.length > 0
        ? t("views.conversationTab.viewProcess", {
            count: toolNames.length,
          })
        : t("views.conversationTab.viewProgress");
    return (
      <div
        className="mb-2 grid gap-1.5 border-0 border-l-2 border-solid border-l-attention px-ui-3 py-ui-1.5 text-caption text-muted-foreground [&_strong]:text-foreground"
        role="status"
      >
        <div className="flex flex-wrap items-center gap-2 font-mono">
          <span
            className="size-1.5 rounded-full bg-attention motion-safe:animate-pulse"
            aria-hidden="true"
          />
          <strong>
            {t("views.conversationTab.attemptStatus", {
              attempt: status.attemptNo + 1,
            })}
          </strong>
          <span aria-hidden="true">·</span>
          <span
            className={
              progress?.stage === "error"
                ? "text-destructive"
                : "text-muted-foreground"
            }
          >
            {stageLabel}
          </span>
        </div>
        {hasProcessDetails ? (
          <details className="text-muted-foreground [&_summary]:cursor-pointer [&_summary]:select-none [&_summary]:text-accent-foreground [&_summary]:underline-offset-2 [&_summary:hover]:underline">
            <summary>{processLabel}</summary>
            <div className="mt-1.5 grid gap-1.5">
              {toolNames.map((toolName) => (
                <span
                  className="inline-flex items-center gap-1.5 font-mono"
                  key={toolName}
                >
                  <Icon name="spark" size={12} className="text-branch" />
                  {t("views.conversationTab.toolCallPrefix", { toolName })}
                </span>
              ))}
              {progress?.text ? (
                <span
                  className="max-h-40 overflow-auto whitespace-pre-wrap border-0 border-l-2 border-solid border-accent-foreground bg-background px-2.5 py-1.5 font-mono text-caption text-foreground"
                  aria-live="polite"
                >
                  {progress.text}
                </span>
              ) : null}
            </div>
          </details>
        ) : null}
        <div className="flex items-center">
          <StopExecutionForm
            triggerVariant="quiet"
            actor={actor}
            token={token}
            projectId={projectId}
            executionId={status.executionId}
            onSubmitted={onChanged}
          />
        </div>
      </div>
    );
  }
  const locked = state.phase === "submitting" || state.phase === "retry-locked";
  const chooseAction = (
    commandType: "CancelConversationResponse" | "ResumeConversationResponse",
  ) => {
    if (locked) return;
    void submit(commandType, projectId, {
      messageId: message.messageId as string,
      expectedJobRevision: status.revision,
    });
  };
  const attentionReason =
    status.state === "NeedsAttention" ? status.reason : undefined;
  const attentionCopy =
    attentionReason === undefined
      ? undefined
      : presentAttentionReason(attentionReason, t);
  const cancelledCopy =
    status.state === "Cancelled"
      ? presentCancelledReason(status.reason, t)
      : null;
  return (
    <div
      className="mb-2 grid gap-1.5 border-0 border-l-2 border-solid border-l-attention px-ui-3 py-ui-1.5 text-caption text-muted-foreground [&_strong]:text-foreground"
      role="status"
    >
      <strong>
        {status.state === "Queued"
          ? t("views.conversationTab.queued")
          : status.state === "RetryScheduled"
            ? t("views.conversationTab.retryScheduled")
            : status.state === "NeedsAttention"
              ? attentionCopy?.title
              : cancelledCopy?.title}
      </strong>
      {status.state === "RetryScheduled" ? (
        <span>
          {t("views.conversationTab.retryAtPrefix")}{" "}
          <TimeText at={status.nextEligibleAt} />
        </span>
      ) : null}
      {attentionCopy === undefined ? null : (
        <>
          <span>{attentionCopy.description}</span>
          <details className="text-muted-foreground [&_summary]:cursor-pointer [&_code]:mt-1 [&_code]:block [&_code]:font-mono">
            <summary>{t("views.technicalDetails")}</summary>
            <code>{attentionReason}</code>
          </details>
        </>
      )}
      {status.state === "RetryScheduled" ? (
        <span>{status.safeReason}</span>
      ) : null}
      {cancelledCopy === null ? null : (
        <>
          <span>{cancelledCopy.description}</span>
          {cancelledCopy.known ? null : (
            <details className="text-muted-foreground [&_summary]:cursor-pointer [&_code]:mt-1 [&_code]:block [&_code]:font-mono">
              <summary>{t("views.technicalDetails")}</summary>
              <code>{status.state === "Cancelled" ? status.reason : ""}</code>
            </details>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {status.state === "NeedsAttention" ? (
          <Button
            disabled={locked}
            onClick={() => chooseAction("ResumeConversationResponse")}
          >
            <Icon name="refresh" size={15} />
            {t("views.conversationTab.resume")}
          </Button>
        ) : null}
        {status.state === "Queued" ||
        status.state === "RetryScheduled" ||
        status.state === "NeedsAttention" ? (
          <Button
            variant="quiet"
            disabled={locked}
            onClick={() => chooseAction("CancelConversationResponse")}
          >
            <Icon name="close" size={15} />
            {t("views.conversationTab.cancel")}
          </Button>
        ) : null}
      </div>
      <FormFeedback
        state={state}
        onRetry={() => {
          void retryPending();
        }}
        onAbandon={() => {
          abandonAndUnlock(onChanged);
        }}
      />
    </div>
  );
}

const presentAttentionReason = (
  reason: string,
  t: TranslateFn,
): { readonly title: string; readonly description: string } => {
  switch (reason) {
    case "DeterministicModelFailure":
      return {
        title: t("views.conversationTab.reasons.deterministicFailure"),
        description: t(
          "views.conversationTab.reasons.deterministicFailureDesc",
        ),
      };
    case "AuthenticationFailed":
      return {
        title: t("views.conversationTab.reasons.authFailed"),
        description: t("views.conversationTab.reasons.authFailedDesc"),
      };
    case "RequestRejected":
      return {
        title: t("views.conversationTab.reasons.requestRejected"),
        description: t("views.conversationTab.reasons.requestRejectedDesc"),
      };
    case "ContextBlocked":
      return {
        title: t("views.conversationTab.reasons.contextBlocked"),
        description: t("views.conversationTab.reasons.contextBlockedDesc"),
      };
    case "ReconciliationRequired":
      return {
        title: t("views.conversationTab.reasons.reconciliationRequired"),
        description: t(
          "views.conversationTab.reasons.reconciliationRequiredDesc",
        ),
      };
    case "RetryBudgetExhausted":
      return {
        title: t("views.conversationTab.reasons.retryBudgetExhausted"),
        description: t(
          "views.conversationTab.reasons.retryBudgetExhaustedDesc",
        ),
      };
    default:
      return {
        title: t("views.conversationTab.reasons.defaultTitle"),
        description: t("views.conversationTab.reasons.defaultDesc"),
      };
  }
};

const presentCancelledReason = (
  reason: string,
  t: TranslateFn,
): {
  readonly title: string;
  readonly description: string;
  readonly known: boolean;
} => {
  switch (reason) {
    case "HumanCancelled":
      return {
        title: t("views.conversationTab.cancelled.humanCancelledTitle"),
        description: t("views.conversationTab.cancelled.humanCancelledDesc"),
        known: true,
      };
    case "ProjectClosed":
      return {
        title: t("views.conversationTab.cancelled.projectClosedTitle"),
        description: t("views.conversationTab.cancelled.projectClosedDesc"),
        known: true,
      };
    case "ControlledStop":
      return {
        title: t("views.conversationTab.cancelled.controlledStopTitle"),
        description: t("views.conversationTab.cancelled.controlledStopDesc"),
        known: true,
      };
    default:
      return {
        title: t("views.conversationTab.cancelled.defaultTitle"),
        description: t("views.conversationTab.cancelled.defaultDesc"),
        known: false,
      };
  }
};

export function ConversationTab({
  projectId,
  workspaceId,
  onOpenSteer,
  flush = false,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly onOpenSteer?: (() => void) | undefined;
  readonly flush?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { actor, token } = useSession();
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as never,
  });
  const presented =
    tree.data === undefined
      ? undefined
      : presentResponsibilityTree(tree.data.nodes);
  const isRoot = presented?.root.workspaceId === workspaceId;
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const pinnedWorkspaceRef = useRef<string | null>(null);
  const [atBottomByWorkspace, setAtBottomByWorkspace] = useState<{
    readonly workspaceId: string;
    readonly atBottom: boolean;
  }>({ workspaceId, atBottom: true });
  const atBottom =
    atBottomByWorkspace.workspaceId === workspaceId
      ? atBottomByWorkspace.atBottom
      : true;
  const prefersReducedMotion = usePrefersReducedMotion();
  const conversation = useConversation(workspaceId);

  useEffect(() => {
    if (
      conversation.messages.length === 0 ||
      pinnedWorkspaceRef.current === workspaceId
    ) {
      return;
    }
    pinnedWorkspaceRef.current = workspaceId;
    queueMicrotask(() => {
      virtuosoRef.current?.scrollToIndex({
        index: conversation.messages.length - 1,
        align: "end",
        behavior: "auto",
      });
    });
  }, [conversation.messages.length, workspaceId]);

  const virtuosoComponents = useMemo(
    () => ({
      Header: ConversationListHeader,
      Footer: ConversationListFooter,
    }),
    [],
  );

  const virtuosoContext = useMemo<ConversationVirtuosoContext>(
    () => ({
      olderFetching: conversation.olderFetching,
      loadingOlderLabel: t("views.conversationTab.loadingOlder"),
    }),
    [conversation.olderFetching, t],
  );

  const answeredMessageIds = new Set(
    conversation.messages.flatMap((message) =>
      message.role === "assistant" && message.messageId !== undefined
        ? [message.messageId]
        : [],
    ),
  );

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col",
        flush
          ? ""
          : "rounded-md border border-solid border-border bg-card overflow-hidden",
      )}
    >
      {isRoot ? (
        <p className="sr-only">{t("views.conversationTab.mainLabel")}</p>
      ) : null}
      {conversation.loadingHistory && conversation.messages.length === 0 ? (
        <div className="flex-1 p-ui-4">
          <Empty>{t("views.loading")}</Empty>
        </div>
      ) : conversation.historyError !== null &&
        conversation.messages.length === 0 ? (
        <div className="flex-1 p-ui-4">
          <ProblemCard
            problem={conversation.historyError as never}
            onRetry={conversation.retryHistory}
          />
        </div>
      ) : conversation.messages.length === 0 ? (
        <div
          role="status"
          className="flex min-h-48 flex-1 flex-col items-center justify-center gap-ui-3 px-ui-5 py-ui-5 text-center"
        >
          <ArborMark className="size-10 text-branch" />
          {isRoot ? (
            <h3 className="m-0 text-title font-semibold tracking-tight">
              {t("views.conversationTab.startTitle")}
            </h3>
          ) : null}
          <p className="m-0 text-body font-medium text-muted-foreground">
            {t("views.conversationTab.empty")}
          </p>
        </div>
      ) : (
        <div className="relative flex min-h-60 flex-1 flex-col max-[48rem]:min-h-48">
          <Virtuoso
            ref={virtuosoRef}
            className="min-h-0 flex-1 overflow-x-hidden overscroll-contain"
            style={{ overflowX: "hidden" }}
            data={conversation.messages}
            context={virtuosoContext}
            computeItemKey={(_, message) => message.key}
            initialTopMostItemIndex={Math.max(
              0,
              conversation.messages.length - 1,
            )}
            followOutput={prefersReducedMotion ? "auto" : "smooth"}
            atBottomStateChange={(next) =>
              setAtBottomByWorkspace({ workspaceId, atBottom: next })
            }
            increaseViewportBy={{ top: 600, bottom: 600 }}
            startReached={() => {
              conversation.loadOlder?.();
            }}
            components={virtuosoComponents}
            itemContent={(_, message) => (
              <div className="mx-auto w-full max-w-[880px] px-4 py-2">
                <MessageRow message={message} />
                {message.role === "human" &&
                message.messageId !== undefined &&
                !answeredMessageIds.has(message.messageId) ? (
                  <ResponseStatusPanel
                    message={message}
                    projectId={projectId}
                    actor={actor ?? ""}
                    token={token ?? undefined}
                    onChanged={conversation.retryHistory}
                  />
                ) : null}
              </div>
            )}
          />
          {!atBottom ? (
            <Button
              variant="quiet"
              type="button"
              className="absolute right-3 bottom-3 z-10 min-h-8 min-w-8 rounded-sm border border-solid border-border bg-card/95 p-0 text-foreground shadow-float backdrop-blur-xs hover:bg-accent"
              aria-label={t("views.conversationTab.scrollToBottom")}
              title={t("views.conversationTab.scrollToBottom")}
              onClick={() => {
                virtuosoRef.current?.scrollToIndex({
                  index: conversation.messages.length - 1,
                  align: "end",
                  behavior: prefersReducedMotion ? "auto" : "smooth",
                });
              }}
            >
              <Icon name="arrow-down" size={15} />
            </Button>
          ) : null}
        </div>
      )}
      <div className="px-ui-4 empty:hidden">
        <InlineApprovalCard projectId={projectId} workspaceId={workspaceId} />
      </div>
      {isRoot ? (
        <div className="mx-auto mb-3 mt-auto w-[calc(100%-1.5rem)] max-w-[880px] rounded-lg border border-solid border-border bg-card px-3 py-2 shadow-card transition-colors focus-within:border-primary [&_.arbor-field-label]:sr-only">
          <ComposerContextBar projectId={projectId} workspaceId={workspaceId} />
          <SubmitHumanMessageForm
            actor={actor ?? ""}
            token={token ?? undefined}
            projectId={projectId}
            targetWorkspaceId={workspaceId}
          />
        </div>
      ) : presented !== undefined ? (
        <div
          role="status"
          className="mt-auto flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-border bg-surface-subtle px-ui-4 py-ui-2 text-small text-muted-foreground"
        >
          <span>{t("views.conversationTab.childReadOnlyBanner")}</span>
          {onOpenSteer === undefined ? null : (
            <Button variant="quiet" onClick={onOpenSteer}>
              <Icon name="edit" size={15} />
              {t("views.conversationTab.openSteer")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
