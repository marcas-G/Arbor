import type { BackgroundProcessDto } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  fetchBackgroundProcesses,
  runWorkspaceTerminalCommand,
  stopBackgroundProcess,
} from "../api/mcpHooksTerminal.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

export function WorkspaceTerminalPanel({
  workspaceId,
  token,
  compact = false,
  disabled = false,
}: {
  readonly workspaceId: string;
  readonly token?: string | null;
  readonly compact?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const [activeTab, setActiveTab] = useState<"terminal" | "processes">(
    "terminal",
  );
  const [command, setCommand] = useState("");
  const [background, setBackground] = useState(false);
  const [running, setRunning] = useState(false);
  const [runningCommand, setRunningCommand] = useState<string | null>(null);
  const [outputLog, setOutputLog] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [processes, setProcesses] = useState<
    ReadonlyArray<BackgroundProcessDto>
  >([]);
  const [history, setHistory] = useState<ReadonlyArray<string>>([]);
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const savedDraftRef = useRef("");
  const runTokenRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const [prevWorkspaceId, setPrevWorkspaceId] = useState(workspaceId);
  if (prevWorkspaceId !== workspaceId) {
    setPrevWorkspaceId(workspaceId);
    setCommand("");
    setOutputLog("");
    setProcesses([]);
    setHistory([]);
    setHistoryCursor(null);
    setRunning(false);
    setRunningCommand(null);
  }

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const refreshProcesses = useCallback(async (): Promise<void> => {
    setProcesses(await fetchBackgroundProcesses(workspaceId, token));
  }, [token, workspaceId]);

  useEffect(() => {
    let active = true;
    void fetchBackgroundProcesses(workspaceId, token).then((list) => {
      if (active) {
        setProcesses(list);
      }
    });
    return () => {
      active = false;
    };
  }, [token, workspaceId]);

  const handleCancel = (): void => {
    if (!running) return;
    runTokenRef.current += 1;
    const cancelledCmd = runningCommand;
    setRunning(false);
    setRunningCommand(null);
    setOutputLog(
      (prev) =>
        `${prev}${cancelledCmd ? `$ ${cancelledCmd}\n` : ""}${t("studio.termCancelledNotice")}\n`,
    );
  };

  const handleRun = async (): Promise<void> => {
    const cmd = command.trim();
    if (cmd.length === 0 || running) return;
    const currentRunToken = runTokenRef.current + 1;
    runTokenRef.current = currentRunToken;
    setHistory((prev) =>
      prev[prev.length - 1] === cmd ? prev : [...prev.slice(-49), cmd],
    );
    setHistoryCursor(null);
    setCommand("");
    setRunning(true);
    setRunningCommand(cmd);
    try {
      const res = await runWorkspaceTerminalCommand(
        { workspaceId, command: cmd, background },
        token,
      );
      if (runTokenRef.current !== currentRunToken) return;
      if (res !== null) {
        const line = `$ ${cmd}\n${res.stdout}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}\n[exit=${String(res.exitCode)}]\n`;
        setOutputLog((prev) => `${prev}${line}`);
        void queryClient?.invalidateQueries({
          queryKey: ["workspace-diff", workspaceId],
        });
        if (background) {
          void refreshProcesses();
        }
      } else {
        const failedMsg = t("studio.termExecFailedNotice");
        setOutputLog((prev) => `${prev}$ ${cmd}\n${failedMsg}\n`);
      }
    } finally {
      if (runTokenRef.current === currentRunToken) {
        setRunning(false);
        setRunningCommand(null);
      }
    }
  };

  const handleCopyOutput = async (): Promise<void> => {
    if (outputLog.trim().length === 0) return;
    try {
      await navigator.clipboard.writeText(outputLog);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
      }, 1600);
    } catch {
      // Clipboard may be unavailable in non-secure contexts
    }
  };

  const handleCiteOutput = (): void => {
    if (disabled) return;
    const trimmed = outputLog.trim();
    if (trimmed.length === 0) return;
    const excerpt = trimmed.length > 2000 ? `${trimmed.slice(-2000)}` : trimmed;
    window.dispatchEvent(
      new CustomEvent("arbor:composer-prefill", {
        detail: {
          workspaceId,
          text: `\`\`\`text\n${excerpt}\n\`\`\`\n`,
          append: true,
        },
      }),
    );
  };

  const displayLog =
    running && runningCommand !== null
      ? `${outputLog}$ ${runningCommand} (${t("studio.termRunningEcho")})\n`
      : outputLog;

  return (
    <div
      className={
        compact
          ? "flex min-h-0 flex-1 flex-col gap-3 text-caption"
          : "flex min-h-0 flex-1 flex-col gap-3 rounded-lg border border-solid border-border/60 bg-card p-3 text-caption"
      }
      data-slot="workspace-terminal-panel"
    >
      <div className="grid shrink-0 grid-cols-2 gap-1 rounded-lg bg-rail-raised/80 p-0.5">
        <button
          type="button"
          aria-pressed={activeTab === "terminal"}
          onClick={() => setActiveTab("terminal")}
          className={cn(
            "cursor-pointer rounded-md border-0 py-1.5 text-center font-sans text-caption transition-colors",
            activeTab === "terminal"
              ? "bg-card font-medium text-foreground shadow-card"
              : "bg-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t("studio.termTabSandbox")}
        </button>
        <button
          type="button"
          aria-pressed={activeTab === "processes"}
          onClick={() => {
            setActiveTab("processes");
            void refreshProcesses();
          }}
          className={cn(
            "cursor-pointer rounded-md border-0 py-1.5 text-center font-sans text-caption transition-colors",
            activeTab === "processes"
              ? "bg-card font-medium text-foreground shadow-card"
              : "bg-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t("studio.termTabProcesses", { count: processes.length })}
        </button>
      </div>

      {activeTab === "terminal" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label="Terminal command"
              placeholder={t("studio.termCommandPlaceholder")}
              value={command}
              disabled={running}
              onChange={(e) => {
                setCommand(e.target.value);
                setHistoryCursor(null);
              }}
              onKeyDown={(e) => {
                const isIme = e.nativeEvent.isComposing || e.keyCode === 229;
                if (isIme) return;
                if (e.key === "Enter" && !running) {
                  e.preventDefault();
                  void handleRun();
                  return;
                }
                if (e.key === "ArrowUp" && history.length > 0) {
                  e.preventDefault();
                  if (historyCursor === null) {
                    savedDraftRef.current = command;
                  }
                  const nextCursor =
                    historyCursor === null
                      ? history.length - 1
                      : Math.max(0, historyCursor - 1);
                  const recalled = history[nextCursor];
                  if (recalled !== undefined) {
                    setHistoryCursor(nextCursor);
                    setCommand(recalled);
                  }
                  return;
                }
                if (e.key === "ArrowDown" && historyCursor !== null) {
                  e.preventDefault();
                  if (historyCursor + 1 < history.length) {
                    const nextCursor = historyCursor + 1;
                    const recalled = history[nextCursor];
                    if (recalled !== undefined) {
                      setHistoryCursor(nextCursor);
                      setCommand(recalled);
                    }
                  } else {
                    setHistoryCursor(null);
                    setCommand(savedDraftRef.current);
                  }
                }
              }}
              className="min-w-0 flex-1 rounded-lg border border-solid border-border/80 bg-card px-2.5 py-1.5 font-mono text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
            />
            {running ? (
              <Button type="button" variant="danger" onClick={handleCancel}>
                {t("studio.termCancel")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                disabled={command.trim().length === 0}
                onClick={() => void handleRun()}
              >
                {t("studio.termRun")}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex w-fit cursor-pointer items-center gap-1.5 text-caption text-muted-foreground">
              <input
                type="checkbox"
                checked={background}
                onChange={(e) => setBackground(e.target.checked)}
              />
              {t("studio.termRunBackground")}
            </label>

            {outputLog.length > 0 ? (
              <div className="flex items-center gap-1.5">
                {!disabled ? (
                  <button
                    type="button"
                    onClick={handleCiteOutput}
                    className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 font-sans text-caption text-primary hover:bg-surface-subtle"
                  >
                    <Icon name="quote" size={11} />
                    <span>{t("studio.termInsertIntoChat")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => void handleCopyOutput()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 font-sans text-caption text-muted-foreground hover:bg-surface-subtle hover:text-foreground"
                >
                  <Icon name={copied ? "check" : "copy"} size={11} />
                  <span>
                    {copied ? t("studio.termCopied") : t("studio.termCopy")}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setOutputLog("")}
                  className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 font-sans text-caption text-muted-foreground hover:bg-surface-subtle hover:text-foreground"
                >
                  <span>{t("studio.termClear")}</span>
                </button>
              </div>
            ) : null}
          </div>

          <pre className="arbor-thin-scroll m-0 min-h-48 flex-1 overflow-auto rounded-lg border border-solid border-border/75 bg-surface-subtle p-3 font-mono text-caption leading-relaxed whitespace-pre-wrap text-foreground">
            {displayLog || t("studio.termSandboxReadyHint")}
          </pre>
        </div>
      ) : null}

      {activeTab === "processes" ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">
              {processes.length === 0
                ? t("studio.termNoProcesses")
                : t("studio.termProcessCount", { count: processes.length })}
            </span>
            <Button
              type="button"
              variant="quiet"
              onClick={() => void refreshProcesses()}
            >
              {t("studio.termRefresh")}
            </Button>
          </div>
          {processes.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {processes.map((p) => (
                <li
                  key={p.processId}
                  className="flex items-center justify-between rounded-lg border border-solid border-border/70 bg-card px-2.5 py-2"
                >
                  <span className="truncate font-mono text-foreground">
                    [{p.status}] {p.command}
                  </span>
                  {p.status === "running" ? (
                    <Button
                      type="button"
                      variant="danger"
                      onClick={() =>
                        void stopBackgroundProcess(
                          workspaceId,
                          p.processId,
                          token,
                        ).then((next) => {
                          if (next !== null) setProcesses(next);
                        })
                      }
                    >
                      {t("studio.termStop")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
