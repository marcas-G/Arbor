import type {
  WorkspaceFileReadResponse,
  WorkspaceFileTreeEntry,
} from "@arbor/api-contracts";
import { useEffect, useState } from "react";
import {
  buildWorkspaceArchiveUrl,
  buildWorkspaceFileDownloadUrl,
  fetchWorkspaceFileTree,
  readWorkspaceFileApi,
  writeWorkspaceFileApi,
} from "../api/workspaceFilesFinops.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";

export function WorkspaceFileBrowser({
  workspaceId,
  token,
}: {
  readonly workspaceId: string;
  readonly token?: string | null;
}) {
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<ReadonlyArray<WorkspaceFileTreeEntry>>(
    [],
  );
  const [selectedFile, setSelectedFile] =
    useState<WorkspaceFileReadResponse | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchWorkspaceFileTree(
      workspaceId,
      currentPath,
      token,
      controller.signal,
    ).then((res) => {
      setEntries(res?.entries ?? []);
    });
    return () => controller.abort();
  }, [workspaceId, currentPath, token]);

  const openFile = async (relPath: string): Promise<void> => {
    setStatusMessage(null);
    setEditing(false);
    const file = await readWorkspaceFileApi(workspaceId, relPath, token);
    if (file !== null) {
      setSelectedFile(file);
      setDraft(file.encoding === "utf8" ? file.content : "");
    }
  };

  const saveDraft = async (): Promise<void> => {
    if (selectedFile === null) return;
    const ok = await writeWorkspaceFileApi(
      workspaceId,
      selectedFile.path,
      draft,
      token,
    );
    if (ok) {
      setSelectedFile({ ...selectedFile, content: draft });
      setEditing(false);
      setStatusMessage("文件已保存 / File saved.");
    } else {
      setStatusMessage("保存失败 / Save failed.");
    }
  };

  const parentPath = currentPath.includes("/")
    ? currentPath.slice(0, currentPath.lastIndexOf("/"))
    : "";

  return (
    <Card title="工作区文件浏览与下载 / Workspace Files">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-caption">
          <div className="flex items-center gap-2">
            {currentPath.length > 0 ? (
              <Button
                type="button"
                variant="quiet"
                onClick={() => setCurrentPath(parentPath)}
              >
                ↑ 上一级
              </Button>
            ) : null}
            <span className="text-muted-foreground">/{currentPath || "."}</span>
          </div>
          <a
            href={buildWorkspaceArchiveUrl(workspaceId, currentPath)}
            download
            className="rounded border border-solid border-border bg-surface-subtle px-2.5 py-1 text-caption text-foreground no-underline hover:bg-accent"
          >
            打包下载 .tar.gz / Download Archive
          </a>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-[240px_1fr]">
          <div className="max-h-80 overflow-y-auto rounded border border-solid border-border bg-surface-subtle/50 p-1.5">
            {entries.length === 0 ? (
              <p className="m-0 p-2 text-caption text-subtle">目录为空</p>
            ) : (
              entries.map((entry) => (
                <button
                  key={entry.relativePath}
                  type="button"
                  onClick={() =>
                    entry.kind === "directory"
                      ? setCurrentPath(entry.relativePath)
                      : void openFile(entry.relativePath)
                  }
                  className="flex w-full cursor-pointer items-center justify-between gap-1 rounded border-0 bg-transparent px-2 py-1 text-left font-mono text-caption text-foreground hover:bg-accent"
                >
                  <span className="truncate">
                    {entry.kind === "directory" ? "📁 " : "📄 "}
                    {entry.name}
                  </span>
                  {entry.byteSize !== undefined ? (
                    <span className="shrink-0 text-subtle">
                      {entry.byteSize}B
                    </span>
                  ) : null}
                </button>
              ))
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-2 rounded border border-solid border-border bg-card p-2.5">
            {selectedFile === null ? (
              <p className="m-0 text-caption text-muted-foreground">
                选择左侧文件以预览、轻编辑或下载。
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border pb-1.5 font-mono text-caption">
                  <span className="truncate font-semibold text-foreground">
                    {selectedFile.path}
                  </span>
                  <div className="flex items-center gap-2">
                    {selectedFile.encoding === "utf8" ? (
                      editing ? (
                        <>
                          <Button
                            type="button"
                            variant="primary"
                            onClick={() => void saveDraft()}
                          >
                            保存 / Save
                          </Button>
                          <Button
                            type="button"
                            variant="quiet"
                            onClick={() => setEditing(false)}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="quiet"
                          onClick={() => setEditing(true)}
                        >
                          编辑 / Edit
                        </Button>
                      )
                    ) : null}
                    <a
                      href={buildWorkspaceFileDownloadUrl(
                        workspaceId,
                        selectedFile.path,
                      )}
                      download
                      className="rounded border border-solid border-border bg-surface-subtle px-2 py-0.5 text-caption text-foreground no-underline hover:bg-accent"
                    >
                      下载 / Download
                    </a>
                  </div>
                </div>
                {statusMessage !== null ? (
                  <p className="m-0 text-caption text-primary">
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
                    className="max-h-72 max-w-full rounded object-contain"
                  />
                ) : editing ? (
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    rows={14}
                    className="w-full rounded border border-solid border-border bg-surface-subtle p-2 font-mono text-caption text-foreground"
                  />
                ) : (
                  <pre className="m-0 max-h-72 overflow-auto rounded bg-surface-subtle p-2.5 font-mono text-caption text-foreground">
                    <code>{selectedFile.content}</code>
                  </pre>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
