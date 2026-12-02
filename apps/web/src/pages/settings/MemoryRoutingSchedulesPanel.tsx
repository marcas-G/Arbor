import type {
  ConfigMigrationResultDto,
  CronScheduleRuleDto,
  EvalBenchmarkScorecardDto,
  ModelRoutingConfigDto,
  ModelRoutingRole,
  OllamaModelInfoDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";
import { useEffect, useState } from "react";
import {
  discoverLocalOllamaModels,
  fetchCronSchedules,
  fetchModelRouting,
  fetchProjectMemories,
  runEvalBenchmarksApi,
  runExternalConfigMigration,
  saveCronSchedule,
  saveModelRouting,
  saveProjectMemory,
} from "../../api/batch4Platform.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";

const ROUTING_ROLES: ReadonlyArray<ModelRoutingRole> = [
  "Planning",
  "Execution",
  "Subagent",
  "Compaction",
  "IndependentVerifier",
];

export function MemoryRoutingSchedulesPanel({
  token,
}: {
  readonly token?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [memories, setMemories] = useState<
    ReadonlyArray<ProjectMemoryEntryDto>
  >([]);
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [migration, setMigration] = useState<ConfigMigrationResultDto | null>(
    null,
  );
  const [routing, setRouting] = useState<ModelRoutingConfigDto>({
    roleBindings: {},
    ollamaBaseUrl: "http://127.0.0.1:11434",
  });
  const [ollamaModels, setOllamaModels] = useState<
    ReadonlyArray<OllamaModelInfoDto>
  >([]);
  const [ollamaStatus, setOllamaStatus] = useState<string | null>(null);
  const [schedules, setSchedules] = useState<
    ReadonlyArray<CronScheduleRuleDto>
  >([]);
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [cronPrompt, setCronPrompt] = useState("");
  const [evalScorecard, setEvalScorecard] =
    useState<EvalBenchmarkScorecardDto | null>(null);

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void Promise.all([
      fetchProjectMemories(token),
      fetchModelRouting(token),
      fetchCronSchedules(token),
    ]).then(([mems, rt, scheds]) => {
      if (!active) return;
      setMemories(mems);
      if (rt !== null) setRouting(rt);
      setSchedules(scheds);
    });
    return () => {
      active = false;
    };
  }, [expanded, token]);

  const handleSaveMemory = async (): Promise<void> => {
    if (memContent.trim().length === 0) return;
    const next = await saveProjectMemory(
      {
        category: "convention",
        title: memTitle.trim() || "Project Note",
        content: memContent.trim(),
      },
      token,
    );
    setMemories(next);
    setMemTitle("");
    setMemContent("");
  };

  const handleDiscoverOllama = async (): Promise<void> => {
    const res = await discoverLocalOllamaModels(token);
    setOllamaModels(res.models);
    setOllamaStatus(
      res.reachable
        ? `Ollama 已连接，发现 ${res.models.length} 个本地模型`
        : "未检测到本地 Ollama (127.0.0.1:11434)",
    );
  };

  const handleSaveSchedule = async (): Promise<void> => {
    if (cronPrompt.trim().length === 0) return;
    const next = await saveCronSchedule(
      {
        name: cronPrompt.trim().slice(0, 32),
        workspaceId: "root",
        cronExpression: cronExpr,
        prompt: cronPrompt.trim(),
      },
      token,
    );
    setSchedules(next);
    setCronPrompt("");
  };

  return (
    <Card title="记忆库 (/learn)、按角色模型路由、定时任务与评测 / Memory, Routing, Cron & Evals">
      {!expanded ? (
        <div className="flex items-center justify-between gap-3 text-caption">
          <span className="text-muted-foreground">
            管理项目记忆与 .claude/.cursor/.codex 迁移、按角色模型路由与本地
            Ollama 发现、Cron 定时任务及基准评测套件。
          </span>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setExpanded(true)}
          >
            展开平台能力 / Open Platform Ops
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4 text-caption">
          <div className="flex flex-col gap-2">
            <h3 className="m-0 font-semibold text-foreground">
              Project Memory (/learn) ({memories.length}) & Config Migration
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="Memory title"
                placeholder="记忆标题"
                value={memTitle}
                onChange={(e) => setMemTitle(e.target.value)}
                className="w-40 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <input
                type="text"
                aria-label="Memory content"
                placeholder="输入需要持久化的仓库规范或经验…"
                value={memContent}
                onChange={(e) => setMemContent(e.target.value)}
                className="min-w-[200px] flex-1 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleSaveMemory()}
              >
                保存记忆
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  void runExternalConfigMigration(token).then(setMigration)
                }
              >
                迁移 .claude/.cursor/.codex
              </Button>
            </div>
            {migration !== null ? (
              <span className="text-muted-foreground">
                迁移结果：Rules {migration.rulesImported} · Skills{" "}
                {migration.skillsImported} · Memory {migration.memoriesImported}
              </span>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <h3 className="m-0 font-semibold text-foreground">
              Role-Based Model Routing & Local Ollama Discovery
            </h3>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {ROUTING_ROLES.map((role) => (
                <label
                  key={role}
                  className="flex items-center justify-between gap-2 text-foreground"
                >
                  <span className="font-mono">{role}</span>
                  <input
                    type="text"
                    aria-label={`Model for ${role}`}
                    placeholder="默认模型"
                    value={routing.roleBindings[role] ?? ""}
                    onChange={(e) =>
                      setRouting((prev) => ({
                        ...prev,
                        roleBindings: {
                          ...prev.roleBindings,
                          [role]: e.target.value,
                        },
                      }))
                    }
                    className="w-48 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
                  />
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                onClick={() => void saveModelRouting(routing, token)}
              >
                保存路由配置
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => void handleDiscoverOllama()}
              >
                扫描本地 Ollama 模型
              </Button>
              {ollamaStatus !== null ? (
                <span className="text-muted-foreground">{ollamaStatus}</span>
              ) : null}
            </div>
            {ollamaModels.length > 0 ? (
              <span className="font-mono text-muted-foreground">
                {ollamaModels.map((m) => m.name).join(", ")}
              </span>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <h3 className="m-0 font-semibold text-foreground">
              Cron Schedules ({schedules.length}) & Eval Harness
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="Cron expression"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                className="w-32 rounded border border-solid border-border bg-card px-2 py-1 font-mono text-foreground"
              />
              <input
                type="text"
                aria-label="Scheduled prompt"
                placeholder="周期任务指令…"
                value={cronPrompt}
                onChange={(e) => setCronPrompt(e.target.value)}
                className="min-w-[200px] flex-1 rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleSaveSchedule()}
              >
                添加定时任务
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  void runEvalBenchmarksApi(token).then(setEvalScorecard)
                }
              >
                运行基准评测 / Run Evals
              </Button>
            </div>
            {evalScorecard !== null ? (
              <pre className="m-0 max-h-40 overflow-auto rounded bg-surface-subtle p-2 font-mono text-small text-foreground">
                {evalScorecard.markdownSummary}
              </pre>
            ) : null}
          </div>
        </div>
      )}
    </Card>
  );
}
