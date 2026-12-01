import type { ViewRequestMap } from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  fetchHostModelsConfig,
  type HostModelsSnapshot,
  mutateHostModelsConfig,
} from "../../api/hostConfig.js";
import { navigate } from "../../api/router.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { Badge } from "../../components/Badge.js";
import { Icon } from "../../components/Icon.js";
import { PermissionModeSwitch } from "../../components/PermissionModeSwitch.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { useSession } from "../../session/SessionContext.js";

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

export function ConversationContextBar({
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
