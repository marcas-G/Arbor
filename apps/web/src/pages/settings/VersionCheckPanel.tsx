/**
 * F3.3 — Explicit User-Triggered Version & Update Check Panel (`Q-005`).
 *
 * ZERO background polling or telemetry on mount: `/host-maintenance/version-check`
 * is queried ONLY when the user explicitly clicks "检查更新 / Check for Updates".
 * Never fabricates `"Supported"` sandbox qualification without host evidence.
 */
import { useState } from "react";
import {
  fetchHostVersionCheck,
  type HostBuildInfo,
  type HostVersionCheckDto,
} from "../../api/hostDevtools.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import { MonoText } from "../../components/MonoText.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { useSession } from "../../session/SessionContext.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readBuildEnv = (): HostBuildInfo => {
  const rawEnv: unknown = Reflect.get(import.meta, "env");
  if (!isRecord(rawEnv)) {
    return {};
  }
  return {
    ...(typeof rawEnv.VITE_ARBOR_VERSION === "string" &&
    rawEnv.VITE_ARBOR_VERSION.trim().length > 0
      ? { currentVersion: rawEnv.VITE_ARBOR_VERSION.trim() }
      : {}),
    ...(typeof rawEnv.VITE_ARBOR_COMMIT_SHA === "string" &&
    rawEnv.VITE_ARBOR_COMMIT_SHA.trim().length > 0
      ? { commitSha: rawEnv.VITE_ARBOR_COMMIT_SHA.trim() }
      : {}),
    ...(typeof rawEnv.VITE_ARBOR_SANDBOX_QUALIFICATION === "string" &&
    rawEnv.VITE_ARBOR_SANDBOX_QUALIFICATION.trim().length > 0
      ? {
          sandboxQualification: rawEnv.VITE_ARBOR_SANDBOX_QUALIFICATION.trim(),
        }
      : {}),
  };
};

export function VersionCheckPanel({
  buildInfo,
}: {
  readonly buildInfo?: HostBuildInfo | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();

  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<HostVersionCheckDto | null>(
    null,
  );
  const [checkError, setCheckError] = useState<string | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<"upgrade" | "sha256" | null>(
    null,
  );

  const envInfo = readBuildEnv();
  const currentVersion =
    checkResult?.currentVersion ??
    buildInfo?.currentVersion ??
    envInfo.currentVersion;
  const commitSha =
    checkResult?.commitSha ?? buildInfo?.commitSha ?? envInfo.commitSha;
  const sandboxQualification =
    checkResult?.sandboxQualification ??
    buildInfo?.sandboxQualification ??
    envInfo.sandboxQualification;

  const handleCheckForUpdates = async (): Promise<void> => {
    setChecking(true);
    setCheckError(null);
    try {
      const outcome = await fetchHostVersionCheck({
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      if (!outcome.ok) {
        setCheckError(t("devtoolsOps.versionCheck.checkFailed"));
        return;
      }
      setCheckResult(outcome.dto);
    } finally {
      setChecking(false);
    }
  };

  const copyValue = async (
    target: "upgrade" | "sha256",
    value: string,
  ): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedTarget(target);
    } catch {
      setCopiedTarget(null);
    }
  };

  return (
    <section
      aria-label={t("devtoolsOps.versionCheck.sectionAriaLabel")}
      className="rounded-lg border border-solid border-border/65 bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-solid border-border/55 px-4 py-3.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 font-sans text-small font-semibold text-foreground">
            {t("devtoolsOps.versionCheck.cardTitle")}
          </h3>
          <p className="m-0 text-caption text-muted-foreground">
            {t("devtoolsOps.versionCheck.zeroPollingNote")}
          </p>
        </div>
        <Button
          variant="secondary"
          loading={checking}
          disabled={checking || session.token === null}
          onClick={() => {
            void handleCheckForUpdates();
          }}
        >
          <Icon name="refresh" size={14} />
          <span>
            {checking
              ? t("devtoolsOps.versionCheck.checkingButton")
              : t("devtoolsOps.versionCheck.checkButton")}
          </span>
        </Button>
      </div>

      <div className="flex flex-col gap-ui-3 px-4 py-3">
        <dl className="m-0 flex flex-col divide-y divide-border/55 [&_dt]:text-caption [&_dt]:text-muted-foreground [&_dd]:m-0 [&_dd]:text-small [&_dd]:text-foreground">
          <div className="flex flex-wrap items-baseline justify-between gap-2 py-2.5 first:pt-0">
            <dt>{t("devtoolsOps.versionCheck.currentVersionLabel")}</dt>
            <dd>
              {currentVersion === undefined ? (
                <span className="text-muted-foreground">
                  {t("devtoolsOps.versionCheck.pendingHostRead")}
                </span>
              ) : (
                <MonoText>{currentVersion}</MonoText>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 py-2.5">
            <dt>{t("devtoolsOps.versionCheck.commitShaLabel")}</dt>
            <dd>
              {commitSha === undefined ? (
                <span className="text-muted-foreground">
                  {checkResult !== null
                    ? "—"
                    : t("devtoolsOps.versionCheck.pendingHostRead")}
                </span>
              ) : (
                <MonoText>{commitSha}</MonoText>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 py-2.5 last:pb-0">
            <dt>{t("devtoolsOps.versionCheck.sandboxQualificationLabel")}</dt>
            <dd>
              {sandboxQualification === undefined ? (
                <span className="text-muted-foreground">
                  {checkResult !== null
                    ? "—"
                    : t("devtoolsOps.versionCheck.pendingHostRead")}
                </span>
              ) : (
                <span>{sandboxQualification}</span>
              )}
            </dd>
          </div>
        </dl>

        {checkError === null ? null : (
          <p role="alert" className="m-0 text-small text-destructive">
            {checkError}
          </p>
        )}

        {checkResult === null ? null : !checkResult.endpointMounted ? (
          <div className="flex flex-col gap-ui-2 border-t border-solid border-border/60 pt-ui-3">
            <p className="m-0 text-small text-muted-foreground">
              {t("devtoolsOps.versionCheck.endpointNotMounted")}
            </p>
            <MonoText>{checkResult.upgradeCommand}</MonoText>
          </div>
        ) : checkResult.updateAvailable ? (
          <div
            role="status"
            className="flex flex-col gap-ui-2 rounded-md border border-solid border-primary bg-accent p-ui-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone="leaf">
                {t("devtoolsOps.versionCheck.updateAvailableBadge")}
              </Badge>
              {checkResult.latestVersion === undefined ? null : (
                <span className="inline-flex items-center gap-1.5 text-small font-semibold text-foreground">
                  <span>
                    {t("devtoolsOps.versionCheck.latestVersionLabel")}:
                  </span>
                  <MonoText>{checkResult.latestVersion}</MonoText>
                </span>
              )}
              {checkResult.releaseUrl === undefined ? null : (
                <a
                  href={checkResult.releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-caption font-medium text-primary underline underline-offset-2"
                >
                  {t("devtoolsOps.versionCheck.viewReleaseNotes")}
                </a>
              )}
            </div>

            {checkResult.releaseSummary === undefined ? null : (
              <div className="flex flex-col gap-0.5">
                <span className="text-caption text-muted-foreground">
                  {t("devtoolsOps.versionCheck.releaseSummaryLabel")}
                </span>
                <p className="m-0 text-small text-foreground">
                  {checkResult.releaseSummary}
                </p>
              </div>
            )}

            {checkResult.sha256 === undefined ? null : (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-solid border-border pt-ui-2">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-caption text-muted-foreground">
                    {t("devtoolsOps.versionCheck.packageSha256Label")}
                  </span>
                  <MonoText>{checkResult.sha256}</MonoText>
                </div>
                <Button
                  variant="quiet"
                  onClick={() => {
                    void copyValue("sha256", checkResult.sha256 ?? "");
                  }}
                >
                  <Icon
                    name={copiedTarget === "sha256" ? "check" : "copy"}
                    size={14}
                  />
                  <span>
                    {copiedTarget === "sha256"
                      ? t("devtoolsOps.backup.copiedCommand")
                      : t("devtoolsOps.versionCheck.copySha256")}
                  </span>
                </Button>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-solid border-border pt-ui-2">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-caption text-muted-foreground">
                  {t("devtoolsOps.versionCheck.upgradeCommandLabel")}
                </span>
                <MonoText>{checkResult.upgradeCommand}</MonoText>
                <span className="text-caption text-muted-foreground">
                  {t("devtoolsOps.versionCheck.upgradeBackupHint")}
                </span>
              </div>
              <Button
                variant="quiet"
                onClick={() => {
                  void copyValue("upgrade", checkResult.upgradeCommand);
                }}
              >
                <Icon
                  name={copiedTarget === "upgrade" ? "check" : "copy"}
                  size={14}
                />
                <span>
                  {copiedTarget === "upgrade"
                    ? t("devtoolsOps.backup.copiedCommand")
                    : t("devtoolsOps.versionCheck.copyUpgradeCommand")}
                </span>
              </Button>
            </div>
          </div>
        ) : checkResult.checkStatus === "error" ? (
          <p
            role="alert"
            className="m-0 border-t border-solid border-border/60 pt-ui-3 text-small text-destructive"
          >
            {checkResult.checkError ??
              t("devtoolsOps.versionCheck.checkFailed")}
          </p>
        ) : checkResult.checkStatus === "unconfigured" ? (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 border-t border-solid border-border/60 pt-ui-3 text-small text-muted-foreground"
          >
            <span>
              {currentVersion ? `v${currentVersion}` : "—"} ·{" "}
              {t("devtoolsOps.versionCheck.zeroPollingNote")}
            </span>
          </div>
        ) : (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 border-t border-solid border-border/60 pt-ui-3"
          >
            <span className="text-caption font-medium text-accent-foreground">
              {t("devtoolsOps.versionCheck.upToDateBadge")}
            </span>
            <span
              aria-hidden="true"
              className="text-caption text-muted-foreground"
            >
              ·
            </span>
            <span className="text-small text-foreground">
              {t("devtoolsOps.versionCheck.upToDateNote", {
                version: checkResult.latestVersion ?? currentVersion ?? "—",
              })}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
