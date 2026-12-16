import type {
  WorkspaceCodeIntelligenceDto,
  WorkspaceFileReadResponse,
  WorkspaceFileTreeResponse,
} from "@arbor/api-contracts";
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useContext, useMemo, useState } from "react";
import { fetchWorkspaceCodeIntelligence } from "../api/mcpHooksTerminal.js";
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
import { SegmentedControl } from "../components/SegmentedControl.js";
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

export interface WorkspaceFileBrowserProps {
  readonly workspaceId: string;
  readonly token?: string | null;
  readonly compact?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly isChildWorkspace?: boolean | undefined;
}

function WorkspaceFileBrowserInner({
  workspaceId,
  token,
  compact = false,
  disabled = false,
  isChildWorkspace = false,
}: WorkspaceFileBrowserProps) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const [subTab, setSubTab] = useState<"browse" | "symbols">("browse");
  const [currentPath, setCurrentPath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [nameFilter, setNameFilter] = useState("");
  const [selectedFile, setSelectedFile] =
    useState<WorkspaceFileReadResponse | null>(null);
  const [wrapLines, setWrapLines] = useState(true);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [symbolQuery, setSymbolQuery] = useState("");
  const [codeIntel, setCodeIntel] =
    useState<WorkspaceCodeIntelligenceDto | null>(null);
  const [symbolsLoading, setSymbolsLoading] = useState(false);

  const [prevWorkspaceId, setPrevWorkspaceId] = useState(workspaceId);
  if (prevWorkspaceId !== workspaceId) {
    setPrevWorkspaceId(workspaceId);
    setCurrentPath("");
    setNameFilter("");
    setSelectedFile(null);
    setEditing(false);
    setSaving(false);
    setDraft("");
    setStatusMessage(null);
    setCodeIntel(null);
    setSymbolQuery("");
  }

  const treeQuery = useQuery<WorkspaceFileTreeResponse>({
    queryKey: ["workspace-file-tree", workspaceId, currentPath],
    enabled: subTab === "browse",
    staleTime: 10_000,
    queryFn: async ({ signal }) => {
      const res = await fetchWorkspaceFileTree(
        workspaceId,
        currentPath,
        token,
        signal,
      );
      if (res === null) {
        throw new Error("workspace-files/load-failed");
      }
      return res;
    },
  });

  const entries = treeQuery.data?.entries ?? [];

  const visibleEntries = useMemo(() => {
    const query = nameFilter.trim().toLocaleLowerCase();
    const filtered = entries.filter((entry) => {
      if (!showHidden && entry.name.startsWith(".")) return false;
      if (query.length > 0 && !entry.name.toLocaleLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [entries, nameFilter, showHidden]);

  const hiddenCount = entries.filter((e) => e.name.startsWith(".")).length;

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

  const editBlockedByTruncation = selectedFile?.truncated === true;
  const canEditSelectedFile =
    selectedFile !== null &&
    selectedFile.encoding === "utf8" &&
    !disabled &&
    !editBlockedByTruncation;

  const saveDraft = async (): Promise<void> => {
    if (selectedFile === null || saving || !canEditSelectedFile) return;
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
        void queryClient.invalidateQueries({
          queryKey: ["workspace-diff", workspaceId],
        });
        void queryClient.invalidateQueries({
          queryKey: ["workspace-verify", workspaceId],
        });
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

  const handleDownloadArchive = async (): Promise<void> => {
    const url = buildWorkspaceArchiveUrl(workspaceId, currentPath);
    const filename =
      currentPath.length > 0
        ? `${currentPath.split("/").pop() || "workspace"}.tar.gz`
        : "workspace-archive.tar.gz";
    try {
      const response = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) {
        setStatusMessage(
          locale === "en" ? "Download failed." : "下载失败，请重试。",
        );
        return;
      }
      const truncatedHeader = response.headers.get("x-arbor-archive-truncated");
      const includedHeader = response.headers.get(
        "x-arbor-archive-included-files",
      );
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = filename;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      if (truncatedHeader === "true") {
        const count = Number(includedHeader ?? "0");
        setStatusMessage(
          t("studio.filesArchiveTruncatedNotice", {
            count: Number.isFinite(count) ? count : 0,
          }),
        );
      }
    } catch {
      setStatusMessage(
        locale === "en" ? "Download failed." : "下载失败，请重试。",
      );
    }
  };

  const refreshSymbols = async (): Promise<void> => {
    setSymbolsLoading(true);
    try {
      setCodeIntel(
        await fetchWorkspaceCodeIntelligence(workspaceId, symbolQuery, token),
      );
    } finally {
      setSymbolsLoading(false);
    }
  };

  const parentPath = currentPath.includes("/")
    ? currentPath.slice(0, currentPath.lastIndexOf("/"))
    : "";

  const rootLabel = isChildWorkspace
    ? t("studio.filesIsolatedRoot")
    : t("studio.filesWorkspaceRoot");

  const displayPath =
    currentPath.length === 0 ? rootLabel : currentPath.split("/").join(" / ");

  const content = (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<"browse" | "symbols">
          ariaLabel={t("studio.filesCardTitle")}
          size="sm"
          value={subTab}
          onChange={(next) => {
            setSubTab(next);
            if (next === "symbols" && codeIntel === null) {
              void refreshSymbols();
            }
          }}
          options={[
            { value: "browse", label: t("studio.filesTabBrowse") },
            { value: "symbols", label: t("studio.filesTabSymbols") },
          ]}
        />
        {subTab === "browse" ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void treeQuery.refetch()}
              title={t("studio.filesRefresh")}
              aria-label={t("studio.filesRefresh")}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-solid border-border/65 bg-card px-2 py-0.5 font-sans text-caption text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon
                name="refresh"
                size={11}
                className={
                  treeQuery.isFetching ? "motion-safe:animate-spin" : ""
                }
              />
              <span>{t("studio.filesRefresh")}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleDownloadArchive()}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-solid border-border/65 bg-card px-2 py-0.5 font-sans text-caption text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="download" size={11} />
              <span>{t("studio.filesArchive")}</span>
            </button>
          </div>
        ) : null}
      </div>

      {subTab === "symbols" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 text-caption">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label={t("studio.termFilterSymbolsPlaceholder")}
              placeholder={t("studio.termFilterSymbolsPlaceholder")}
              value={symbolQuery}
              onChange={(e) => setSymbolQuery(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void refreshSymbols();
                }
              }}
              className="min-w-0 flex-1 rounded-lg border border-solid border-border/80 bg-card px-2.5 py-1.5 text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
            <Button
              type="button"
              variant="secondary"
              disabled={symbolsLoading}
              onClick={() => void refreshSymbols()}
            >
              {t("studio.termScan")}
            </Button>
          </div>
          {symbolsLoading && codeIntel === null ? (
            <p className="m-0 py-2 text-caption text-muted-foreground">
              {t("views.loading")}
            </p>
          ) : codeIntel !== null ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <span className="text-muted-foreground">
                {t("studio.termIndexedStats", {
                  files: codeIntel.fileCount,
                  symbols: codeIntel.symbolCount,
                  diagnostics: codeIntel.diagnostics.length,
                })}
              </span>
              {codeIntel.symbols.length > 0 ? (
                <div
                  className="arbor-thin-scroll flex min-h-40 flex-1 flex-col gap-2 overflow-y-auto rounded-lg border border-solid border-border/65 bg-card p-2.5"
                  data-testid="code-intel-symbol-list"
                >
                  {[
                    ...codeIntel.symbols
                      .reduce((groups, sym) => {
                        const existing = groups.get(sym.path) ?? [];
                        existing.push(sym);
                        groups.set(sym.path, existing);
                        return groups;
                      }, new Map<
                        string,
                        Array<(typeof codeIntel.symbols)[number]>
                      >())
                      .entries(),
                  ].map(([filePath, fileSymbols]) => (
                    <div key={filePath} className="flex flex-col gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setSubTab("browse");
                          void openFile(filePath);
                        }}
                        className="flex cursor-pointer items-center gap-1.5 rounded border-0 bg-surface-subtle/75 px-2 py-1 text-left font-mono text-caption font-medium text-foreground hover:bg-accent"
                      >
                        <Icon
                          name="file"
                          size={12}
                          className="shrink-0 text-muted-foreground"
                        />
                        <span className="truncate">{filePath}</span>
                      </button>
                      <div className="flex flex-col gap-0.5 pl-3">
                        {fileSymbols.map((sym) => (
                          <button
                            key={`${sym.path}:${sym.line}:${sym.name}`}
                            type="button"
                            onClick={() => {
                              setSubTab("browse");
                              void openFile(sym.path);
                            }}
                            className="flex cursor-pointer items-center justify-between gap-2 rounded border-0 bg-transparent px-2 py-0.5 text-left font-mono text-caption text-foreground hover:bg-surface-subtle"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="shrink-0 rounded-xs bg-surface-subtle px-1 py-0 text-caption text-muted-foreground">
                                {sym.kind}
                              </span>
                              <span className="truncate font-medium">
                                {sym.name}
                              </span>
                            </span>
                            <span className="shrink-0 text-subtle tabular-nums">
                              L{sym.line}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <pre className="arbor-thin-scroll m-0 min-h-40 flex-1 overflow-auto rounded-lg bg-card p-3 font-mono text-caption whitespace-pre-wrap text-foreground">
                  {codeIntel.repoMapMarkdown ||
                    t("studio.termNoMatchingSymbols")}
                </pre>
              )}
            </div>
          ) : null}
        </div>
      ) : (
        <>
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
              <span
                className="truncate font-mono text-muted-foreground"
                title={displayPath}
              >
                {displayPath}
              </span>
            </div>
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
          </div>

          <input
            type="search"
            aria-label={t("studio.filesFilterPlaceholder")}
            placeholder={t("studio.filesFilterPlaceholder")}
            value={nameFilter}
            onChange={(e) => setNameFilter(e.target.value)}
            className="w-full min-w-0 rounded-md border border-solid border-border/70 bg-card px-2.5 py-1 font-sans text-caption text-foreground placeholder:text-subtle focus-visible:outline-2 focus-visible:outline-ring"
          />

          {statusMessage !== null && selectedFile === null ? (
            <p role="status" className="m-0 text-caption text-primary">
              {statusMessage}
            </p>
          ) : null}

          <div
            className={cn(
              "min-h-0 flex-1",
              compact
                ? "flex flex-col gap-3"
                : selectedFile !== null
                  ? "grid grid-cols-1 gap-3 md:grid-cols-[240px_1fr]"
                  : "flex flex-col gap-2",
            )}
          >
            <div
              className={cn(
                "arbor-thin-scroll flex flex-col gap-0.5 overflow-y-auto",
                selectedFile !== null && compact
                  ? "max-h-48 shrink-0"
                  : "min-h-0 flex-1",
              )}
            >
              {treeQuery.isPending ? (
                <p
                  role="status"
                  className="m-0 py-3 text-caption text-muted-foreground"
                >
                  {t("views.loading")}
                </p>
              ) : treeQuery.isError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-solid border-destructive/35 bg-surface-subtle p-2.5 text-caption text-destructive"
                >
                  <span>{t("studio.filesLoadError")}</span>
                  <Button
                    type="button"
                    variant="quiet"
                    className="min-h-6 h-6 px-2 py-0 text-caption"
                    onClick={() => void treeQuery.refetch()}
                  >
                    {t("studio.responseRetry")}
                  </Button>
                </div>
              ) : visibleEntries.length === 0 ? (
                <p className="m-0 py-3 text-caption text-subtle">
                  {entries.length > 0 && !showHidden && nameFilter.trim() === ""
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
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 border-0 border-t border-solid border-border/60 pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
                  <span
                    className="truncate font-mono font-medium text-foreground"
                    title={selectedFile.path}
                  >
                    {selectedFile.path}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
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
                    {selectedFile.encoding === "utf8" && !editing ? (
                      <button
                        type="button"
                        aria-pressed={wrapLines}
                        title={
                          wrapLines
                            ? t("studio.codeUnwrap")
                            : t("studio.codeWrap")
                        }
                        aria-label={
                          wrapLines
                            ? t("studio.codeUnwrap")
                            : t("studio.codeWrap")
                        }
                        onClick={() => setWrapLines((prev) => !prev)}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1 rounded border border-solid px-1.5 py-0.5 text-caption focus-visible:outline-2 focus-visible:outline-ring",
                          wrapLines
                            ? "border-primary/40 bg-accent text-accent-foreground"
                            : "border-border/60 bg-card text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <Icon name="wrap" size={11} />
                      </button>
                    ) : null}
                    {selectedFile.encoding === "utf8" ? (
                      editing ? (
                        <>
                          <Button
                            type="button"
                            variant="primary"
                            disabled={saving || !canEditSelectedFile}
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
                          disabled={!canEditSelectedFile}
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
                    <button
                      type="button"
                      title={t("studio.filesClosePreview")}
                      aria-label={t("studio.filesClosePreview")}
                      onClick={() => {
                        setSelectedFile(null);
                        setEditing(false);
                        setStatusMessage(null);
                      }}
                      className="grid size-6 cursor-pointer place-items-center rounded border-0 bg-transparent text-subtle hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                </div>

                {editBlockedByTruncation ? (
                  <p
                    role="status"
                    data-testid="file-truncated-readonly-notice"
                    className="m-0 rounded-sm border border-solid border-attention/35 bg-[color-mix(in_srgb,var(--arbor-attention)_8%,var(--arbor-surface))] px-2.5 py-1.5 text-caption text-foreground"
                  >
                    {t("studio.filesTruncatedReadOnlyNotice")}
                  </p>
                ) : disabled ? (
                  <p
                    role="status"
                    className="m-0 rounded-sm border border-solid border-border/60 bg-surface-subtle px-2.5 py-1.5 text-caption text-muted-foreground"
                  >
                    {t("studio.filesRetiredReadOnlyNotice")}
                  </p>
                ) : null}

                {statusMessage !== null ? (
                  <p role="status" className="m-0 text-caption text-primary">
                    {statusMessage}
                  </p>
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
                    rows={14}
                    className="min-h-48 w-full flex-1 rounded-md border border-solid border-border/75 bg-card p-2.5 font-mono text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  />
                ) : (
                  <pre
                    className={cn(
                      "arbor-thin-scroll m-0 min-h-40 flex-1 overflow-auto rounded-lg bg-card p-3 font-mono text-caption text-foreground",
                      wrapLines
                        ? "whitespace-pre-wrap break-words"
                        : "whitespace-pre",
                    )}
                  >
                    <code>{selectedFile.content}</code>
                  </pre>
                )}
              </div>
            ) : null}
          </div>
        </>
      )}
    </div>
  );

  if (compact) {
    return content;
  }

  return <Card title={t("studio.filesCardTitle")}>{content}</Card>;
}

export function WorkspaceFileBrowser(props: WorkspaceFileBrowserProps) {
  const existingClient = useContext(QueryClientContext);
  const [fallbackClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );

  if (existingClient !== undefined) {
    return <WorkspaceFileBrowserInner {...props} />;
  }
  return (
    <QueryClientProvider client={fallbackClient}>
      <WorkspaceFileBrowserInner {...props} />
    </QueryClientProvider>
  );
}
