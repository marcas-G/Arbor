<div align="center">

# Arbor

**面向长期演进的编程 Agent 工作台——把注意力聚焦在任务划分与长期管理，而非反复照看临时会话。**

将代码库划分为可长期演进的隔离工作区：Agent 各守边界并行开发、独立验证、跨中断延续上下文，只在关键决策、越界审批与最终 Diff 验收时唤起你的注意力。

<p>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/ci.yml"><img src="https://github.com/marcas-G/Arbor/actions/workflows/ci.yml/badge.svg" alt="Arbor CI" /></a>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml"><img src="https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml/badge.svg" alt="CodeQL" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/release-v1.0.0-0969da" alt="v1.0.0" /></a>
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

</div>

---

## 为什么选择 Arbor？

大多数编程 Agent 把软件工程塞进一次性对话线程；Arbor 把它组织为可长期演进、边界清晰、可委托与可审计的持久化工作区。

| | 典型会话式编程 Agent | Arbor |
|---|---|---|
| **任务划分** | 所有改动挤在同一条脆弱的对话线程中 | 清晰的根工作区 + 隔离并行的子工作区（`git worktree` 或快照副本） |
| **长期管理** | 会话结束即丢失上下文、约定与架构取舍 | 持久化工作区跨任务保留决策、边界、权限与演进历史 |
| **你的注意力** | 反复提醒、逐条盯防与高频微管理 | 常规开发自主推进，仅在高风险审批、未知阻塞与最终 Diff 验收时打断你 |
| **信任与恢复** | 仅靠提示词约束与自写自测 | Linux 操作系统级沙箱（`bwrap` + seccomp）、独立只读验证与崩溃原地恢复 |

---

## 工作方式

```text
你（设定目标、划分任务边界、审批越界操作、验收最终 Diff）
 │
 ▼
根工作区（长期统筹仓库目标与子任务分工）
 ├── 子工作区 A（git worktree / 快照 · Linux 沙箱隔离）
 ├── 子工作区 B（git worktree / 快照 · Linux 沙箱隔离）
 └─► 独立验证（临时隔离副本 · 仅只读检查与测试命令）
      └─► 上级与人工验收 ──► 合并变更
```

- **清晰划分** — 为长期模块或并行特性分配独立的隔离工作区与权限上限，互不干扰。
- **独立验证** — 每次提交验收的改动都在全新临时副本中仅用只读工具与测试命令独立校验。
- **明确验收** — 验证通过只是评审依据，绝不绕过上级或人工验收而直接合并。

---

## 快速开始

### 环境要求

- **Linux**（`x64` 或 `arm64`），需安装 **`bwrap`**（Bubblewrap）以启用原生系统沙箱
- **Node.js `24.21.0`**（[`.nvmrc`](.nvmrc)）与 **`pnpm 12.4.2`**（[`package.json`](package.json)）

### 安装、构建与启动

```bash
git clone https://github.com/marcas-G/Arbor.git && cd Arbor
pnpm install --frozen-lockfile
pnpm build && pnpm --filter @arbor/web build
node scripts/start-user.mjs open
```

首次启动会自动打开浏览器向导，配置真实模型服务商（**OpenAI**、**Anthropic**、**Google Gemini**，或 DeepSeek、Qwen、OpenRouter 等 **OpenAI 兼容接口**），通过连通性检测并将凭据私有保存至本地后进入工作台。

### 管理本地服务

```bash
node scripts/start-user.mjs start   # 后台启动服务
node scripts/start-user.mjs status  # 查看运行状态
node scripts/start-user.mjs stop    # 停止后台服务
```

可运行 `node scripts/start-user.mjs doctor` 检查本地环境就绪状态，或使用 `pnpm start`（前台启动）与 `pnpm dev`（热重载开发模式）。

---

## 核心能力

- **持久化工作区与并行隔离** — 将代码库拆分为长期演进的根工作区和并行子工作区（`git worktree` 或快照副本），Agent 各守边界协同开发且跨任务保留上下文。

- **Linux 系统级强制沙箱** — 使用 `bwrap` + seccomp 隔离 Agent 命令执行，结合持久化工作区权限上限（`Plan` / `Ask` / `Bypass`）与默认 fail-closed 策略，而非仅依赖提示词约束。

- **注意力优先的治理机制** — 常规编码任务自主完成，只在真正需要人类判断的节点生成待办队列：越界操作审批、未知阻塞决策与最终 Diff 验收。

- **独立验证与显式验收** — 在临时隔离副本中仅使用只读工具与测试命令验证改动；测试通过绝不绕过上级或人工验收流程。

- **多模型接入与本地可恢复运行时** — 原生支持 OpenAI、Anthropic、Google Gemini 与 OpenAI 兼容端点，配合本地 SQLite 持久化、崩溃原地恢复及内置[备份与恢复](docs/BACKUP_RESTORE.md)能力。

---

## 开发与文档

贡献者可使用 `pnpm dev` 进行本地联调，并在提交 Pull Request 前运行完整发布门禁 `pnpm check:release`。

| 类别 | 文档 | 内容说明 |
|---|---|---|
| 文档总览 | [`docs/README.md`](docs/README.md) | 产品、设计、工程实践与决策记录完整索引 |
| 问题与目标 | [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) | 核心产品目标与规范设计链入口 |
| 系统架构 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 运行时边界、包依赖结构与实现导览 |
| 当前状态 | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) | 当前可执行能力基线与诚实的发布边界 |
| CI 架构 | [`docs/engineering/ci-architecture.md`](docs/engineering/ci-architecture.md) | 基于变更影响面的 PR / Main / Nightly / Release 流水线 |
| 贡献指南 | [`CONTRIBUTING.md`](CONTRIBUTING.md) | 研发流程、必跑门禁与代码评审标准 |
| 仓库治理 | [`GOVERNANCE.md`](GOVERNANCE.md) | 维护者权限、人工设计治理与分支保护机制 |
| 安全策略 | [`SECURITY.md`](SECURITY.md) | 安全边界说明、支持版本与私有漏洞披露方式 |
| 变更日志 | [`CHANGELOG.md`](CHANGELOG.md) | 版本发布历史与未发布变更 |
| 支持渠道 | [`SUPPORT.md`](SUPPORT.md) | 使用答疑、Issue 提交规范与支持路由 |
| 行为准则 | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | 社区行为规范与协作准则 |
| 许可证 | [`LICENSE`](LICENSE) | MIT 开源许可证 |

---

Arbor 基于 [MIT 许可证](LICENSE) 开源发布。
