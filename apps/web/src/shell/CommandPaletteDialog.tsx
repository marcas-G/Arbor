import type { GlobalSearchHitDto } from "@arbor/api-contracts";
import { useEffect, useState } from "react";
import { queryGlobalSearchApi } from "../api/batch4Platform.js";
import { navigate } from "../api/router.js";
import {
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../components/ui/dialog.js";

export function CommandPaletteDialog({
  projectId,
  token,
}: {
  readonly projectId: string | null;
  readonly token: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ReadonlyArray<GlobalSearchHitDto>>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!open || query.trim().length === 0) {
      setHits([]);
      return;
    }
    let active = true;
    setSearching(true);
    void queryGlobalSearchApi(query, projectId ?? undefined, token)
      .then((res) => {
        if (active) setHits(res.hits);
      })
      .finally(() => {
        if (active) setSearching(false);
      });
    return () => {
      active = false;
    };
  }, [open, query, projectId, token]);

  const jumpTo = (
    name: "workbench" | "tree" | "attention" | "queue" | "usage" | "settings",
  ): void => {
    if (projectId === null) return;
    navigate({ name, projectId });
    setOpen(false);
  };

  const openHit = (hit: GlobalSearchHitDto): void => {
    if (hit.kind === "work" && hit.workspaceId !== undefined) {
      navigate({
        name: "work",
        projectId: hit.projectId,
        workspaceId: hit.workspaceId,
        workId: hit.id,
      });
    } else if (hit.workspaceId !== undefined) {
      navigate({
        name: "workspace",
        projectId: hit.projectId,
        workspaceId: hit.workspaceId,
        tab: "conversation",
      });
    } else {
      navigate({ name: "workbench", projectId: hit.projectId });
    }
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPortal>
        <DialogOverlay className="fixed inset-0 z-50 bg-overlay/50" />
        <DialogContent className="fixed left-1/2 top-24 z-50 w-[92vw] max-w-xl -translate-x-1/2 rounded-md border border-solid border-border bg-card p-4 shadow-lg">
          <DialogTitle className="m-0 mb-3 text-title font-semibold text-foreground">
            命令面板与全局搜索 / Command Palette (Ctrl/Cmd + K)
          </DialogTitle>
          <div className="flex flex-col gap-3 text-caption">
            <input
              type="text"
              aria-label="Global command search"
              placeholder="搜索项目、工作区、Work、消息，或快速跳转…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded border border-solid border-border bg-surface-subtle px-3 py-2 text-foreground"
            />
            {projectId !== null ? (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => jumpTo("workbench")}
                  className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-1 text-foreground hover:bg-accent"
                >
                  工作台 / Workbench
                </button>
                <button
                  type="button"
                  onClick={() => jumpTo("tree")}
                  className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-1 text-foreground hover:bg-accent"
                >
                  组织树 / Tree
                </button>
                <button
                  type="button"
                  onClick={() => jumpTo("usage")}
                  className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-1 text-foreground hover:bg-accent"
                >
                  用量 / Usage
                </button>
                <button
                  type="button"
                  onClick={() => jumpTo("settings")}
                  className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-1 text-foreground hover:bg-accent"
                >
                  设置 / Settings
                </button>
              </div>
            ) : null}
            {searching ? (
              <span className="text-muted-foreground">搜索中…</span>
            ) : hits.length > 0 ? (
              <ul className="m-0 flex max-h-60 list-none flex-col gap-1 overflow-auto p-0">
                {hits.map((hit) => (
                  <li key={`${hit.kind}:${hit.id}`}>
                    <button
                      type="button"
                      onClick={() => openHit(hit)}
                      className="flex w-full cursor-pointer flex-col items-start rounded border border-solid border-border bg-surface-subtle px-2.5 py-1.5 text-left text-foreground hover:bg-accent"
                    >
                      <span className="font-semibold">
                        [{hit.kind}] {hit.title}
                      </span>
                      <span className="text-muted-foreground">
                        {hit.snippet}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : query.trim().length > 0 ? (
              <span className="text-muted-foreground">未找到匹配结果。</span>
            ) : null}
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
