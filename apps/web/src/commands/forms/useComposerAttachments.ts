import {
  type ClipboardEvent,
  type DragEvent,
  useCallback,
  useState,
} from "react";
import {
  type ComposerAttachmentItem,
  uploadComposerAttachmentFile,
} from "./ComposerMediaToolbar.js";

export function useComposerAttachments(token: string | undefined) {
  const [attachments, setAttachments] = useState<
    ReadonlyArray<ComposerAttachmentItem>
  >([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const clearUploadError = useCallback(() => {
    setUploadError(null);
  }, []);

  const attachFilesFromList = useCallback(
    async (files: ReadonlyArray<File>) => {
      const failedNames: string[] = [];
      for (const file of files) {
        try {
          const uploaded = await uploadComposerAttachmentFile(file, token);
          if (uploaded !== null) {
            setAttachments((prev) => [...prev, uploaded]);
          } else {
            failedNames.push(file.name);
          }
        } catch {
          failedNames.push(file.name);
        }
      }
      setUploadError(failedNames.length > 0 ? failedNames.join(", ") : null);
    },
    [token],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLFormElement>) => {
      const items = Array.from(event.clipboardData?.items ?? []);
      const fileItems = items
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (fileItems.length === 0) return;
      event.preventDefault();
      void attachFilesFromList(fileItems);
    },
    [attachFilesFromList],
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLFormElement>) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLFormElement>) => {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLFormElement>) => {
      setIsDragOver(false);
      const dropped = Array.from(event.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;
      event.preventDefault();
      void attachFilesFromList(dropped);
    },
    [attachFilesFromList],
  );

  return {
    attachments,
    setAttachments,
    attachFilesFromList,
    isDragOver,
    uploadError,
    clearUploadError,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}
