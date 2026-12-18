/**
 * F3.3 — SQLite + `.blobs` Backup / Restore & Missing-Blob Targeted Wizard.
 *
 * Queries `/host-maintenance/backups` and degrades cleanly when the daemon
 * build has not yet mounted the host maintenance surface (404 -> zero fake rows).
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  createHostBackupNow,
  fetchHostBackups,
  type HostBackupEntry,
  type MissingBlobDiagnosticEntry,
  restoreMissingHostBlobs,
  scanHostMissingBlobs,
} from "../../api/hostDevtools.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { MonoText } from "../../components/MonoText.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { TimeText } from "../../components/TimeText.js";
import { Select } from "../../components/ui/select.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { useSession } from "../../session/SessionContext.js";

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${String(Math.max(0, Math.round(bytes)))} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  return `${(mb / 1024).toFixed(2)} GB`;
};

export function BackupRestorePanel() {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();

  const [creating, setCreating] = useState(false);
  const [createdSnapshot, setCreatedSnapshot] =
    useState<HostBackupEntry | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [selectedBackupId, setSelectedBackupId] = useState<string>("");
  const [restoringBlobs, setRestoringBlobs] = useState(false);
  const [restoredBlobsCount, setRestoredBlobsCount] = useState<number | null>(
    null,
  );
  const [scanningBlobs, setScanningBlobs] = useState(false);
  const [scannedMissingBlobs, setScannedMissingBlobs] =
    useState<ReadonlyArray<MissingBlobDiagnosticEntry> | null>(null);
  const [scanCleanBanner, setScanCleanBanner] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const backupsQuery = useQuery({
    queryKey: ["host-maintenance", "backups", session.token],
    queryFn: ({ signal }) =>
      fetchHostBackups({
        token: session.token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.token !== null,
  });

  const outcome = backupsQuery.data;
  const dto = outcome?.ok === true ? outcome.dto : undefined;
  const backups = dto?.backups ?? [];
  const missingBlobs = scannedMissingBlobs ?? dto?.missingBlobs ?? [];
  const endpointMounted = dto?.endpointMounted ?? true;

  const defaultCandidateBackupId =
    missingBlobs[0]?.candidateBackupIds[0] ?? backups[0]?.backupId ?? "";
  const effectiveBackupId =
    selectedBackupId.length > 0 ? selectedBackupId : defaultCandidateBackupId;

  const copyCommand = async (key: string, command: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedId(key);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      setCopiedId(`err:${key}`);
    }
  };

  const handleCreateBackup = async (): Promise<void> => {
    setCreating(true);
    setActionError(null);
    setRestoredBlobsCount(null);
    setScanCleanBanner(false);
    try {
      const result = await createHostBackupNow({
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      if (!result.ok) {
        setActionError(t("devtoolsOps.backup.actionFailed"));
        return;
      }
      setCreatedSnapshot(result.dto.created);
      await queryClient.invalidateQueries({
        queryKey: ["host-maintenance", "backups"],
      });
    } finally {
      setCreating(false);
    }
  };

  const handleScanBlobs = async (): Promise<void> => {
    setScanningBlobs(true);
    setActionError(null);
    setCreatedSnapshot(null);
    setRestoredBlobsCount(null);
    setScanCleanBanner(false);
    try {
      const result = await scanHostMissingBlobs(backups, {
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      if (!result.ok) {
        setActionError(t("settings.maintenance.scanFailed"));
        return;
      }
      setScannedMissingBlobs(result.dto);
      setScanCleanBanner(result.dto.length === 0);
    } finally {
      setScanningBlobs(false);
    }
  };

  const handleRestoreMissingBlobs = async (): Promise<void> => {
    if (effectiveBackupId.length === 0 || missingBlobs.length === 0) {
      return;
    }
    setRestoringBlobs(true);
    setActionError(null);
    setCreatedSnapshot(null);
    try {
      const hashes = missingBlobs.map((entry) => entry.blobHash);
      const result = await restoreMissingHostBlobs(effectiveBackupId, hashes, {
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      if (!result.ok) {
        setActionError(t("devtoolsOps.backup.actionFailed"));
        return;
      }
      setRestoredBlobsCount(result.dto.restoredCount);
      if (result.dto.restoredCount > 0) {
        setScannedMissingBlobs(null);
      }
      setScanCleanBanner(false);
      await queryClient.invalidateQueries({
        queryKey: ["host-maintenance", "backups"],
      });
    } finally {
      setRestoringBlobs(false);
    }
  };

  const selectedBackupForCli = backups.find(
    (entry) => entry.backupId === effectiveBackupId,
  );
  const offlineBlobCli =
    selectedBackupForCli === undefined
      ? 'arbor backup restore "<backup-dir>" --data-dir "<new-dir>"'
      : selectedBackupForCli.restoreCommand;

  return (
    <section
      aria-label={t("devtoolsOps.backup.sectionAriaLabel")}
      className="rounded-lg border border-solid border-border/65 bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-solid border-border/55 px-4 py-3.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 font-sans text-small font-semibold text-foreground">
            {t("devtoolsOps.backup.cardTitle")}
          </h3>
          <p className="m-0 text-caption text-muted-foreground">
            {t("devtoolsOps.backup.retentionNote")}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            variant="quiet"
            disabled={
              scanningBlobs || session.token === null || !endpointMounted
            }
            onClick={() => {
              void handleScanBlobs();
            }}
          >
            {scanningBlobs
              ? t("settings.maintenance.scanningBlobs")
              : t("settings.maintenance.scanBlobsButton")}
          </Button>
          <Button
            variant="quiet"
            disabled={backupsQuery.isFetching || session.token === null}
            onClick={() => {
              void backupsQuery.refetch();
            }}
          >
            <Icon name="refresh" size={14} />
            <span>{t("devtoolsOps.backup.refreshButton")}</span>
          </Button>
          <Button
            variant="primary"
            disabled={creating || session.token === null || !endpointMounted}
            onClick={() => {
              void handleCreateBackup();
            }}
          >
            {creating
              ? t("devtoolsOps.backup.creatingButton")
              : t("devtoolsOps.backup.createNowButton")}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-ui-3 px-4 py-3">
        {createdSnapshot === null ? null : (
          <p
            role="status"
            className="m-0 rounded-sm border-l-[3px] border-solid border-primary bg-accent px-ui-3 py-ui-2 text-small text-foreground"
          >
            {t("devtoolsOps.backup.createdBanner", {
              path: createdSnapshot.path,
            })}
          </p>
        )}

        {restoredBlobsCount === null ? null : (
          <p
            role="status"
            className="m-0 rounded-sm border-l-[3px] border-solid border-primary bg-accent px-ui-3 py-ui-2 text-small text-foreground"
          >
            {t("devtoolsOps.backup.wizardRestoredSuccess", {
              count: restoredBlobsCount,
            })}
          </p>
        )}

        {scanCleanBanner ? (
          <p
            role="status"
            className="m-0 rounded-sm border-l-[3px] border-solid border-primary bg-accent px-ui-3 py-ui-2 text-small text-foreground"
          >
            {t("settings.maintenance.scanCleanResult")}
          </p>
        ) : null}

        {actionError === null && outcome?.ok !== false ? null : (
          <p role="alert" className="m-0 text-small text-destructive">
            {actionError ?? t("devtoolsOps.backup.actionFailed")}
          </p>
        )}

        {missingBlobs.length > 0 ? (
          <section
            aria-label={t("devtoolsOps.backup.missingBlobsTitle")}
            className="flex flex-col gap-ui-3 rounded-md border border-solid border-attention bg-surface-subtle p-ui-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Icon name="attention" size={16} />
              <strong className="font-sans text-small font-semibold text-foreground">
                {t("devtoolsOps.backup.missingBlobsTitle")}
              </strong>
              <Badge tone="attention">{String(missingBlobs.length)}</Badge>
            </div>
            <p className="m-0 text-small text-muted-foreground">
              {t("devtoolsOps.backup.missingBlobsIntro")}
            </p>
            <div className="flex flex-col gap-ui-1">
              {missingBlobs.map((blob) => (
                <div
                  key={blob.blobHash}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-solid border-border bg-card px-ui-2 py-ui-1"
                >
                  <TechnicalIdChip id={blob.blobHash} label="SHA-256" />
                  {blob.referencedBy === undefined ? null : (
                    <span className="text-caption text-muted-foreground">
                      {t("devtoolsOps.backup.missingBlobRefLabel", {
                        ref: blob.referencedBy,
                      })}
                    </span>
                  )}
                </div>
              ))}
            </div>
            <div className="grid gap-ui-1">
              <label
                htmlFor="arbor-restore-blobs-backup"
                className="font-sans text-caption font-semibold text-muted-foreground"
              >
                {t("devtoolsOps.backup.wizardSelectBackupLabel")}
              </label>
              <Select
                id="arbor-restore-blobs-backup"
                value={effectiveBackupId}
                onValueChange={setSelectedBackupId}
                options={
                  backups.length === 0
                    ? [
                        {
                          value: "",
                          label: t("devtoolsOps.backup.wizardNoBackupOption"),
                        },
                      ]
                    : backups.map((bkp) => ({
                        value: bkp.backupId,
                        label: `${bkp.kind === "manual" ? t("devtoolsOps.backup.kindManual") : t("devtoolsOps.backup.kindAutomatic")} · ${bkp.path}`,
                      }))
                }
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                disabled={restoringBlobs || effectiveBackupId.length === 0}
                onClick={() => {
                  void handleRestoreMissingBlobs();
                }}
              >
                {restoringBlobs
                  ? t("devtoolsOps.backup.wizardRestoringButton")
                  : t("devtoolsOps.backup.wizardRestoreButton")}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
              <span>{t("devtoolsOps.backup.wizardOfflineCliHint")}</span>
              <MonoText>{offlineBlobCli}</MonoText>
            </div>
          </section>
        ) : null}

        {session.token === null ? (
          <Empty>{t("settings.permissions.disconnected")}</Empty>
        ) : backupsQuery.isPending ? (
          <Empty>{t("devtoolsOps.backup.loadingBackups")}</Empty>
        ) : outcome?.ok === false ? null : !endpointMounted ? (
          <p className="m-0 text-small text-muted-foreground">
            {t("devtoolsOps.backup.endpointNotMounted")}
          </p>
        ) : backups.length === 0 ? (
          <Empty>{t("devtoolsOps.backup.emptyBackups")}</Empty>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-border/55 p-0">
            {backups.map((backup) => {
              const copyKey = `restore:${backup.backupId}`;
              return (
                <li
                  key={backup.backupId}
                  className="flex flex-col gap-ui-2 py-3 last:pb-0"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={
                          backup.kind === "manual"
                            ? "text-caption font-medium text-accent-foreground"
                            : "text-caption font-medium text-sky"
                        }
                      >
                        {backup.kind === "manual"
                          ? t("devtoolsOps.backup.kindManual")
                          : t("devtoolsOps.backup.kindAutomatic")}
                      </span>
                      <span
                        aria-hidden="true"
                        className="text-caption text-muted-foreground"
                      >
                        ·
                      </span>
                      <TimeText at={backup.createdAt} />
                    </div>
                    <span className="font-mono text-small font-medium tabular-nums text-foreground">
                      {formatBytes(backup.sizeBytes)}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-caption text-muted-foreground">
                      {t("devtoolsOps.backup.pathLabel")}
                    </span>
                    <MonoText>{backup.path}</MonoText>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-caption text-muted-foreground">
                        {t("devtoolsOps.backup.restoreCliLabel")}
                      </span>
                      <MonoText>{backup.restoreCommand}</MonoText>
                    </div>
                    <Button
                      variant="quiet"
                      onClick={() => {
                        void copyCommand(copyKey, backup.restoreCommand);
                      }}
                    >
                      <Icon
                        name={copiedId === copyKey ? "check" : "copy"}
                        size={14}
                      />
                      <span>
                        {copiedId === copyKey
                          ? t("devtoolsOps.backup.copiedCommand")
                          : copiedId === `err:${copyKey}`
                            ? t("devtoolsOps.backup.copyFailed")
                            : t("devtoolsOps.backup.copyRestoreCommand")}
                      </span>
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
