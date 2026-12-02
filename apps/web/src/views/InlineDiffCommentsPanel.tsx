import type { InlineDiffComment } from "@arbor/api-contracts";
import { useState } from "react";
import { Button } from "../components/Button.js";

export function InlineDiffCommentsPanel({
  filePaths,
  onDispatchGuidance,
}: {
  readonly filePaths: ReadonlyArray<string>;
  readonly onDispatchGuidance?: (formattedGuidance: string) => void;
}) {
  const [selectedPath, setSelectedPath] = useState(filePaths[0] ?? "");
  const [lineNumber, setLineNumber] = useState("1");
  const [commentText, setCommentText] = useState("");
  const [comments, setComments] = useState<ReadonlyArray<InlineDiffComment>>(
    [],
  );
  const [copied, setCopied] = useState(false);

  const effectivePath = selectedPath || filePaths[0] || "";

  const addComment = (): void => {
    const trimmed = commentText.trim();
    const parsedLine = Number.parseInt(lineNumber, 10);
    if (trimmed.length === 0 || effectivePath.length === 0) return;
    setComments((prev) => [
      ...prev,
      {
        id: `${effectivePath}:${parsedLine || 1}:${Date.now()}`,
        filePath: effectivePath,
        lineNumber:
          Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine : 1,
        text: trimmed,
      },
    ]);
    setCommentText("");
  };

  const formattedGuidance = comments
    .map((c) => `- ${c.filePath}#L${c.lineNumber}: ${c.text}`)
    .join("\n");

  const handleCopy = async (): Promise<void> => {
    if (formattedGuidance.length === 0) return;
    if (onDispatchGuidance !== undefined) {
      onDispatchGuidance(formattedGuidance);
    }
    try {
      await navigator.clipboard?.writeText(formattedGuidance);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard unavailability in headless environments
    }
  };

  if (filePaths.length === 0) return null;

  return (
    <section
      aria-label="Inline Diff Review Comments"
      className="mt-3 flex flex-col gap-2 rounded-md border border-solid border-border bg-surface-subtle/50 p-3 text-caption"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-foreground">
          行级评审批注 / Inline Diff Review Comments ({comments.length})
        </strong>
        {comments.length > 0 ? (
          <Button
            type="button"
            variant="primary"
            onClick={() => void handleCopy()}
          >
            {copied
              ? "已复制纠偏清单 / Copied"
              : "汇总为纠偏意见 / Export Review Guidance"}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="File path"
          value={effectivePath}
          onChange={(e) => setSelectedPath(e.target.value)}
          className="rounded border border-solid border-border bg-card px-2 py-1 font-mono text-caption text-foreground"
        >
          {filePaths.map((fp) => (
            <option key={fp} value={fp}>
              {fp}
            </option>
          ))}
        </select>
        <input
          type="number"
          min={1}
          aria-label="Line number"
          value={lineNumber}
          onChange={(e) => setLineNumber(e.target.value)}
          className="w-20 rounded border border-solid border-border bg-card px-2 py-1 font-mono text-caption text-foreground"
        />
        <input
          type="text"
          placeholder="输入行级修改意见 / Add line comment..."
          value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
          className="min-w-48 flex-1 rounded border border-solid border-border bg-card px-2 py-1 text-caption text-foreground"
        />
        <Button type="button" variant="quiet" onClick={addComment}>
          添加批注 / Add
        </Button>
      </div>

      {comments.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {comments.map((item) => (
            <li
              key={item.id}
              className="flex items-center justify-between gap-2 rounded border border-solid border-border/70 bg-card px-2.5 py-1"
            >
              <span className="font-mono text-foreground">
                <strong>
                  {item.filePath}:L{item.lineNumber}
                </strong>{" "}
                — {item.text}
              </span>
              <button
                type="button"
                onClick={() =>
                  setComments((prev) => prev.filter((c) => c.id !== item.id))
                }
                className="cursor-pointer border-0 bg-transparent text-caption text-subtle hover:text-destructive"
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
