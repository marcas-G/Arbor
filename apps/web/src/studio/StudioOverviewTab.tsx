import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { Badge } from "../components/Badge.js";
import { Empty } from "../components/Empty.js";
import {
  type PermissionMode,
  PermissionModeSwitch,
} from "../components/PermissionModeSwitch.js";
import { WORKSPACE_TAB_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import {
  deriveWorkspaceSelfHealingScenario,
  SelfHealingBlockCard,
} from "../problems/SelfHealingBlockCard.js";
import { DependencyView } from "../views/DependencyView.js";

function localizeSandboxProfile(
  profile: string | null,
  t: TranslateFn,
): { readonly label: string; readonly tone: "sky" | "muted" | "danger" } {
  if (profile === "WorkspaceWrite") {
    return {
      label: t("studio.sandboxProfileWorkspaceWrite"),
      tone: "sky",
    };
  }
  if (profile === "ReadOnly") {
    return {
      label: t("studio.sandboxProfileReadOnly"),
      tone: "muted",
    };
  }
  if (profile === "Revoked") {
    return {
      label: t("studio.sandboxProfileRevoked"),
      tone: "danger",
    };
  }
  return { label: profile ?? "—", tone: "muted" };
}

function localizePermissionMode(mode: PermissionMode, t: TranslateFn): string {
  switch (mode) {
    case "Plan":
      return t("governance.permissionsSelfHeal.permissionMode.planLabel");
    case "Ask":
      return t("governance.permissionsSelfHeal.permissionMode.askLabel");
    case "Bypass":
      return t("governance.permissionsSelfHeal.permissionMode.bypassLabel");
  }
}

function resolveIsolationRootDisplay(
  detail: WorkspaceDetailRes,
  t: TranslateFn,
): {
  readonly kindLabel: string;
  readonly pathText: string | null;
  readonly branchName: string | null;
} {
  const root = detail.isolationRoot;
  if (root !== undefined) {
    if (typeof root === "string") {
      if (root === "ProjectRootDirect") {
        return {
          kindLabel: t("studio.inspectorRootDirect"),
          pathText: null,
          branchName: null,
        };
      }
      return { kindLabel: root, pathText: null, branchName: null };
    }
    if (root._tag === "ProjectRootDirect") {
      return {
        kindLabel: t("studio.inspectorRootDirect"),
        pathText: root.hostRealPath,
        branchName: null,
      };
    }
    if (root._tag === "IsolatedGitWorktree") {
      return {
        kindLabel: t("studio.inspectorRootWorktree"),
        pathText: root.worktreePath,
        branchName: root.branchName,
      };
    }
    if (root._tag === "IsolatedSnapshotCopy") {
      return {
        kindLabel: t("studio.inspectorRootSnapshot"),
        pathText: root.copyPath,
        branchName: null,
      };
    }
  }

  const addressLocations = (detail.boundary?.addresses ?? [])
    .map((addr) => {
      switch (addr._tag) {
        case "FileTree":
        case "GitWorktree":
          return addr.path;
        case "DatabaseNamespace":
          return addr.namespace;
        case "ExternalResource":
          return addr.address;
        default:
          return undefined;
      }
    })
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
  if (addressLocations.length > 0) {
    return {
      kindLabel: t("studio.inspectorRootDirect"),
      pathText: addressLocations.slice(0, 2).join(", "),
      branchName: null,
    };
  }
  return { kindLabel: "—", pathText: null, branchName: null };
}

function DualAxisAuthoritySummary({
  detail,
}: {
  readonly detail: WorkspaceDetailRes;
}) {
  const { t } = useI18n();
  const authCurrent = detail.workspaceSandboxAuthorization?.current;
  const rawProfile =
    authCurrent?.state === "Granted"
      ? authCurrent.profile
      : authCurrent?.state === "Revoked"
        ? "Revoked"
        : null;
  const sandboxMeta = localizeSandboxProfile(rawProfile, t);

  const networkEnabled =
    authCurrent?.state === "Granted"
      ? authCurrent.networkPolicy.mode === "Enabled"
      : undefined;

  const permissionCeiling = detail.permissionCeiling;
  const isolation = resolveIsolationRootDisplay(detail, t);

  return (
    <section
      aria-label={t("studio.inspectorAuthorityHeading")}
      data-testid="inspector-dual-axis-authority"
      className="flex flex-col gap-2 rounded-md border border-solid border-border/60 bg-card/80 p-2.5 text-caption"
    >
      <strong className="font-sans text-caption font-semibold text-foreground">
        {t("studio.inspectorAuthorityHeading")}
      </strong>

      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-subtle">
            {t("studio.inspectorSandboxAxis")}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <Badge tone={sandboxMeta.tone}>{sandboxMeta.label}</Badge>
            {networkEnabled !== undefined ? (
              <Badge tone={networkEnabled ? "attention" : "muted"}>
                {t("studio.inspectorNetworkPrefix", {
                  status: networkEnabled
                    ? t("studio.inspectorNetworkEnabled")
                    : t("studio.inspectorNetworkDisabled"),
                })}
              </Badge>
            ) : null}
          </div>
        </div>

        {permissionCeiling !== undefined ? (
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-subtle">{t("studio.inspectorModeAxis")}</span>
            <Badge tone="muted">
              {t("studio.inspectorModeCeiling", {
                ceiling: localizePermissionMode(permissionCeiling, t),
              })}
            </Badge>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-1 border-0 border-t border-solid border-border/50 pt-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="shrink-0 text-subtle">
            {t("studio.inspectorRootAxis")}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <span className="font-sans font-medium text-foreground">
              {isolation.kindLabel}
            </span>
            {isolation.branchName ? (
              <Badge tone="sky">
                {t("studio.inspectorBranchLabel", {
                  branch: isolation.branchName,
                })}
              </Badge>
            ) : null}
          </div>
        </div>
        {isolation.pathText ? (
          <span
            className="truncate font-mono text-caption text-muted-foreground"
            title={isolation.pathText}
          >
            {isolation.pathText}
          </span>
        ) : null}
      </div>
    </section>
  );
}

function WorkspaceResponsibilityDetails({
  detail,
}: {
  readonly detail: WorkspaceDetailRes;
}) {
  const { t } = useI18n();
  const purpose = detail.responsibility?.purpose?.trim() ?? "";
  const owned = detail.responsibility?.ownedResponsibilities ?? [];
  const allowedWriteGlobs =
    detail.responsibilityScope?.allowedWriteGlobs ??
    detail.responsibility?.includes ??
    [];
  const excludes = detail.responsibility?.excludes ?? [];

  if (
    purpose.length === 0 &&
    owned.length === 0 &&
    allowedWriteGlobs.length === 0 &&
    excludes.length === 0
  ) {
    return null;
  }

  return (
    <section
      data-testid="inspector-responsibility-details"
      className="flex flex-col gap-2.5 text-caption"
    >
      {purpose.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <strong className="font-sans text-caption font-semibold text-subtle">
            {t("studio.inspectorResponsibilityPurpose")}
          </strong>
          <p className="m-0 text-small leading-relaxed text-foreground">
            {purpose}
          </p>
        </div>
      ) : null}

      {owned.length > 0 ? (
        <div className="flex flex-col gap-1">
          <strong className="font-sans text-caption font-semibold text-subtle">
            {t("studio.inspectorOwnedResponsibilities")}
          </strong>
          <ul className="m-0 list-disc space-y-0.5 pl-4 text-small text-muted-foreground">
            {owned.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {allowedWriteGlobs.length > 0 ? (
        <div className="flex flex-col gap-1">
          <strong className="font-sans text-caption font-semibold text-subtle">
            {t("studio.inspectorAllowedWriteGlobs")}
          </strong>
          <div className="flex flex-wrap gap-1">
            {allowedWriteGlobs.map((glob) => (
              <code
                key={glob}
                className="rounded-xs border border-solid border-border/70 bg-card px-1.5 py-0.5 font-mono text-caption text-foreground"
              >
                {glob}
              </code>
            ))}
          </div>
        </div>
      ) : null}

      {excludes.length > 0 ? (
        <div className="flex flex-col gap-1">
          <strong className="font-sans text-caption font-semibold text-subtle">
            {t("studio.inspectorExcludedScope")}
          </strong>
          <div className="flex flex-wrap gap-1">
            {excludes.map((glob) => (
              <code
                key={glob}
                className="rounded-xs border border-solid border-border/60 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption text-muted-foreground"
              >
                {glob}
              </code>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function StudioOverviewTab({
  projectId,
  workspaceId,
  rootWorkspaceId,
  isRetired = false,
  detail,
  detailPending,
  detailError,
  onRetryDetail,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly rootWorkspaceId?: string | undefined;
  readonly isRetired?: boolean | undefined;
  readonly detail: WorkspaceDetailRes | undefined;
  readonly detailPending: boolean;
  readonly detailError: import("@arbor/api-contracts").Problem | null;
  readonly onRetryDetail: () => void;
}) {
  const { t } = useI18n();
  const selfHealScenario = deriveWorkspaceSelfHealingScenario(detail);

  return (
    <div className="flex flex-col divide-y divide-border/60">
      {selfHealScenario === null ? null : (
        <div className="pb-3">
          <SelfHealingBlockCard
            scenario={selfHealScenario}
            projectId={projectId}
            workspaceId={workspaceId}
            rootWorkspaceId={rootWorkspaceId}
          />
        </div>
      )}
      <div className="flex flex-col gap-3 py-3 first:pt-0">
        <PermissionModeSwitch
          projectId={projectId}
          workspaceId={workspaceId}
          detail={detail}
          disabled={isRetired}
        />
        {detailPending ? (
          <Empty>{t("views.loading")}</Empty>
        ) : detailError !== null ? (
          <ProblemCard problem={detailError} onRetry={onRetryDetail} />
        ) : detail !== undefined ? (
          <>
            <DualAxisAuthoritySummary detail={detail} />
            <WorkspaceResponsibilityDetails detail={detail} />
          </>
        ) : null}
      </div>

      {detail !== undefined ? (
        <div className="flex flex-col gap-2 pt-3">
          <strong className="font-sans text-caption font-semibold text-subtle">
            {t(WORKSPACE_TAB_MAP.dependencies)}
          </strong>
          <DependencyView
            res={{
              rows: Array.isArray(detail.dependencies)
                ? detail.dependencies
                : [],
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
