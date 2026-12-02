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

export function WorkspaceTerminalPanel({
  workspaceId,
  token,
}: {
  readonly workspaceId: string;
  readonly token?: string | null;
}) {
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
      className="flex flex-col gap-3 rounded-md border border-solid border-border bg-card p-3 text-caption"
      data-slot="workspace-terminal-panel"
    >
      <div className="flex flex-wrap items-center gap-2 border-0 border-b border-solid border-border pb-2">
        <Button
          type="button"
          variant={activeTab === "terminal" ? "primary" : "secondary"}
          onClick={() => setActiveTab("terminal")}
        >
          终端 / Terminal
        </Button>
        <Button
          type="button"
          variant={activeTab === "processes" ? "primary" : "secondary"}
          onClick={() => {
            setActiveTab("processes");
            void refreshProcesses();
          }}
        >
          后台进程 / Jobs ({processes.length})
        </Button>
        <Button
          type="button"
          variant={activeTab === "symbols" ? "primary" : "secondary"}
          onClick={() => {
            setActiveTab("symbols");
            void refreshSymbols();
          }}
        >
          代码索引 / Repo Map
        </Button>
      </div>

      {activeTab === "terminal" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              aria-label="Terminal command"
              placeholder="输入沙箱命令 (e.g. pnpm test)…"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleRun();
                }
              }}
              className="min-w-[200px] flex-1 rounded border border-solid border-border bg-surface-subtle px-2 py-1 font-mono text-foreground"
            />
            <label className="flex items-center gap-1 text-muted-foreground">
              <input
                type="checkbox"
                checked={background}
                onChange={(e) => setBackground(e.target.checked)}
              />
              后台运行
            </label>
            <Button
              type="button"
              variant="primary"
              disabled={running}
              onClick={() => void handleRun()}
            >
              {running ? "执行中…" : "运行"}
            </Button>
          </div>
          <pre className="m-0 max-h-60 overflow-auto rounded bg-surface-subtle p-2 font-mono text-small text-foreground">
            {outputLog || "Ready. Commands run inside workspace sandbox."}
          </pre>
        </div>
      ) : null}

      {activeTab === "processes" ? (
        <div className="flex flex-col gap-2">
          <div className="flex justify-end">
            <Button
              type="button"
              variant="secondary"
              onClick={() => void refreshProcesses()}
            >
              刷新
            </Button>
          </div>
          {processes.length === 0 ? (
            <span className="text-muted-foreground">暂无托管进程记录。</span>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {processes.map((p) => (
                <li
                  key={p.processId}
                  className="flex items-center justify-between rounded border border-solid border-border bg-surface-subtle px-2 py-1"
                >
                  <span className="font-mono text-foreground">
                    [{p.status}] {p.command} (exit={String(p.exitCode)})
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
                        ).then(setProcesses)
                      }
                    >
                      停止
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {activeTab === "symbols" ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <input
              type="text"
              aria-label="Filter symbols"
              placeholder="按符号名或路径过滤…"
              value={symbolQuery}
              onChange={(e) => setSymbolQuery(e.target.value)}
              className="flex-1 rounded border border-solid border-border bg-surface-subtle px-2 py-1 text-foreground"
            />
            <Button
              type="button"
              variant="secondary"
              onClick={() => void refreshSymbols()}
            >
              扫描索引
            </Button>
          </div>
          {codeIntel !== null ? (
            <div className="flex flex-col gap-2">
              <span className="text-muted-foreground">
                已索引 {codeIntel.fileCount} 文件 · {codeIntel.symbolCount} 符号
                · {codeIntel.diagnostics.length} 静态诊断
              </span>
              <pre className="m-0 max-h-60 overflow-auto rounded bg-surface-subtle p-2 font-mono text-small text-foreground">
                {codeIntel.repoMapMarkdown || "(无匹配符号)"}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
