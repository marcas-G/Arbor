# Arbor

[English](README.md) | **简体中文**

[![Arbor CI](https://github.com/marcas-G/Arbor/actions/workflows/ci.yml/badge.svg)](https://github.com/marcas-G/Arbor/actions/workflows/ci.yml)
[![Arbor CodeQL](https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml/badge.svg)](https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml)
[![Arbor Nightly](https://github.com/marcas-G/Arbor/actions/workflows/nightly.yml/badge.svg)](https://github.com/marcas-G/Arbor/actions/workflows/nightly.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24.21.0](https://img.shields.io/badge/Node.js-24.21.0-339933?logo=node.js&logoColor=white)](.nvmrc)
[![Version 1.0.0](https://img.shields.io/badge/version-1.0.0-0969da)](CHANGELOG.md)

Arbor 是开源的 Linux 优先、本机单用户 coding agent，围绕长生命周期的 **Workspace** 与 **Work** 组织工程任务。它在用户选择的项目目录中接入真实大模型 Provider，完成文件读取与修改、受隔离命令执行、构建与测试、独立验证、审批治理，以及中断和重启后的干净恢复。

Arbor 不是仅支持对话的壳应用。对话只是进入可审计工程工作台的入口；真实 Provider、显式权限上限、隔离执行根目录与持久化状态跃迁共同约束每一次工程动作。

---

## 核心词汇（v2.0）

```text
Workspace   长生命周期的责任主体，不是目录、会话或操作系统进程
Work        阶段性结果要求：Open、Completed 或 Cancelled
Execution   可恢复的执行片段；每个 Workspace 同一时刻仅有一个活动主执行
Agent       运行时执行角色，不是持久化的长期实体
核心不变量   Verification PASS != Parent Acceptance != Work Completed
```

---

## 核心能力与架构

- **Linux 优先单用户运行时（`v1.0.0`，SQLite schema `59`）**：
  - 基于 SQLite 与本地 Blob 的持久化存储（`arbor_release_lineage` 公开基线位于 schema `59`），提供跨进程写锁、离线副本升级以及备份/校验/恢复工具。
  - 进程执行默认采用 fail-closed 的 `NativeOsSupportedOnly` 模式，由 Linux `bwrap` + seccomp BPF 沙箱提供隔离（`adapters/sandbox-native-posix`）。未通过资格检查的环境保持 `Disabled` 并展示诊断信息，绝不静默退回宿主直接执行。
- **双轴 Workspace 权限模型与隔离执行根目录**：
  - 每个 Workspace 统一实施双轴权限上限（`Sandbox Ceiling × Plan/Ask/Bypass`）。在合格 Linux 环境中，新 Workspace 自动初始化边界内的 `WorkspaceWrite × Enabled` 基础能力与默认 `Ask` 权限模式。授权跨任务与重启持久有效；Parent 只能在其自身当前上限内分配；用户撤权持续生效直至用户显式恢复。
  - 执行根目录按角色隔离：Root Workspace 使用 `ProjectRootDirect`，Child Workspace 使用 `IsolatedGitWorktree` / `IsolatedSnapshotCopy`；临时子代理（`spawn_agent`）严格只读。
- **四协议真实 Provider 支持与首次模型配置**：
  - 首次启动的 `ModelSetupGate` 仅接受真实 Provider 配置，执行在线连通性检查后将凭据私有保存到本地（`0600` / `0700`）并重载进入工作台。配置缺失或失败时阻止启动任务；`adapters/provider-fake` 仅用于测试夹具，绝非运行时 fallback。
  - 内置四大原生协议适配器（`openai`、`openai-responses`、`anthropic`、`gemini`），覆盖 OpenAI、Anthropic、Google Gemini、DeepSeek、Qwen、OpenRouter 及通用 OpenAI-compatible 端点。
- **独立 Verification 与原子 Acceptance**：
  - 独立验证基于临时副本设计（`${ARBOR_DATA_DIR}/verification-runs`），仅开放只读工具与测试用 `shell`（禁止源码写入工具）。
  - `AcceptWorkOutcome` 在单一事务内原子完成 `Work`（Root Work 仅限人工验收；Child Work 由 Parent 验收并执行变更集范围守卫）。
- **Web 工作台与 CLI**：
  - `@arbor/web`：基于 React 19、TanStack Query、Tailwind CSS v4 与 Radix UI 构建的双语/双主题 Web 工作台，支持 WebSocket 实时失效刷新与 Attention/审批流程。
  - `arbor` CLI（`scripts/start-user.mjs`）：支持后台守护进程管理（`open`、`start`、`status`、`stop`、`doctor`）、环境资格检查与安装（`check-environment`、`install-environment`）、schema 升级（`upgrade`）以及用户数据备份恢复（`backup`、`verify-backup`、`restore`）。
- **六边形 Effect v4 包依赖图（DAG）**：
  - 包含 27 个 TypeScript 后端/共享包（`packages/*`、`adapters/*`、`apps/single-workspace`）与 `@arbor/web`（共 28 个 workspace 包），由 AST 架构测试（`pnpm architecture`）和生产导入审计（`scripts/governance/audit-imports.mjs`）强制守卫。

```text
                        ┌────────────────────────┐
                        │       apps/web         │
                        │ React 19 + Query + UI  │
                        └───────────┬────────────┘
                                    │ HTTP / WS
                        ┌───────────▼────────────┐
                        │ apps/single-workspace  │
                        │  composition + daemon  │
                        └─────┬────────────┬─────┘
                              │            │
                ┌─────────────▼─┐        ┌─▼──────────────────┐
                │  application  │        │ projection-runtime │
                │  & runtimes   │        └─────────┬──────────┘
                └───────┬───────┘                  │
                        │ ports                    │ ports
                ┌───────▼──────────────────────────▼──────────┐
                │                   ports                     │
                └───────┬──────────────────────────┬──────────┘
                        │                          │
                ┌───────▼───────┐        ┌─────────▼──────────┐
                │    domain     │        │     adapters/*     │
                │  (R = never)  │        │ SQLite/sandbox/LLM │
                └───────────────┘        └────────────────────┘
```

---

## 快速开始（从源码运行）

### 环境要求

- Linux（`x64` 或 `arm64`）
- Node.js `24.21.0`（固定于 [`.nvmrc`](.nvmrc) 与 [`.node-version`](.node-version)）
- `pnpm 12.4.2`（通过 [`package.json`](package.json) 的 `packageManager` 字段固定）

### 安装与构建

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @arbor/web build
```

### 本地运行

```bash
# 用户后台启动入口（自动初始化 XDG 用户数据目录并打开浏览器工作台）
node scripts/start-user.mjs open

# 增量开发模式（TypeScript 构建 + daemon + Vite 热重载前端）
pnpm dev

# 本地前台 daemon（要求数据库已预先初始化）
pnpm start
```

> **提示：** 首次启动后请在 Web 界面配置真实模型 Provider，连通性检查通过后即可进入工作台选择或创建项目目录。`ARBOR_DB`、`ARBOR_CONFIG`、`ARBOR_PROJECT_ROOT` 及端口参数仅用于测试或高级部署，不是普通用户的默认启动步骤。

### 备份与恢复

执行备份前请先停止 Arbor。备份会一并保存 SQLite 数据库、内容 Blob 与项目目录登记（项目源码、Provider API 密钥和独立沙箱授权文件需单独保存，详见 [`docs/BACKUP_RESTORE.md`](docs/BACKUP_RESTORE.md)）：

```bash
node scripts/start-user.mjs backup --to /path/to/backup-dir
node scripts/start-user.mjs verify-backup --from /path/to/backup-dir
node scripts/start-user.mjs restore --from /path/to/backup-dir --data-dir /path/to/new-data-dir
```

### 验证与测试命令

```bash
# 完整本地静态、单测、架构与 Web 门禁
pnpm check

# 分项检查
pnpm lint
pnpm typecheck
pnpm architecture
pnpm test
pnpm --filter @arbor/web typecheck
pnpm --filter @arbor/web build
pnpm --filter @arbor/web test

# 完整发布门禁（pnpm check + 真实进程功能测试套件）
pnpm check:release
```

关于当前可执行状态、`v2.0` 收敛边界以及 Linux 发行资格验证证据，请参阅 [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) 与 [`docs/RELEASE_PROGRESS.md`](docs/RELEASE_PROGRESS.md)。

---

## 文档导航

| 类别 | 文档 | 说明 |
|---|---|---|
| 文档总览 | [`docs/README.md`](docs/README.md) | 产品、设计、工程规范与决策记录完整索引 |
| 冻结设计链（v2.0） | [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) | 权威问题与目标定义，以及 `00`–`03` 规范设计链入口 |
| 系统架构 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 当前实现导览、运行时边界与包依赖图概览 |
| 当前状态 | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) | 可执行基线、schema `59` 现状与诚实的资格边界 |
| CI 架构 | [`docs/engineering/ci-architecture.md`](docs/engineering/ci-architecture.md) | 基于影响面的 PR / Main / Nightly / Release 流水线与分片设计 |
| 贡献指南 | [`CONTRIBUTING.md`](CONTRIBUTING.md) | 变更生命周期、必跑门禁与评审规范 |
| 仓库治理 | [`GOVERNANCE.md`](GOVERNANCE.md) | 权威地图、人工设计治理流程与线上分支保护 |
| 安全策略 | [`SECURITY.md`](SECURITY.md) | 支持版本、安全边界与私有漏洞披露渠道 |
| 变更日志 | [`CHANGELOG.md`](CHANGELOG.md) | 版本发布历史（`[1.0.0]` 与 `[Unreleased]`） |
| 支持渠道 | [`SUPPORT.md`](SUPPORT.md) | 使用答疑、结构化 Issue 表单与安全上报路由 |
| 行为准则 | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | Contributor Covenant v2.1 社区规范 |
| 许可证 | [`LICENSE`](LICENSE) | MIT 许可证 |

---

## 许可证

Arbor 采用 [MIT 许可证](LICENSE)。发行物捆绑的 Node.js 及第三方依赖保留其各自许可证。
