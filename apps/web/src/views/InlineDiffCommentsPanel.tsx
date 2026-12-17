import type { InlineDiffComment } from "@arbor/api-contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { Select } from "../components/ui/select.js";
import { useI18n } from "../i18n/I18nProvider.js";

export interface DiffCommentTarget {
  readonly filePath: string;
  readonly lineNumber: number;
  readonly nonce: number;
}

export function InlineDiffCommentsPanel({
  filePaths,
  selectedTarget,
  onDispatchGuidance,
  canSendToChat = false,
  sendingToChat = false,
  sentNotice,
  sendFeedback,
  onSendToChat,
}: {
  readonly filePaths: ReadonlyArray<string>;
  readonly selectedTarget?: DiffCommentTarget | null | undefined;
  readonly onDispatchGuidance?: (formattedGuidance: string) => void;
  readonly canSendToChat?: boolean | undefined;
  readonly sendingToChat?: boolean | undefined;
  readonly sentNotice?: string | null | undefined;
  readonly sendFeedback?: ReactNode | undefined;
  readonly onSendToChat?:
    | ((formattedGuidance: string) => Promise<boolean> | boolean | undefined)
    | undefined;
}) {
  const { t } = useI18n();
  const [selectedPath, setSelectedPath] = useState(filePaths[0] ?? "");
  const [lineNumber, setLineNumber] = useState("1");
  const [commentText, setCommentText] = useState("");
  const [comments, setComments] = useState<ReadonlyArray<InlineDiffComment>>(
    [],
  );
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commentInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (selectedTarget == null) return;
    setSelectedPath(selectedTarget.filePath);
    setLineNumber(String(Math.max(1, selectedTarget.lineNumber)));
    commentInputRef.current?.focus();
  }, [selectedTarget]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  const effectivePath = filePaths.includes(selectedPath)
    ? selectedPath
    : (filePaths[0] ?? "");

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
    setCopyFailed(false);
    try {
      if (navigator.clipboard?.writeText === undefined) {
        setCopyFailed(true);
        return;
      }
      await navigator.clipboard.writeText(formattedGuidance);
      setCopied(true);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  const handleSendToChat = async (): Promise<void> => {
    if (formattedGuidance.length === 0 || onSendToChat === undefined) return;
    const ok = await onSendToChat(formattedGuidance);
    if (ok === true) {
      setComments([]);
    }
  };

  if (filePaths.length === 0) return null;

  return (
    <section
      aria-label="Inline Diff Review Comments"
      className="flex flex-col gap-2.5 border-0 border-t border-solid border-border/60 pt-3 text-caption"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-sans text-caption font-semibold text-foreground">
          {t("studio.diffCommentsTitle", { count: comments.length })}
        </strong>
        {comments.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {canSendToChat && onSendToChat !== undefined ? (
              <Button
                type="button"
                variant="primary"
                disabled={sendingToChat}
                onClick={() => void handleSendToChat()}
              >
                <Icon name="send" size={12} />
                <span>
                  {sendingToChat
                    ? t("studio.diffCommentsSendingToChat")
                    : t("studio.diffCommentsSendToChat")}
                </span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant={
                canSendToChat && onSendToChat !== undefined
                  ? "quiet"
                  : "primary"
              }
              onClick={() => void handleCopy()}
            >
              <Icon name={copied ? "check" : "copy"} size={12} />
              <span>
                {copied
                  ? t("studio.diffCommentsCopied")
                  : t("studio.diffCommentsExport")}
              </span>
            </Button>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <div className="min-w-36">
          <Select
            aria-label="File path"
            value={effectivePath}
            onValueChange={setSelectedPath}
            options={filePaths.map((fp) => ({ value: fp, label: fp }))}
            className="h-7 min-h-7 px-2 py-0.5 font-mono text-caption"
          />
        </div>
        <input
          type="number"
          min={1}
          aria-label="Line number"
          value={lineNumber}
          onChange={(e) => setLineNumber(e.target.value)}
          className="w-16 rounded-md border border-solid border-border/75 bg-card px-2 py-1 font-mono text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        />
        <input
          ref={commentInputRef}
          type="text"
          placeholder={t("studio.diffCommentsPlaceholder")}
          value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              addComment();
            }
          }}
          className="min-w-44 flex-1 rounded-md border border-solid border-border/75 bg-card px-2.5 py-1 text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        />
        <Button
          type="button"
          variant="quiet"
          disabled={
            commentText.trim().length === 0 || effectivePath.length === 0
          }
          onClick={addComment}
        >
          <Icon name="plus" size={12} />
          <span>{t("studio.diffCommentsAdd")}</span>
        </Button>
      </div>
      {sentNotice !== null && sentNotice !== undefined ? (
        <p role="status" className="m-0 text-caption text-accent-foreground">
          {sentNotice}
        </p>
      ) : null}
      {sendFeedback}
      {copyFailed ? (
        <p role="alert" className="m-0 text-caption text-danger">
          {t("studio.diffCommentsCopyFailed")}
        </p>
      ) : null}

      {comments.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {comments.map((item) => (
            <li
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-md border border-solid border-border/60 bg-card px-2.5 py-1.5"
            >
              <span className="font-mono text-foreground">
                <strong>
                  {item.filePath}:L{item.lineNumber}
                </strong>{" "}
                · {item.text}
              </span>
              <button
                type="button"
                aria-label={t("studio.diffCommentsRemove")}
                onClick={() =>
                  setComments((prev) => prev.filter((c) => c.id !== item.id))
                }
                className="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-1 py-0.5 text-caption text-subtle hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring"
              >
                <Icon name="close" size={11} />
                <span>{t("studio.diffCommentsRemove")}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
