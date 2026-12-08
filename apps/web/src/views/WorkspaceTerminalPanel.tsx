import type {
  BackgroundProcessDto,
  WorkspaceCodeIntelligenceDto,
} from "@arbor/api-contracts";
import { useState } from "react";
import {
  fetchBackgroundProcesses,
  fetchWorkspaceCodeIntelligence,
  runWorkspaceTerminalCommand,
  stopBackgroundProcess,
} from "../api/mcpHooksTerminal.js";
import { Button } from "../components/Button.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

export function WorkspaceTerminalPanel({
  workspaceId,
  token,
  compact = false,
}: {
  readonly workspaceId: string;
  readonly token?: string | null;
  readonly compact?: boolean | undefined;
}) {
  const { locale, t } = useI18n();
  const [activeTab, setActiveTab] = useState<
    "terminal" | "processes" | "symbols"
  >("terminal");
  const [command, setCommand] = useState("");
  const [background, setBackground] = useState(false);
  const [running, setRunning] = useState(false);
  const [outputLog, setOutputLog] = useState<string>("");
  const [processes, setProcesses] = useState<
    ReadonlyArray<BackgroundProcessDto>
  >([]);
  const [codeIntel, setCodeIntel] =
    useState<WorkspaceCodeIntelligenceDto | null>(null);
  const [symbolQuery, setSymbolQuery] = useState("");

  const [prevWorkspaceId, setPrevWorkspaceId] = useState(workspaceId);
  if (prevWorkspaceId !== workspaceId) {
    setPrevWorkspaceId(workspaceId);
    setCommand("");
    setOutputLog("");
    setProcesses([]);
    setCodeIntel(null);
    setSymbolQuery("");
  }

  const handleRun = async (): Promise<void> => {
    const cmd = command.trim();
    if (cmd.length === 0) return;
    setRunning(true);
    try {
      const res = await runWorkspaceTerminalCommand(
        { workspaceId, command: cmd, background },
        token,
      );
      if (res !== null) {
        const line = `$ ${cmd}\n${res.stdout}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}\n[exit=${String(res.exitCode)}]\n`;
        setOutputLog((prev) => `${prev}${line}`);
        setCommand("");
      } else {
        const failedMsg =
          locale === "en"
            ? "[error: command execution failed]"
            : "[错误：命令执行失败]";
        setOutputLog((prev) => `${prev}$ ${cmd}\n${failedMsg}\n`);
      }
    } finally {
      setRunning(false);
    }
  };

  const refreshProcesses = async (): Promise<void> => {
    setProcesses(await fetchBackgroundProcesses(workspaceId, token));
  };

  const refreshSymbols = async (): Promise<void> => {
    setCodeIntel(
      await fetchWorkspaceCodeIntelligence(workspaceId, symbolQuery, token),
    );
  };

  return (
    <div
      className={
        compact
          ? "flex flex-col gap-3 text-caption"
          : "flex flex-col gap-3 rounded-lg border border-solid border-border/60 bg-card p-3 text-caption"
      }
      data-slot="workspace-terminal-panel"
    >
      <div className="grid grid-cols-3 gap-1 rounded-lg bg-rail-raised/80 p-0.5">
        <button
          type="button"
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
        <button
          type="button"
          onClick={() => {
            setActiveTab("symbols");
            void refreshSymbols();
          }}
          className={cn(
            "cursor-pointer rounded-md border-0 py-1.5 text-center font-sans text-caption transition-colors",
            activeTab === "symbols"
              ? "bg-card font-medium text-foreground shadow-card"
              : "bg-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t("studio.termTabSymbols")}
        </button>
      </div>

      {activeTab === "terminal" ? (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label="Terminal command"
              placeholder={t("studio.termCommandPlaceholder")}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229 &&
                  !running
                ) {
                  e.preventDefault();
                  void handleRun();
                }
              }}
              className="min-w-0 flex-1 rounded-lg border border-solid border-border/80 bg-card px-2.5 py-1.5 font-mono text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
            <Button
              type="button"
              variant="primary"
              disabled={running}
              onClick={() => void handleRun()}
            >
              {running ? t("studio.termRunning") : t("studio.termRun")}
            </Button>
          </div>
          <label className="inline-flex w-fit cursor-pointer items-center gap-1.5 text-caption text-muted-foreground">
            <input
              type="checkbox"
              checked={background}
              onChange={(e) => setBackground(e.target.checked)}
            />
            {t("studio.termRunBackground")}
          </label>
          <pre className="m-0 min-h-48 max-h-64 overflow-auto rounded-lg border border-solid border-border/75 bg-surface-subtle p-3 font-mono text-caption leading-relaxed text-foreground">
            {outputLog || t("studio.termSandboxReadyHint")}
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

      {activeTab === "symbols" ? (
        <div className="flex flex-col gap-2">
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
              onClick={() => void refreshSymbols()}
            >
              {t("studio.termScan")}
            </Button>
          </div>
          {codeIntel !== null ? (
            <div className="flex flex-col gap-2">
              <span className="text-muted-foreground">
                {t("studio.termIndexedStats", {
                  files: codeIntel.fileCount,
                  symbols: codeIntel.symbolCount,
                  diagnostics: codeIntel.diagnostics.length,
                })}
              </span>
              <pre className="m-0 max-h-60 overflow-auto rounded-lg bg-card p-3 font-mono text-caption text-foreground">
                {codeIntel.repoMapMarkdown || t("studio.termNoMatchingSymbols")}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
