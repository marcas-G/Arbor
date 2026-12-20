<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arbor-hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/arbor-hero-light.svg" />
  <img src="docs/assets/arbor-hero-light.svg" alt="Arbor" width="420" />
</picture>

**面向长期演进的编程 Agent 工作台——把注意力聚焦在任务划分与长期管理，而非反复照看临时会话。**

将代码库划分为可长期演进的隔离工作区：Agent 各守边界并行开发、独立验证、跨中断延续上下文，只在关键决策、越界审批与最终 Diff 验收时唤起你的注意力。

<p>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/marcas-G/Arbor/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="Arbor CI" /></a>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/marcas-G/Arbor/codeql.yml?branch=master&amp;style=flat-square&amp;label=CodeQL" alt="CodeQL" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f6a4b?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/marcas-G/Arbor/releases/latest"><img src="https://img.shields.io/github/v/release/marcas-G/Arbor?style=flat-square&amp;label=Release&amp;color=2b5b78" alt="GitHub Release" /></a>
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="#为什么选择-arbor">为什么选择 Arbor</a> ·
  <a href="#工作方式">工作方式</a> ·
  <a href="#权限模式">权限模式</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

<br />

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arbor-workbench-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/arbor-workbench-light.png" />
    <img src="docs/assets/arbor-workbench-light.png" alt="Arbor 工作台界面：展示根工作区协同多个隔离并行子工作区、Plan/Ask/Bypass 权限模式切换以及独立验证结果摘要" width="880" />
  </picture>
  <br />
  <em>Arbor 工作台 — 将工程任务拆分到持久化子工作区并行推进，按工作区配置权限边界，并审阅独立验证通过的变更结果。</em>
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

**适用范围。** Arbor 是 Linux 优先、本机单用户的编程 Agent：在你选定的项目目录中读写文件、执行命令，在沙箱内构建与测试，并支持审批、验证、停止与原位恢复。它不是纯聊天产品，也不提供多用户或远程共享访问。

---

## 工作方式

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arbor-flow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/arbor-flow-light.svg" />
    <img src="docs/assets/arbor-flow-light.svg" alt="Arbor 工作流：由你设定目标与边界，根工作区将任务分发给沙箱隔离的子工作区和只读子 Agent，改动经由独立只读副本验证，并在 Diff 评审与显式验收后合并。" width="840" />
  </picture>
  <br />
  <em>将任务划分到隔离工作区并行推进，在独立只读副本中运行验证，仅在显式 Diff 验收后合并变更。</em>
</p>

- **清晰划分** — 为长期模块或并行特性分配独立的隔离工作区与权限上限，互不干扰。
- **独立验证** — 每次提交验收的改动都在全新临时副本中仅用只读工具与测试命令独立校验。
- **明确验收** — 验证通过只是评审依据，绝不绕过上级或人工验收而直接合并。

---

## 权限模式

每个工作区均运行在 Linux 原生沙箱（`bwrap` + seccomp）内，并绑定明确且持久化的权限模式：

| 模式 | Agent 可执行的操作 | 适用场景 |
|---|---|---|
| **`Plan`** | 仅读取文件、分析历史与制定方案，禁止写入文件或执行变更命令 | 重构调研、陌生模块审计、风险评估 |
| **`Ask`** *（默认）* | 在工作区沙箱内自主推进常规开发；遇到高风险或越界操作时暂停并请求你的审批 | 日常特性开发与受控并行协作 |
| **`Bypass`** | 在工作区操作系统沙箱上限内全自动执行，不逐条弹窗确认 | 边界清晰、依赖最终 Diff 验收的独立子工作区 |

权限授权在跨任务与进程重启后持续生效，子工作区权限绝不可超出父工作区当前上限。

> [!NOTE]
> `v3.2.0` 中新工作区默认使用沙箱的共享宿主网络模式。v4.0 设计将默认值改为经代理受控出网（拦截本机与内网地址，`Ask` 档下新域名需审批）；已落地的部分见 [`docs/guides/NETWORK_REQUIREMENTS.md`](docs/guides/NETWORK_REQUIREMENTS.md) 与 [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md)。

---

## 快速开始

### 安装 Linux 发布版 *（推荐）*

**环境要求：** **Linux**（`x64` 或 `arm64`）并安装 **`bwrap`**（Bubblewrap）。[GitHub Releases](https://github.com/marcas-G/Arbor/releases/latest)（`v3.2.0`）预构建包自带 Node.js 运行时，安装脚本会自动完成 SHA-256 校验与沙箱环境检测。

```bash
curl -fsSL https://github.com/marcas-G/Arbor/releases/latest/download/install.sh | bash
arbor open
```

如需离线或手动校验安装，可从[最新发布页](https://github.com/marcas-G/Arbor/releases/latest)下载 `arbor-3.2.0-linux-x64.tar.gz` 或 `arbor-3.2.0-linux-arm64.tar.gz` 及 `SHA256SUMS`，再通过 `install.sh --archive` 安装。

> [!TIP]
> 首次启动会自动打开本地浏览器配置向导，连接真实模型服务商（**OpenAI**、**Anthropic**、**Google Gemini**，或 DeepSeek、Qwen、OpenRouter 等 **OpenAI 兼容接口**），通过连通性检测并将凭据私有保存至本地后进入工作台。

### 从源码运行

除 Linux 与 `bwrap` 外，还需 **Node.js `24.21.0`**（[`.nvmrc`](.nvmrc)）与 **`pnpm 12.4.2`**（[`package.json`](package.json)）：

```bash
git clone https://github.com/marcas-G/Arbor.git && cd Arbor
pnpm install --frozen-lockfile
pnpm build && pnpm --filter @arbor/web build
node scripts/cli/start-user.mjs open
```

<details>
<summary>更多本地服务与贡献者命令</summary>

```bash
# 发布版 CLI 后台服务与环境诊断
arbor start                             # 后台启动服务
arbor status                            # 查看运行状态
arbor stop                              # 停止后台服务
arbor doctor                            # 检查 Linux 沙箱与本地环境就绪状态

# 源码运行与贡献者命令
node scripts/cli/start-user.mjs doctor  # 从源码检查 Linux 沙箱与运行环境
pnpm start                              # 前台启动服务
pnpm dev                                # 热重载开发模式
pnpm check:release                      # 贡献者完整发布验证门禁
```

</details>

---

## 核心能力

- **持久化工作区与并行隔离** — 将代码库拆分为长期演进的根工作区和并行子工作区（`git worktree` 或快照副本），Agent 各守边界协同开发且跨任务保留上下文。
- **Linux 系统级强制沙箱** — 使用 `bwrap` + seccomp 隔离 Agent 命令执行，结合持久化工作区权限上限（`Plan` / `Ask` / `Bypass`）与默认 fail-closed 策略。
- **注意力优先的治理机制** — 常规编码任务自主完成，只在越界操作审批、未知阻塞决策与最终 Diff 验收时生成聚焦待办队列。
- **独立验证与显式验收** — 在临时隔离副本中仅使用只读工具与测试命令验证改动；测试通过绝不绕过上级或人工验收流程。
- **扩展** — MCP 服务器、Skills、生命周期钩子与插件、定时任务与通知 Webhook，全部在同一工作区沙箱与审批规则内运行。
- **多模型接入与本地可恢复运行时** — 原生支持 OpenAI、Anthropic、Google Gemini 与 OpenAI 兼容端点，配合本地 SQLite 持久化、崩溃原地恢复及[备份与恢复](docs/guides/BACKUP_RESTORE.md)。

---

## 文档

| 类别 | 文档 | 内容说明 |
|---|---|---|
| 日常工作流 | [`docs/guides/WORKFLOW.md`](docs/guides/WORKFLOW.md) | Workspace 分区、`Plan`/`Ask`/`Bypass` 权限模式、独立验证与 Diff 验收端到端示例 |
| 模型配置 | [`docs/guides/PROVIDERS.md`](docs/guides/PROVIDERS.md) | 三大原生协议族支持矩阵、`arbor.config.json` 配置、密钥管理与连通性测试 |
| 网络 | [`docs/guides/NETWORK_REQUIREMENTS.md`](docs/guides/NETWORK_REQUIREMENTS.md) | 网络模式、域名审批、代理设置与工作区可访问范围 |
| 备份与恢复 | [`docs/guides/BACKUP_RESTORE.md`](docs/guides/BACKUP_RESTORE.md) | 手动、定时与升级前备份，校验与恢复 |
| 环境排错 | [`docs/guides/TROUBLESHOOTING.md`](docs/guides/TROUBLESHOOTING.md) | Linux 下 `bwrap`/seccomp、`systemd --user`、网络代理、端口冲突与恢复排查 |
| 文档总览 | [`docs/README.md`](docs/README.md) | 用户指南、规范设计链、工程实践与决策记录完整索引 |
| 问题与目标 | [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) | 核心产品目标与规范设计链入口 |
| 系统架构 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 运行时边界、包依赖结构与实现导览 |
| 当前状态 | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) | 当前可执行能力基线与诚实的发布边界 |
| 贡献指南 | [`CONTRIBUTING.md`](CONTRIBUTING.md) | 本地开发配置、研发流程、必跑门禁与评审标准 |

<details>
<summary>治理、安全与社区规范</summary>

- [`GOVERNANCE.md`](GOVERNANCE.md) — 维护者权限、人工设计治理与分支保护机制
- [`SECURITY.md`](SECURITY.md) — 安全威胁模型、支持版本与私有漏洞披露方式
- [`SUPPORT.md`](SUPPORT.md) — 使用答疑、结构化 Issue 表单与支持路由
- [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — 社区行为规范与协作准则
- [`CHANGELOG.md`](CHANGELOG.md) — 版本发布历史与未发布变更
- [`docs/engineering/ci-architecture.md`](docs/engineering/ci-architecture.md) — PR / Main / Nightly / Release CI 流水线说明

</details>

---

Arbor 基于 [MIT 许可证](LICENSE) 开源发布。
