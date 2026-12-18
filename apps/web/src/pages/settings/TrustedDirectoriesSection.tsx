import { useCallback, useEffect, useState } from "react";
import {
  fetchTrustedDirectories,
  revokeProjectDirectoryTrust,
  type TrustedDirectoriesStatus,
  trustProjectDirectory,
} from "../../api/trustedDirectories.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { useSession } from "../../session/SessionContext.js";

export function TrustedDirectoriesSection({
  token,
  currentDirectoryPath,
}: {
  readonly token: string | null;
  readonly currentDirectoryPath?: string | null;
}) {
  const { t } = useI18n();
  const session = useSession();

  const [status, setStatus] = useState<TrustedDirectoriesStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [newPath, setNewPath] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const next = await fetchTrustedDirectories({
        ...(currentDirectoryPath ? { path: currentDirectoryPath } : {}),
        token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      if (next === null) {
        setErrorMsg(t("settings.ext.trustedDirs.loadFailed"));
      } else {
        setStatus(next);
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [currentDirectoryPath, session.reportUnauthenticated, t, token]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleTrust = async (targetPath: string): Promise<void> => {
    const clean = targetPath.trim();
    if (!token || clean.length === 0) return;
    setBusyPath(clean);
    setErrorMsg(null);
    setNotice(null);
    try {
      const updated = await trustProjectDirectory({
        path: clean,
        token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      setStatus(updated);
      setNewPath("");
      setNotice(t("settings.ext.trustedDirs.trustedNotice", { path: clean }));
      if (currentDirectoryPath && clean !== currentDirectoryPath) {
        await load();
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyPath(null);
    }
  };

  const handleRevoke = async (targetPath: string): Promise<void> => {
    if (!token) return;
    setBusyPath(targetPath);
    setErrorMsg(null);
    setNotice(null);
    try {
      const updated = await revokeProjectDirectoryTrust({
        path: targetPath,
        token,
        onUnauthenticated: session.reportUnauthenticated,
      });
      setStatus(updated);
      setNotice(
        t("settings.ext.trustedDirs.revokedNotice", { path: targetPath }),
      );
      if (currentDirectoryPath && targetPath !== currentDirectoryPath) {
        await load();
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyPath(null);
    }
  };

  if (!token) return null;

  const trustedRoots = status?.trustedRoots ?? [];
  const currentTrusted =
    status?.trusted === true ||
    (currentDirectoryPath != null &&
      trustedRoots.includes(currentDirectoryPath));

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="m-0 font-sans text-small font-semibold text-foreground">
            {t("settings.ext.trustedDirs.title")}
          </h3>
          <p className="m-0 text-caption text-muted-foreground">
            {t("settings.ext.trustedDirs.desc")}
          </p>
        </div>
        <Button variant="quiet" loading={loading} onClick={() => void load()}>
          {t("settings.ext.common.refresh")}
        </Button>
      </div>

      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}
      {notice !== null ? (
        <div
          role="status"
          className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-caption text-foreground"
        >
          {notice}
        </div>
      ) : null}

      {currentDirectoryPath ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/70 px-3 py-2.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <span className="text-caption font-medium text-foreground">
                {t("settings.ext.trustedDirs.currentProjectLabel")}
              </span>
              <Badge
                data-testid="project-directory-trust-status"
                tone={currentTrusted ? "leaf" : "attention"}
              >
                {currentTrusted
                  ? t("settings.ext.trustedDirs.trustedBadge")
                  : t("settings.ext.trustedDirs.untrustedBadge")}
              </Badge>
            </div>
            <span className="break-all font-mono text-caption text-muted-foreground">
              {currentDirectoryPath}
            </span>
          </div>
          {currentTrusted ? (
            <Button
              variant="secondary"
              loading={busyPath === currentDirectoryPath}
              onClick={() => void handleRevoke(currentDirectoryPath)}
            >
              {t("settings.ext.trustedDirs.revokeAction")}
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={busyPath === currentDirectoryPath}
              onClick={() => void handleTrust(currentDirectoryPath)}
            >
              {t("settings.ext.trustedDirs.trustAction")}
            </Button>
          )}
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Input
          aria-label={t("settings.ext.trustedDirs.addPathLabel")}
          placeholder="/path/to/your/project"
          value={newPath}
          onChange={(e) => setNewPath(e.target.value)}
          className="flex-1 font-mono text-caption"
        />
        <Button
          variant="secondary"
          loading={busyPath !== null && busyPath === newPath.trim()}
          disabled={newPath.trim().length === 0}
          onClick={() => void handleTrust(newPath)}
        >
          {t("settings.ext.trustedDirs.addTrustAction")}
        </Button>
      </div>

      {trustedRoots.length === 0 && !loading ? (
        <p className="m-0 text-caption text-muted-foreground">
          {t("settings.ext.trustedDirs.emptyHint")}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {trustedRoots.map((root) => (
            <li
              key={root}
              className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background/60 px-3 py-1.5 text-caption"
            >
              <span className="break-all font-mono text-foreground">
                {root}
              </span>
              <Button
                variant="quiet"
                loading={busyPath === root}
                onClick={() => void handleRevoke(root)}
              >
                {t("settings.ext.trustedDirs.revokeAction")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
