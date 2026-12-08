import type {
  WorkspaceFileReadResponse,
  WorkspaceFileTreeEntry,
} from "@arbor/api-contracts";
import { useEffect, useMemo, useState } from "react";
import {
  buildWorkspaceArchiveUrl,
  buildWorkspaceFileDownloadUrl,
  downloadWorkspaceBinary,
  fetchWorkspaceFileTree,
  readWorkspaceFileApi,
  writeWorkspaceFileApi,
} from "../api/workspaceFilesFinops.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${String(bytes)} B`;
}

export function WorkspaceFileBrowser({
  workspaceId,
  token,
  compact = false,
}: {
  readonly workspaceId: string;
  readonly token?: string | null;
  readonly compact?: boolean | undefined;
}) {
  const { locale, t } = useI18n();
  const [currentPath, setCurrentPath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [entries, setEntries] = useState<ReadonlyArray<WorkspaceFileTreeEntry>>(
    [],
  );
  const [selectedFile, setSelectedFile] =
    useState<WorkspaceFileReadResponse | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [prevWorkspaceId, setPrevWorkspaceId] = useState(workspaceId);
  if (prevWorkspaceId !== workspaceId) {
    setPrevWorkspaceId(workspaceId);
    setCurrentPath("");
    setSelectedFile(null);
    setEditing(false);
    setSaving(false);
    setDraft("");
    setStatusMessage(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    void fetchWorkspaceFileTree(
      workspaceId,
      currentPath,
      token,
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setEntries(res?.entries ?? []);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setEntries([]);
        }
      });
    return () => controller.abort();
  }, [workspaceId, currentPath, token]);

  const visibleEntries = useMemo(() => {
    const filtered = showHidden
      ? entries
      : entries.filter((entry) => !entry.name.startsWith("."));
    return [...filtered].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [entries, showHidden]);

  const hiddenCount = entries.length - visibleEntries.length;

  const openFile = async (relPath: string): Promise<void> => {
    setStatusMessage(null);
    setEditing(false);
    try {
      const file = await readWorkspaceFileApi(workspaceId, relPath, token);
      if (file !== null) {
        setSelectedFile(file);
        setDraft(file.encoding === "utf8" ? file.content : "");
      } else {
        setStatusMessage(
          locale === "en"
            ? "Unable to open file (too large, unsupported, or inaccessible)."
            : "无法读取该文件（可能体积过大、暂不支持预览或无权限）。",
        );
      }
    } catch {
      setStatusMessage(
        locale === "en" ? "Failed to read file." : "读取文件失败，请重试。",
      );
    }
  };

  const saveDraft = async (): Promise<void> => {
    if (selectedFile === null || saving) return;
    setSaving(true);
    try {
      const ok = await writeWorkspaceFileApi(
        workspaceId,
        selectedFile.path,
        draft,
        token,
      );
      if (ok) {
        setSelectedFile({ ...selectedFile, content: draft });
        setEditing(false);
        setStatusMessage(t("studio.filesSaved"));
      } else {
        setStatusMessage(t("studio.filesSaveFailed"));
      }
    } catch {
      setStatusMessage(t("studio.filesSaveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadBinary = async (
    url: string,
    filename: string,
  ): Promise<void> => {
    try {
      const ok = await downloadWorkspaceBinary(url, filename, token);
      if (!ok) {
        setStatusMessage(
          locale === "en" ? "Download failed." : "下载失败，请重试。",
        );
      }
    } catch {
      setStatusMessage(
        locale === "en" ? "Download failed." : "下载失败，请重试。",
      );
    }
  };

  const parentPath = currentPath.includes("/")
    ? currentPath.slice(0, currentPath.lastIndexOf("/"))
    : "";

  const displayPath =
    currentPath.length === 0
      ? t("studio.filesWorkspaceRoot")
      : currentPath.split("/").join(" / ");

  const content = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 pb-2 text-caption">
        <div className="flex min-w-0 items-center gap-1.5">
          {currentPath.length > 0 ? (
            <button
              type="button"
              onClick={() => setCurrentPath(parentPath)}
              className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-surface-subtle px-2 py-0.5 font-sans text-caption text-foreground hover:bg-accent"
            >
              <Icon name="arrow-up" size={12} />
              <span>{t("studio.filesUp")}</span>
            </button>
          ) : null}
          <span className="truncate font-mono text-muted-foreground">
            {displayPath}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {hiddenCount > 0 || showHidden ? (
            <button
              type="button"
              onClick={() => setShowHidden((prev) => !prev)}
              className="cursor-pointer border-0 bg-transparent p-0 font-sans text-caption text-muted-foreground hover:text-foreground"
            >
              {showHidden
                ? t("studio.filesHideHidden")
                : t("studio.filesShowHidden", { count: hiddenCount })}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() =>
              void handleDownloadBinary(
                buildWorkspaceArchiveUrl(workspaceId, currentPath),
                currentPath.length > 0
                  ? `${currentPath.split("/").pop() || "workspace"}.tar.gz`
                  : "workspace-archive.tar.gz",
              )
            }
            className="inline-flex cursor-pointer items-center gap-1 rounded border border-solid border-border/65 bg-card px-2 py-0.5 font-sans text-caption text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Icon name="download" size={11} />
            <span>{t("studio.filesArchive")}</span>
          </button>
        </div>
      </div>

      <div
        className={
          compact
            ? "flex flex-col gap-3"
            : "grid grid-cols-1 gap-3 md:grid-cols-[240px_1fr]"
        }
      >
        <div className="arbor-thin-scroll flex max-h-72 flex-col gap-0.5 overflow-y-auto">
          {visibleEntries.length === 0 ? (
            <p className="m-0 py-3 text-caption text-subtle">
              {entries.length > 0 && !showHidden
                ? t("studio.filesOnlyHiddenHint")
                : t("studio.filesEmptyDir")}
            </p>
          ) : (
            visibleEntries.map((entry) => {
              const isSelected = selectedFile?.path === entry.relativePath;
              return (
                <button
                  key={entry.relativePath}
                  type="button"
                  onClick={() =>
                    entry.kind === "directory"
                      ? setCurrentPath(entry.relativePath)
                      : void openFile(entry.relativePath)
                  }
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border-0 px-2.5 py-1.5 text-left font-sans text-small focus-visible:outline-2 focus-visible:outline-ring",
                    isSelected
                      ? "bg-card font-medium text-foreground shadow-card"
                      : "bg-transparent text-foreground hover:bg-card/70",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon
                      name={entry.kind === "directory" ? "folder" : "file"}
                      size={14}
                      className="shrink-0 text-muted-foreground"
                    />
                    <span className="truncate font-mono text-caption">
                      {entry.name}
                    </span>
                  </span>
                  {entry.byteSize !== undefined && entry.kind === "file" ? (
                    <span className="shrink-0 font-mono text-caption text-subtle tabular-nums">
                      {formatFileSize(entry.byteSize)}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        {selectedFile !== null ? (
          <div className="flex min-w-0 flex-col gap-2 border-0 border-t border-solid border-border/60 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
              <span className="truncate font-mono font-medium text-foreground">
                {selectedFile.path}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    window.dispatchEvent(
                      new CustomEvent("arbor:composer-prefill", {
                        detail: {
                          workspaceId,
                          text: `@${selectedFile.path} `,
                          append: true,
                        },
                      }),
                    );
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-caption font-medium text-primary hover:underline"
                >
                  <Icon name="plus" size={12} />
                  <span>{t("studio.filesInsertIntoChat")}</span>
                </button>
                {selectedFile.encoding === "utf8" ? (
                  editing ? (
                    <>
                      <Button
                        type="button"
                        variant="primary"
                        disabled={saving}
                        onClick={() => void saveDraft()}
                      >
                        {t("studio.filesSave")}
                      </Button>
                      <Button
                        type="button"
                        variant="quiet"
                        disabled={saving}
                        onClick={() => {
                          setEditing(false);
                          setDraft(selectedFile.content);
                        }}
                      >
                        {t("studio.composerCancel")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      variant="quiet"
                      onClick={() => setEditing(true)}
                    >
                      {t("studio.filesEdit")}
                    </Button>
                  )
                ) : null}
                <button
                  type="button"
                  onClick={() =>
                    void handleDownloadBinary(
                      buildWorkspaceFileDownloadUrl(
                        workspaceId,
                        selectedFile.path,
                      ),
                      selectedFile.path.split("/").pop() || "download.bin",
                    )
                  }
                  className="inline-flex cursor-pointer items-center gap-1 rounded border border-solid border-border/60 bg-card px-2 py-0.5 text-caption text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <Icon name="download" size={11} />
                  <span>{t("studio.filesDownload")}</span>
                </button>
              </div>
            </div>
            {statusMessage !== null ? (
              <p className="m-0 text-caption text-primary">{statusMessage}</p>
            ) : null}
            {selectedFile.encoding === "base64" &&
            (selectedFile.mediaType === "image/png" ||
              selectedFile.mediaType === "image/jpeg" ||
              selectedFile.mediaType === "image/webp" ||
              selectedFile.mediaType === "image/gif") &&
            /^[A-Za-z0-9+/=\r\n]+$/u.test(selectedFile.content) ? (
              <img
                src={(() => {
                  const mime =
                    selectedFile.mediaType === "image/jpeg"
                      ? "image/jpeg"
                      : selectedFile.mediaType === "image/webp"
                        ? "image/webp"
                        : selectedFile.mediaType === "image/gif"
                          ? "image/gif"
                          : "image/png";
                  return `data:${mime};base64,${selectedFile.content.replace(/[^A-Za-z0-9+/=]/gu, "")}`;
                })()}
                alt={selectedFile.path}
                className="max-h-72 max-w-full rounded-md object-contain"
              />
            ) : selectedFile.encoding === "base64" ? (
              <p className="m-0 rounded-lg bg-card p-3 text-caption text-muted-foreground">
                {locale === "en"
                  ? `Binary file (${selectedFile.mediaType}). Use Download to view this file.`
                  : `二进制文件（${selectedFile.mediaType}），不支持直接文本预览，请点击右上角“下载”。`}
              </p>
            ) : editing ? (
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={12}
                className="w-full rounded-md border border-solid border-border/75 bg-card p-2.5 font-mono text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              />
            ) : (
              <pre className="m-0 max-h-64 overflow-auto rounded-lg bg-card p-3 font-mono text-caption text-foreground">
                <code>{selectedFile.content}</code>
              </pre>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );

  if (compact) {
    return content;
  }

  return <Card title={t("studio.filesCardTitle")}>{content}</Card>;
}
