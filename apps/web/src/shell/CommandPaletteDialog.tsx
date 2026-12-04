import type { GlobalSearchHitDto } from "@arbor/api-contracts";
import { useEffect, useState } from "react";
import { queryGlobalSearchApi } from "../api/batch4Platform.js";
import { navigate } from "../api/router.js";
import { Icon } from "../components/Icon.js";
import {
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../components/ui/dialog.js";
import { useI18n } from "../i18n/I18nProvider.js";

export function CommandPaletteDialog({
  projectId,
  token,
}: {
  readonly projectId: string | null;
  readonly token: string | null;
}) {
  const { t } = useI18n();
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
        <DialogOverlay className="arbor-scrim fixed inset-0 z-50 backdrop-blur-xs" />
        <DialogContent
          aria-describedby={undefined}
          className="fixed left-1/2 top-24 z-50 w-[92vw] max-w-xl -translate-x-1/2 rounded-xl border border-solid border-border/75 bg-popover p-4 shadow-float"
        >
          <DialogTitle className="m-0 mb-3 text-title font-semibold text-foreground">
            {t("studio.cmdSearchTitle")}
          </DialogTitle>
          <div className="flex flex-col gap-3 text-caption">
            <div className="flex items-center gap-2 rounded-lg border border-solid border-border/80 bg-surface-subtle px-3 py-2">
              <Icon
                name="command"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <input
                type="text"
                aria-label="Global command search"
                placeholder={t("studio.cmdSearchPlaceholder")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="min-w-0 flex-1 border-0 bg-transparent text-small text-foreground focus-visible:outline-none"
              />
            </div>
            {projectId !== null ? (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => jumpTo("workbench")}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-solid border-border/75 bg-card px-2.5 py-1 text-foreground hover:bg-accent"
                >
                  <Icon name="workbench" size={12} />
                  <span>{t("shell.nav.workbench")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => jumpTo("tree")}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-solid border-border/75 bg-card px-2.5 py-1 text-foreground hover:bg-accent"
                >
                  <Icon name="tree" size={12} />
                  <span>{t("shell.nav.tree")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => jumpTo("usage")}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-solid border-border/75 bg-card px-2.5 py-1 text-foreground hover:bg-accent"
                >
                  <Icon name="usage" size={12} />
                  <span>{t("shell.nav.usage")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => jumpTo("settings")}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-solid border-border/75 bg-card px-2.5 py-1 text-foreground hover:bg-accent"
                >
                  <Icon name="settings" size={12} />
                  <span>{t("shell.nav.settings")}</span>
                </button>
              </div>
            ) : null}
            {searching ? (
              <span className="text-muted-foreground">
                {t("studio.cmdSearching")}
              </span>
            ) : hits.length > 0 ? (
              <ul className="m-0 flex max-h-60 list-none flex-col gap-1 overflow-auto p-0">
                {hits.map((hit) => (
                  <li key={`${hit.kind}:${hit.id}`}>
                    <button
                      type="button"
                      onClick={() => openHit(hit)}
                      className="flex w-full cursor-pointer flex-col items-start rounded-lg border border-solid border-border/70 bg-surface-subtle px-3 py-2 text-left text-foreground hover:bg-accent"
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
              <span className="text-muted-foreground">
                {t("studio.cmdNoResults")}
              </span>
            ) : null}
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
