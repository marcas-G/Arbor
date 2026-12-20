# Arbor Current Focus & Human Steering Card

> 本文件是仓库自治迭代的**唯一方向盘与限流控制卡**。你只需编辑这几十行，定时巡检（Optimization Review）、Issue 分诊（Issue Triage）与决策收件箱（Decision Inbox）即自动对齐当前优先级、冻结区、红线与队列上限。
>
> 当本文件与冻结设计链冲突时，以 [AGENTS.md](../AGENTS.md) 和 [docs/design/](design/00-problem-goals.md) 为准。

## 1. 本阶段主攻方向（Focus Priorities）

- **P0/P1 安全与数据完整性**：优先修复沙箱越界（Linux `bwrap`/LSP/browser/network proxy）、快照回滚误删与持久化一致性缺陷。
- **核心创新点稳定性**：重点打磨规划者 × 执行者运行时（代码模块 `semantic-cpu`）、交付关口自动返工、离线记忆整理（Dreaming）的用量预算边界与多工作区隔离合并（`IsolatedGitWorktree`）。
- **端到端真实能力度量**：依托两层 E2E Benchmark 平台与每 5 PR 自动回归门禁，以真实解决率、首过率、Cache 命中率与单任务成本作为优化判据。

## 2. 临时冻结区（Freeze Zones — 非 P0 暂不主动开新单）

- **`docs/design/**` 冻结设计语义**：严禁静默修改；发现语义缺口只允许提 `type/proposal` + `protected-boundary` 提案，等待人工拍板。
- **SQLite Schema 破坏性迁移**：非必要不升级 Schema 版本号，优先保持 Schema 61 兼容。
- **低优先级 Web UI 视觉微调与无实证收益的纯样式/重构类优化**：本阶段暂缓。

## 3. 红线保护边界（Protected Boundaries）

凡是触及以下路径或主题的 Issue / PR，必须自动挂载 `protected-boundary` 标签并升级到决策收件箱红色告警区，**禁止静默落地或自动合并**：

- 语义与规范源：`docs/design/**`
- 评估裁判与架构守门：`benchmarks/**`、`tests/architecture/**`、`.github/workflows/**`
- 安全与持久化地基：`adapters/sandbox-*`、`adapters/persistence-sqlite/src/migrations/**`、`adapters/persistence-sqlite/src/schema*.ts`、`apps/single-workspace/src/schema-upgrade.ts`
- 外部非白名单作者提交的 Issue / PR（防 Prompt 注入，必须人工确认后才进入自动化队列）

## 4. 人类决策闸门与标签约定（Decision Gates）

| 标签 | 含义 | 谁来贴 / 谁来推进 |
|---|---|---|
| `needs-decision` | Draft PR 顶部 `## 需要你拍板的决策` 含有 1–2 个待拍板 `A / B` 取舍 | Triage 自动挂载；人类评论选定方案后才允许移除并进入编码 |
| `ready-to-implement` | 方案已无争议且经人类显式放行，允许编码 Agent 接手实现 | 仅人类（`marcas-G`）挂载 |
| `protected-boundary` | 触及红线保护路径或冻结设计链，强制升级至红色告警区 | Triage / Decision Inbox 自动挂载；必须人类特批 |
| `decision-inbox` | 唯一滚动刷新的 `[Control Plane] Decision Inbox` 汇总 Issue | Decision Inbox 脚本自动维护，不重复开新单 |

## 5. 自动化控制旋钮（Machine-Readable Knobs）

以下 JSON 块会被 `scripts/governance/decision-inbox.mjs` 与周期性自动化任务直接读取。你可以随时调整数字来控制节奏：

```json
{
  "schemaVersion": 1,
  "trustedAuthors": ["marcas-G"],
  "maxOpenDraftPrs": 8,
  "maxOpenUntriagedIssues": 15,
  "benchmarkPrThreshold": 5,
  "benchmarkLedgerTitle": "[Benchmark Ledger] Arbor E2E Optimization Scorecard",
  "decisionInboxTitle": "[Control Plane] Decision Inbox",
  "protectedPathPrefixes": [
    "docs/design/",
    "benchmarks/",
    "tests/architecture/",
    ".github/workflows/",
    "adapters/sandbox-",
    "adapters/persistence-sqlite/src/migrations/",
    "adapters/persistence-sqlite/src/schema",
    "apps/single-workspace/src/schema-upgrade.ts"
  ]
}
```
