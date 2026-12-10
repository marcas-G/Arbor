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
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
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
        setNotice(
          isZh
            ? "已将解决后的合并结果晋升到父工作区。"
            : "Promoted resolved merge changes to the parent workspace.",
        );
        await refresh();
      } else {
        setNotice(
          body.reason ??
            (isZh
              ? "仍存在未解决的冲突标记，已拒绝晋升。"
              : "Unresolved conflict markers remain; promotion rejected."),
        );
      }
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
      }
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
            {isZh ? "隔离合并暂存区" : "Isolated Merge Staging"}
          </Badge>
          <span className="text-xs text-muted-foreground">
            {hasUnresolved
              ? isZh
                ? `尚有 ${state.unresolvedPaths.length} 个文件包含未解决冲突标记`
                : `${state.unresolvedPaths.length} file(s) still contain conflict markers`
              : isZh
                ? "所有冲突标记已清除，可晋升至父工作区"
                : "All conflict markers cleared; ready to promote"}
          </span>
        </div>
        <div className="flex items-center gap-ui-2">
          <Button
            variant="primary"
            disabled={busy || hasUnresolved}
            onClick={() => void handlePromote()}
          >
            {isZh ? "晋升至父工作区" : "Promote to Parent"}
          </Button>
          <Button
            variant="quiet"
            disabled={busy}
            onClick={() => void handleDiscard()}
          >
            {isZh ? "丢弃暂存" : "Discard Staging"}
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
                ? isZh
                  ? "未解决冲突"
                  : "Unresolved"
                : isZh
                  ? "就绪"
                  : "Ready"}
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
