# 日常工作流指南（Workspace 分区、权限模式与独立验证验收）

本指南面向日常使用 Arbor 的开发者，通过完整端到端流程说明如何划分 Workspace、切换 `Plan` / `Ask` / `Bypass` 权限模式，以及如何经由独立验证与 Diff 评审验收改动。

---

## 1. 核心概念速览

- **Project**：绑定到宿主机上的一个真实项目目录（如本地 Git 仓库）。
- **Workspace**：长期负责某块职责的隔离身份，而非一次性聊天会话。它持久化保存权限上限、审批模式、决策记录与任务历史。
  - **Root Workspace**：直连项目根目录（`ProjectRootDirect`），适合全局规划、任务拆解与最终把关。
  - **Child Workspace**：运行在独立隔离目录（Git 仓库默认使用 `IsolatedGitWorktree`，非 Git 目录使用 `IsolatedSnapshotCopy`），互不污染工作区文件。
  - **只读子 Agent（`spawn_agent`）**：用于临时并行调研或代码检索，严格只读、不持久化为 Workspace。
- **Work**：单个可验收的阶段性结果（状态：`Open` / `Completed` / `Cancelled`）。
- **Verification 与 Acceptance**：验证通过（`PASS`）≠ 任务完成（`Completed`）；改动必须经过显式验收（Root Work 仅人工验收，Child Work 由 Parent 验收并受变更集边界守卫）。

---

## 2. 端到端日常示例：并行开发并验收一个特性

### 步骤 1：启动服务并打开工作台

```bash
arbor open
# 或从源码运行：
node scripts/cli/start-user.mjs open
```

若尚未配置真实模型，浏览器会自动进入首次配置向导（见 [`PROVIDERS.md`](PROVIDERS.md)）；若 Linux 沙箱环境尚未初始化，可先运行：

```bash
arbor sandbox check
arbor sandbox setup
```

### 步骤 2：绑定项目并设定根工作区边界

1. 在工作台顶部项目切换器选择“新建项目”，绑定宿主机上的目标仓库目录。
2. 合格的 Linux 环境下，Arbor 会在创建 Project / Workspace 时自动建立当前边界内的 `WorkspaceWrite × Enabled` 沙箱基线，默认权限模式为 **`Ask`**。
3. 在 Root Workspace 对话框中描述需求（例如：“重构 auth token 刷新逻辑并补充回归测试，拆分为协议层与 UI 层两个并行任务”）。

### 步骤 3：合理选择 `Plan` / `Ask` / `Bypass` 权限模式

每个 Workspace 可独立切换审批模式，且**子工作区的权限上限绝不可超出父工作区当前上限**；用户对子工作区的撤销决定持续有效，父工作区不可自行绕过：

| 模式 | Agent 允许的行为 | 推荐场景 |
|---|---|---|
| **`Plan`** | 仅允许只读工具（`read`、`list`、`glob`、`grep`、`fetch` 等）与方案讨论；禁止修改文件与执行变更类 `shell` | 陌生代码库调研、重构方案评审、风险评估 |
| **`Ask`** *（默认）* | 在工作区沙箱边界内自主推进常规读写；涉及高风险命令、外发写操作或越界动作时暂停并弹出内联审批卡（支持“本工作区记住此类操作”） | 日常特性开发与受控并行委托 |
| **`Bypass`** | 在当前 OS 沙箱硬边界内免弹窗自主执行（仍受 `bwrap` + seccomp 物理隔离约束，且遇 `OutcomeUnknown` 仍会暂停等待人工确认） | 边界清晰、独立 worktree 隔离、靠最终 Diff 验收的 Child Workspace |

> **安全边界提示**：无论处于哪种模式，Arbor 均在 Linux OS 沙箱内执行命令，不提供无隔离裸跑模式；任何 `shell` 操作若在执行中断后进入 `OutcomeUnknown`，引擎严禁静默重放，必会挂起并产生关注事项（Attention）由你决定下一步。

### 步骤 4：并行拆分 Child Workspace 与人工干预

1. Root Workspace 将独立子任务分配给一个或多个 Child Workspace；每个 Child 在各自的 `git worktree` 或快照副本内修改代码与运行测试，彼此不冲突。
2. 当某个任务需要你的决策或发生阻塞时，页面顶部 **关注事项（Attention）** 会集中展示：
   - **审批请求**：直接在工作区内联审批卡中批准或拒绝，可选择单次生效或本工作区持久记住。
   - **纠偏（Steer）**：发现方向偏差时，直接在对应工作区发送纠偏指令，无需重开会话或丢失上下文。
   - **停止与重试**：可随时停止当前执行；排查并修复环境/依赖问题后，在原 Work 上显式触发重试，保留完整历史与审计链。

### 步骤 5：独立验证与 Diff 验收

1. Child 或 Root 完成实现并提交结果后，Arbor 会在 `${ARBOR_DATA_DIR}/verification-runs` 下创建一份**隔离临时副本**（包含获准未提交改动），启动独立验证器。
2. 独立验证器**仅拥有只读检查工具与测试 `shell` 权限**（绝无源码写工具），不会篡改原工作区文件；验证结束后自动清理临时副本并永久保留验证证据。
3. 打开工作区的 **Diff / 验收视图** 检查改动摘要、逐文件 Diff 与独立验证输出：
   - 若验证未通过或改动不符预期，发送纠偏指令继续迭代，或重新触发验证；
   - 确认无误后点击 **验收（Accept）**，Arbor 在单事务内原子闭合该 `Work` 并应用变更集。

---

## 3. 常用日常 CLI 速查

```bash
arbor open              # 启动后台服务并在浏览器打开工作台
arbor start / stop      # 手动启停后台守护进程
arbor doctor            # 一键检查构建产物、数据目录、模型配置与 Linux 沙箱状态
arbor models list       # 查看已配置的模型部署
arbor models test       # 实时测试当前模型连通性
arbor backup create <dir>  # 停机状态下创建一致性数据备份（见 BACKUP_RESTORE.md）
```
