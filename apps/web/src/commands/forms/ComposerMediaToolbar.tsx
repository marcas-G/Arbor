import type { UploadedAttachmentDto } from "@arbor/api-contracts";
import { useRef, useState } from "react";
import { uploadWorkspaceAttachment } from "../../api/workspaceFilesFinops.js";

export type ReasoningEffortLevel = "low" | "medium" | "high" | "xhigh";

export function ComposerMediaToolbar({
  token,
  attachments,
  onAttach,
  onRemoveAttachment,
  effort,
  onEffortChange,
  onVoiceTranscript,
  contextPercent,
}: {
  readonly token?: string | null | undefined;
  readonly attachments: ReadonlyArray<UploadedAttachmentDto>;
  readonly onAttach: (item: UploadedAttachmentDto) => void;
  readonly onRemoveAttachment: (ref: string) => void;
  readonly effort: ReasoningEffortLevel;
  readonly onEffortChange: (next: ReasoningEffortLevel) => void;
  readonly onVoiceTranscript: (text: string) => void;
  readonly contextPercent?: number;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [listening, setListening] = useState(false);

  const handleFile = async (file: File): Promise<void> => {
    setUploading(true);
    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const base64Data = btoa(binary);
      const uploaded = await uploadWorkspaceAttachment(
        {
          filename: file.name,
          mediaType: file.type || "text/plain",
          base64Data,
        },
        token,
      );
      if (uploaded !== null) onAttach(uploaded);
    } finally {
      setUploading(false);
    }
  };

  const toggleVoice = (): void => {
    if (typeof window === "undefined") return;
    const rawCtor: unknown =
      Reflect.get(window, "SpeechRecognition") ??
      Reflect.get(window, "webkitSpeechRecognition");
    if (typeof rawCtor !== "function") return;
    const Ctor = rawCtor as new () => {
      lang: string;
      onresult: (event: {
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void;
      onend: () => void;
      start: () => void;
    };
    const rec = new Ctor();
    rec.lang = "zh-CN";
    setListening(true);
    rec.onresult = (event) => {
      const text = event.results[0]?.[0]?.transcript ?? "";
      if (text.trim().length > 0) onVoiceTranscript(text.trim());
    };
    rec.onend = () => setListening(false);
    rec.start();
  };

  return (
    <div className="flex flex-col gap-1.5">
      {attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1 px-1">
          {attachments.map((att) => (
            <span
              key={att.ref}
              className="inline-flex items-center gap-1 rounded border border-solid border-border bg-surface-subtle px-2 py-0.5 font-mono text-caption text-foreground"
            >
              📎 {att.filename} ({Math.ceil(att.byteSize / 1024)}KB)
              <button
                type="button"
                aria-label={`Remove ${att.filename}`}
                onClick={() => onRemoveAttachment(att.ref)}
                className="cursor-pointer border-0 bg-transparent p-0 text-subtle hover:text-foreground"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 px-1 font-mono text-caption text-muted-foreground">
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,.txt,.md,.json,.csv"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file !== undefined) void handleFile(file);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
          className="cursor-pointer rounded border border-solid border-border bg-surface-subtle px-2 py-0.5 text-caption text-foreground hover:bg-accent"
        >
          {uploading ? "上传中…" : "📎 上传文件/图片"}
        </button>
        <button
          type="button"
          onClick={toggleVoice}
          className="cursor-pointer rounded border border-solid border-border bg-surface-subtle px-2 py-0.5 text-caption text-foreground hover:bg-accent"
        >
          {listening ? "🎙 听写中…" : "🎙 语音"}
        </button>
        <label className="inline-flex items-center gap-1">
          <span>推理:</span>
          <select
            aria-label="Reasoning effort"
            value={effort}
            onChange={(e) =>
              onEffortChange(e.target.value as ReasoningEffortLevel)
            }
            className="rounded border border-solid border-border bg-card px-1.5 py-0.5 font-mono text-caption text-foreground"
          >
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
          </select>
        </label>
        {contextPercent !== undefined ? (
          <span className="ml-auto text-subtle">
            Context: {Math.min(100, Math.max(0, Math.round(contextPercent)))}%
          </span>
        ) : null}
      </div>
    </div>
  );
}
