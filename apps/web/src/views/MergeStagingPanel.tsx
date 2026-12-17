import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useState } from "react";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { MonoText } from "../components/MonoText.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { SessionContext } from "../session/SessionContext.js";

interface StagedFileItem {
  readonly path: string;
  readonly hasConflictMarkers: boolean;
}

interface MergeStagingResponse {
  readonly staged: boolean;
  readonly stagingRoot?: string;
  readonly files: ReadonlyArray<StagedFileItem>;
  readonly unresolvedPaths: ReadonlyArray<string>;
}

const buildMergeStagingUrl = (workspaceId: string, action?: string): string => {
  const parts = [encodeURIComponent(workspaceId), "merge-staging"];
  if (action !== undefined) parts.push(action);
  return `/api/v1/workspaces/${parts.join("/")}`;
};
export function MergeStagingPanel({
  workspaceId,
}: {
  readonly workspaceId: string | undefined;
}) {
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const { t } = useI18n();
  const [state, setState] = useState<MergeStagingResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (session?.token) {
      headers.Authorization = `Bearer ${session.token}`;
    }
    return headers;
  }, [session?.token]);

  const refresh = useCallback(async () => {
    if (!workspaceId || !session) return;
    try {
      const res = await fetch(buildMergeStagingUrl(workspaceId), {
        headers: authHeaders(),
      });
      if (!res.ok) return;
      const body = (await res.json()) as MergeStagingResponse;
      setState(body);
    } catch {
      // Non-fatal UI poll failure.
    }
  }, [authHeaders, session, workspaceId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!workspaceId || !session || !state?.staged) {
    return null;
  }

  const handlePromote = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(buildMergeStagingUrl(workspaceId, "promote"), {
        method: "POST",
        headers: authHeaders(),
      });
      const body = (await res.json()) as {
        readonly promoted?: boolean;
        readonly reason?: string;
      };
      if (res.ok && body.promoted) {
        setNotice(t("studio.mergeStagingPromotedNotice"));
        void queryClient?.invalidateQueries({ queryKey: ["workspace-diff"] });
        void queryClient?.invalidateQueries({ queryKey: ["view"] });
        await refresh();
      } else {
        setNotice(body.reason ?? t("studio.mergeStagingPromoteRejected"));
      }
    } catch {
      setNotice(t("studio.mergeStagingPromoteRejected"));
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(buildMergeStagingUrl(workspaceId, "discard"), {
        method: "POST",
        headers: authHeaders(),
      });
      if (res.ok) {
        setState({ staged: false, files: [], unresolvedPaths: [] });
        void queryClient?.invalidateQueries({ queryKey: ["workspace-diff"] });
      } else {
        setNotice(t("studio.mergeStagingPromoteRejected"));
      }
    } catch {
      setNotice(t("studio.mergeStagingPromoteRejected"));
    } finally {
      setBusy(false);
    }
  };

  const hasUnresolved = state.unresolvedPaths.length > 0;

  return (
    <div
      data-testid="merge-staging-panel"
      className="flex flex-col gap-ui-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-ui-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-ui-2">
        <div className="flex items-center gap-ui-2">
          <Badge tone={hasUnresolved ? "attention" : "leaf"}>
            {t("studio.mergeStagingBadge")}
          </Badge>
          <span className="text-xs text-muted-foreground">
            {hasUnresolved
              ? t("studio.mergeStagingUnresolvedCount", {
                  count: state.unresolvedPaths.length,
                })
              : t("studio.mergeStagingAllResolved")}
          </span>
        </div>
        <div className="flex items-center gap-ui-2">
          <Button
            variant="primary"
            disabled={busy || hasUnresolved}
            onClick={() => void handlePromote()}
          >
            {t("studio.mergeStagingPromote")}
          </Button>
          <Button
            variant="quiet"
            disabled={busy}
            onClick={() => void handleDiscard()}
          >
            {t("studio.mergeStagingDiscard")}
          </Button>
        </div>
      </div>

      <ul className="flex flex-col gap-1 text-xs">
        {state.files.map((file) => (
          <li
            key={file.path}
            className="flex items-center justify-between gap-ui-2"
          >
            <MonoText>{file.path}</MonoText>
            <Badge tone={file.hasConflictMarkers ? "danger" : "leaf"}>
              {file.hasConflictMarkers
                ? t("studio.mergeStagingFileUnresolved")
                : t("studio.mergeStagingFileReady")}
            </Badge>
          </li>
        ))}
      </ul>

      {notice !== null && (
        <p className="text-xs text-muted-foreground" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
