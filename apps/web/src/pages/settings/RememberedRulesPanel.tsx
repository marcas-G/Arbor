import type {
  HumanActionableCommandPayloadMap,
  Problem,
  TreeViewNode,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { fetchView } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import {
  fetchWorkspacePermissionMode,
  updateWorkspacePermissionMode,
  type WorkspacePermissionModeTier,
} from "../../api/workspacePermissionMode.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { capabilityLabel } from "../../commands/forms/GrantPermissionForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { useSession } from "../../session/SessionContext.js";
import { TimeText } from "../../views/shared.js";

export interface RememberedGrantItem {
  readonly permissionGrantId: string;
  readonly workspaceName?: string | undefined;
  readonly subjectKind?:
    | "HumanPrincipal"
    | "WorkspaceAgent"
    | "Execution"
    | undefined;
  readonly subjectRef: string;
  readonly capability: string;
  readonly target: string;
  readonly expiresAt?: string | null | undefined;
}

const GRANT_ID_PATTERN = /^pgr_[A-Za-z0-9_-]+$/;

function extractServerGrants(
  detail:
    | WorkspaceDetailRes
    | { readonly permissionGrants?: unknown }
    | undefined,
  workspaceName: string,
): ReadonlyArray<RememberedGrantItem> {
  if (detail == null || typeof detail !== "object") {
    return [];
  }
  const permissionGrants: unknown = Reflect.get(detail, "permissionGrants");
  const rememberedGrants: unknown = Reflect.get(detail, "rememberedGrants");
  const rawList = Array.isArray(permissionGrants)
    ? permissionGrants
    : Array.isArray(rememberedGrants)
      ? rememberedGrants
      : [];
  const out: RememberedGrantItem[] = [];
  for (const item of rawList) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    const id = entry.permissionGrantId;
    const capability = entry.capability;
    const target = entry.target;
    if (
      typeof id !== "string" ||
      !GRANT_ID_PATTERN.test(id) ||
      typeof capability !== "string" ||
      typeof target !== "string"
    ) {
      continue;
    }
    const subject = entry.subject as Record<string, unknown> | undefined;
    const subjectKind =
      subject?._tag === "HumanPrincipal" ||
      subject?._tag === "WorkspaceAgent" ||
      subject?._tag === "Execution"
        ? subject._tag
        : undefined;
    const subjectRef =
      typeof entry.subjectRef === "string"
        ? entry.subjectRef
        : typeof subject?.workspaceId === "string"
          ? subject.workspaceId
          : typeof subject?.executionId === "string"
            ? subject.executionId
            : typeof subject?.principal === "string"
              ? subject.principal
              : "";
    out.push({
      permissionGrantId: id,
      workspaceName,
      subjectKind,
      subjectRef,
      capability,
      target,
      expiresAt:
        typeof entry.expiresAt === "string" || entry.expiresAt === null
          ? entry.expiresAt
          : null,
    });
  }
  return out;
}

function readableCapability(capability: string, t: TranslateFn): string {
  if (capability === "fs:write") {
    return t(
      "governance.permissionsSelfHeal.rememberedRules.capabilityFsWrite",
    );
  }
  if (capability === "shell:exec") {
    return t(
      "governance.permissionsSelfHeal.rememberedRules.capabilityShellExec",
    );
  }
  return capabilityLabel(capability, t);
}

const fetchWorkspaceDetail = async (
  workspaceId: TreeViewNode["workspaceId"],
  token: string | null,
  signal: AbortSignal,
  onUnauthenticated: (problem: Problem) => void,
): Promise<WorkspaceDetailRes> => {
  const outcome = await fetchView(
    "workspace-detail",
    { workspaceId },
    { token, signal, onUnauthenticated },
  );
  if (!outcome.ok) {
    throw outcome.problem;
  }
  return outcome.dto;
};

export function RememberedRulesPanel({
  actor,
  projectId,
  token,
  grants: explicitGrants,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly token: string | null;
  readonly grants?: ReadonlyArray<RememberedGrantItem> | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const [confirmRevokeWsId, setConfirmRevokeWsId] = useState<string | null>(
    null,
  );
  const [switchingModeWsId, setSwitchingModeWsId] = useState<string | null>(
    null,
  );
  const [modeError, setModeError] = useState<string | null>(null);
  const pendingActionRef = useRef<
    | {
        readonly commandType: "RevokeWorkspaceSandboxAuthorization";
        readonly payload: HumanActionableCommandPayloadMap["RevokeWorkspaceSandboxAuthorization"];
      }
    | {
        readonly commandType: "RevokePermission";
        readonly payload: HumanActionableCommandPayloadMap["RevokePermission"];
      }
    | null
  >(null);

  const tree = useViewQuery(
    "responsibility-tree",
    token !== null ? { projectId: projectId as never } : null,
  );
  const workspaces = Array.isArray(tree.data?.nodes) ? tree.data.nodes : [];

  const detailQueries = useQueries({
    queries: workspaces.map((node) => ({
      queryKey: ["view", "workspace-detail", { workspaceId: node.workspaceId }],
      enabled: token !== null,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchWorkspaceDetail(
          node.workspaceId,
          token,
          signal,
          session.reportUnauthenticated,
        ),
    })),
  });
  const permissionModeQueries = useQueries({
    queries: workspaces.map((node) => ({
      queryKey: ["workspace-permission-mode", node.workspaceId],
      enabled: token !== null,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchWorkspacePermissionMode(
          node.workspaceId,
          token,
          signal,
          session.reportUnauthenticated,
        ),
    })),
  });

  const {
    state,
    isLocked: submissionLocked,
    submit,
    retryPending,
    abandonAndUnlock,
  } = useCommandSubmission({
    actor,
    token: token ?? undefined,
    onSubmitted: () => {
      pendingActionRef.current = null;
      setConfirmRevokeWsId(null);
      void queryClient.invalidateQueries({ queryKey: ["view"] });
      void queryClient.invalidateQueries({
        queryKey: ["workspace-permission-mode"],
      });
    },
    onReleasePending: () => {
      pendingActionRef.current = null;
    },
  });

  const activeSandboxRules = useMemo(() => {
    const out: Array<{
      readonly workspaceId: string;
      readonly workspaceName: string;
      readonly expectedAuthorizationRevision: number;
      readonly profile: "ReadOnly" | "WorkspaceWrite";
      readonly networkMode: "Disabled" | "Restricted" | "Enabled";
      readonly providerId: string;
      readonly originKind: "Human" | "SystemInitialization" | "Parent";
      readonly expiresAt: string | null;
      readonly currentMode: WorkspacePermissionModeTier;
      readonly allowedModes: ReadonlyArray<WorkspacePermissionModeTier>;
    }> = [];
    workspaces.forEach((node, index) => {
      const detail = detailQueries[index]?.data;
      const modeDto = permissionModeQueries[index]?.data;
      const auth = detail?.workspaceSandboxAuthorization;
      const current = auth?.current;
      if (
        auth !== undefined &&
        current !== null &&
        current !== undefined &&
        current.state === "Granted"
      ) {
        const currentMode: WorkspacePermissionModeTier =
          modeDto?.effectiveMode ??
          modeDto?.permissionMode ??
          (current.profile === "ReadOnly" ? "Plan" : "Ask");
        const ceiling = detail?.permissionCeiling;
        const ceilingRank = ceiling === "Plan" ? 0 : ceiling === "Ask" ? 1 : 2;
        const modeRank: Readonly<Record<WorkspacePermissionModeTier, number>> =
          {
            Plan: 0,
            Ask: 1,
            Bypass: 2,
          };
        const baseModes: ReadonlyArray<WorkspacePermissionModeTier> =
          current.profile === "ReadOnly"
            ? ["Plan"]
            : (["Plan", "Ask", "Bypass"] as const).filter(
                (tier) => modeRank[tier] <= ceilingRank,
              );
        const allowedModes: ReadonlyArray<WorkspacePermissionModeTier> =
          node.status === "retired" ? [] : baseModes;
        out.push({
          workspaceId: node.workspaceId,
          workspaceName: node.name,
          expectedAuthorizationRevision: auth.expectedAuthorizationRevision,
          profile: current.profile,
          networkMode: current.networkPolicy.mode,
          providerId: current.providerId,
          originKind: current.origin.kind,
          expiresAt: current.expiresAt,
          currentMode,
          allowedModes,
        });
      }
    });
    return out;
  }, [detailQueries, permissionModeQueries, workspaces]);

  const handlePermissionModeChange = async (
    workspaceId: string,
    permissionMode: WorkspacePermissionModeTier,
  ): Promise<void> => {
    setModeError(null);
    setSwitchingModeWsId(workspaceId);
    try {
      const outcome = await updateWorkspacePermissionMode(
        workspaceId,
        permissionMode,
        token,
        { onUnauthenticated: session.reportUnauthenticated },
      );
      if (!outcome.ok) {
        setModeError(
          t(
            "governance.permissionsSelfHeal.rememberedRules.workspaceModeFailed",
          ),
        );
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: ["workspace-permission-mode", workspaceId],
      });
      await queryClient.invalidateQueries({
        queryKey: ["view", "workspace-detail", { workspaceId }],
      });
    } finally {
      setSwitchingModeWsId(null);
    }
  };

  const allGrants = useMemo(() => {
    const byId = new Map<string, RememberedGrantItem>();
    for (const grant of explicitGrants ?? []) {
      byId.set(grant.permissionGrantId, grant);
    }
    workspaces.forEach((node, index) => {
      const modeDto = permissionModeQueries[index]?.data;
      if (modeDto !== null && modeDto !== undefined) {
        for (const grant of extractServerGrants(modeDto, node.name)) {
          if (!byId.has(grant.permissionGrantId)) {
            byId.set(grant.permissionGrantId, grant);
          }
        }
      }
      const detail = detailQueries[index]?.data;
      for (const grant of extractServerGrants(detail, node.name)) {
        if (!byId.has(grant.permissionGrantId)) {
          byId.set(grant.permissionGrantId, grant);
        }
      }
    });
    return [...byId.values()];
  }, [detailQueries, explicitGrants, permissionModeQueries, workspaces]);

  const workspaceNames = useMemo(
    () => new Map(workspaces.map((node) => [node.workspaceId, node.name])),
    [workspaces],
  );

  const sendRevoke = <
    C extends "RevokeWorkspaceSandboxAuthorization" | "RevokePermission",
  >(
    commandType: C,
    payload: HumanActionableCommandPayloadMap[C],
  ): void => {
    pendingActionRef.current = { commandType, payload } as
      | {
          readonly commandType: "RevokeWorkspaceSandboxAuthorization";
          readonly payload: HumanActionableCommandPayloadMap["RevokeWorkspaceSandboxAuthorization"];
        }
      | {
          readonly commandType: "RevokePermission";
          readonly payload: HumanActionableCommandPayloadMap["RevokePermission"];
        };
    void submit(commandType, projectId, payload);
  };

  const isLoading =
    tree.isPending ||
    (workspaces.length > 0 &&
      (detailQueries.some((q) => q.isPending) ||
        permissionModeQueries.some((q) => q.isPending)));

  return (
    <section
      aria-label={t("governance.permissionsSelfHeal.rememberedRules.cardTitle")}
      className="flex flex-col gap-ui-4"
    >
      <div>
        <h2 className="m-0 font-sans text-title font-semibold text-foreground">
          {t("governance.permissionsSelfHeal.rememberedRules.cardTitle")}
        </h2>
        <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
          {t("governance.permissionsSelfHeal.rememberedRules.intro")}
        </p>
      </div>

      <div className="flex flex-col gap-3 rounded-lg border border-solid border-border/65 bg-card p-4">
        {isLoading &&
        activeSandboxRules.length === 0 &&
        allGrants.length === 0 ? (
          <Empty>
            {t("governance.permissionsSelfHeal.rememberedRules.loading")}
          </Empty>
        ) : activeSandboxRules.length === 0 && allGrants.length === 0 ? (
          <Empty>
            {t("governance.permissionsSelfHeal.rememberedRules.empty")}
          </Empty>
        ) : (
          <div className="flex flex-col gap-4">
            {activeSandboxRules.length > 0 ? (
              <section
                aria-label={t(
                  "governance.permissionsSelfHeal.rememberedRules.sandboxAuthSection",
                )}
                className="flex flex-col gap-2"
              >
                <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
                  {t(
                    "governance.permissionsSelfHeal.rememberedRules.sandboxAuthSection",
                  )}
                </h3>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
                  {activeSandboxRules.map((rule) => {
                    const isConfirming = confirmRevokeWsId === rule.workspaceId;
                    const isSwitching = switchingModeWsId === rule.workspaceId;
                    const modeOptions: ReadonlyArray<{
                      readonly value: WorkspacePermissionModeTier;
                      readonly label: string;
                    }> = [
                      {
                        value: "Plan",
                        label: t(
                          "governance.permissionsSelfHeal.permissionMode.planLabel",
                        ),
                      },
                      {
                        value: "Ask",
                        label: t(
                          "governance.permissionsSelfHeal.permissionMode.askLabel",
                        ),
                      },
                      {
                        value: "Bypass",
                        label: t(
                          "governance.permissionsSelfHeal.permissionMode.bypassLabel",
                        ),
                      },
                    ];
                    return (
                      <li
                        key={`sbx:${rule.workspaceId}`}
                        className="flex flex-col gap-2.5 py-3 first:pt-0 last:pb-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <strong className="text-small font-medium text-foreground">
                                {rule.workspaceName}
                              </strong>
                              <span className="text-caption font-medium text-accent-foreground">
                                {rule.profile === "WorkspaceWrite"
                                  ? t(
                                      "governance.permissionsSelfHeal.rememberedRules.profileReadWrite",
                                    )
                                  : t(
                                      "governance.permissionsSelfHeal.rememberedRules.profileReadOnly",
                                    )}
                              </span>
                              <span
                                aria-hidden="true"
                                className="text-caption text-muted-foreground"
                              >
                                ·
                              </span>
                              <span className="text-caption text-muted-foreground">
                                {rule.networkMode === "Enabled"
                                  ? t(
                                      "governance.permissionsSelfHeal.rememberedRules.networkEnabled",
                                    )
                                  : rule.networkMode === "Restricted"
                                    ? t(
                                        "governance.permissionsSelfHeal.rememberedRules.networkRestricted",
                                      )
                                    : t(
                                        "governance.permissionsSelfHeal.rememberedRules.networkDisabled",
                                      )}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
                              <span>
                                {rule.originKind === "Human"
                                  ? t(
                                      "governance.permissionsSelfHeal.rememberedRules.originHuman",
                                    )
                                  : rule.originKind === "Parent"
                                    ? t(
                                        "governance.permissionsSelfHeal.rememberedRules.originParent",
                                      )
                                    : t(
                                        "governance.permissionsSelfHeal.rememberedRules.originSystem",
                                      )}
                              </span>
                              <span aria-hidden="true">·</span>
                              {rule.expiresAt === null ? (
                                <span>
                                  {t(
                                    "governance.permissionsSelfHeal.rememberedRules.persistentBadge",
                                  )}
                                </span>
                              ) : (
                                <span>
                                  {t(
                                    "governance.permissionsSelfHeal.rememberedRules.expiresAtPrefix",
                                  )}{" "}
                                  <TimeText at={rule.expiresAt} />
                                </span>
                              )}
                              <span aria-hidden="true">·</span>
                              <code
                                className="font-mono text-caption text-subtle"
                                title={rule.workspaceId}
                              >
                                {rule.providerId}
                              </code>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <fieldset
                              aria-label={t(
                                "governance.permissionsSelfHeal.rememberedRules.workspaceModeLabel",
                                { workspaceName: rule.workspaceName },
                              )}
                              className="m-0 inline-flex items-center gap-0.5 rounded-md border border-solid border-border/65 bg-surface-subtle/80 p-0.5"
                            >
                              {modeOptions.map((option) => {
                                const active =
                                  rule.currentMode === option.value;
                                const allowed = rule.allowedModes.includes(
                                  option.value,
                                );
                                return (
                                  <button
                                    key={option.value}
                                    type="button"
                                    aria-pressed={active}
                                    disabled={isSwitching || !allowed}
                                    onClick={() => {
                                      if (!active) {
                                        void handlePermissionModeChange(
                                          rule.workspaceId,
                                          option.value,
                                        );
                                      }
                                    }}
                                    className={
                                      active
                                        ? "cursor-pointer rounded-[calc(var(--arbor-radius-small)-1px)] border-0 bg-popover px-2.5 py-1 font-sans text-caption font-medium text-foreground shadow-card"
                                        : "cursor-pointer rounded-[calc(var(--arbor-radius-small)-1px)] border-0 bg-transparent px-2.5 py-1 font-sans text-caption text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
                                    }
                                  >
                                    {option.label}
                                  </button>
                                );
                              })}
                            </fieldset>
                            {!isConfirming ? (
                              <Button
                                type="button"
                                variant="danger"
                                disabled={submissionLocked}
                                aria-label={t(
                                  "governance.permissionsSelfHeal.rememberedRules.revokeWorkspaceAuthAria",
                                  { workspaceName: rule.workspaceName },
                                )}
                                onClick={() =>
                                  setConfirmRevokeWsId(rule.workspaceId)
                                }
                              >
                                {t(
                                  "governance.permissionsSelfHeal.rememberedRules.revokeWorkspaceAuth",
                                )}
                              </Button>
                            ) : null}
                          </div>
                        </div>

                        {isConfirming ? (
                          <div className="flex flex-col gap-2 rounded-sm border border-solid border-destructive/60 bg-surface-subtle p-3">
                            <strong className="text-small font-medium text-foreground">
                              {t(
                                "governance.permissionsSelfHeal.rememberedRules.revokeWorkspaceAuthConfirmTitle",
                                { workspaceName: rule.workspaceName },
                              )}
                            </strong>
                            <span className="text-caption text-muted-foreground">
                              {t(
                                "governance.permissionsSelfHeal.rememberedRules.revokeWorkspaceAuthConfirmDesc",
                              )}
                            </span>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                variant="danger"
                                disabled={submissionLocked}
                                onClick={() =>
                                  sendRevoke(
                                    "RevokeWorkspaceSandboxAuthorization",
                                    {
                                      workspaceId: rule.workspaceId,
                                      expectedAuthorizationRevision:
                                        rule.expectedAuthorizationRevision,
                                    },
                                  )
                                }
                              >
                                {t(
                                  "governance.permissionsSelfHeal.rememberedRules.revokeWorkspaceAuthConfirmButton",
                                )}
                              </Button>
                              <Button
                                type="button"
                                variant="quiet"
                                disabled={submissionLocked}
                                onClick={() => setConfirmRevokeWsId(null)}
                              >
                                {t(
                                  "governance.permissionsSelfHeal.rememberedRules.revokeWorkspaceAuthCancelButton",
                                )}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                {modeError !== null ? (
                  <p role="alert" className="m-0 text-caption text-destructive">
                    {modeError}
                  </p>
                ) : null}
              </section>
            ) : null}

            {allGrants.length > 0 ? (
              <section
                aria-label={t(
                  "governance.permissionsSelfHeal.rememberedRules.rememberedGrantsSection",
                )}
                className="flex flex-col gap-2"
              >
                <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
                  {t(
                    "governance.permissionsSelfHeal.rememberedRules.rememberedGrantsSection",
                  )}
                </h3>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
                  {allGrants.map((grant) => {
                    const capText = readableCapability(grant.capability, t);
                    const wsLabel =
                      grant.workspaceName ??
                      workspaceNames.get(grant.subjectRef as never) ??
                      workspaceNames.get(grant.target as never);
                    return (
                      <li
                        key={grant.permissionGrantId}
                        className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="text-small font-medium text-foreground">
                              {capText}
                            </strong>
                            {wsLabel === undefined ? null : (
                              <>
                                <span
                                  aria-hidden="true"
                                  className="text-caption text-muted-foreground"
                                >
                                  ·
                                </span>
                                <span className="text-caption font-medium text-accent-foreground">
                                  {wsLabel}
                                </span>
                              </>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
                            <span>
                              {grant.subjectKind === "WorkspaceAgent"
                                ? t(
                                    "governance.permissionsSelfHeal.rememberedRules.subjectWorkspace",
                                  )
                                : grant.subjectKind === "Execution"
                                  ? t(
                                      "governance.permissionsSelfHeal.rememberedRules.subjectExecution",
                                    )
                                  : t(
                                      "governance.permissionsSelfHeal.rememberedRules.subjectUser",
                                    )}
                            </span>
                            <span aria-hidden="true">·</span>
                            {grant.expiresAt == null ? (
                              <span>
                                {t(
                                  "governance.permissionsSelfHeal.rememberedRules.persistentBadge",
                                )}
                              </span>
                            ) : (
                              <span>
                                {t(
                                  "governance.permissionsSelfHeal.rememberedRules.expiresAtPrefix",
                                )}{" "}
                                <TimeText at={grant.expiresAt} />
                              </span>
                            )}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="quiet"
                          disabled={submissionLocked}
                          aria-label={t(
                            "governance.permissionsSelfHeal.rememberedRules.revokeRuleAria",
                            { capability: capText },
                          )}
                          onClick={() =>
                            sendRevoke("RevokePermission", {
                              permissionGrantId: grant.permissionGrantId,
                            })
                          }
                        >
                          {t(
                            "governance.permissionsSelfHeal.rememberedRules.revokeRule",
                          )}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
          </div>
        )}

        <FormFeedback
          state={state}
          onRetry={() => {
            void retryPending();
          }}
          onAbandon={() => {
            abandonAndUnlock(() => {
              void queryClient.invalidateQueries({ queryKey: ["view"] });
              void queryClient.invalidateQueries({
                queryKey: ["workspace-permission-mode"],
              });
            });
          }}
        />
      </div>
    </section>
  );
}
