# Arbor 实现命名规范

**Version:** 4.0
**Depends on:** `03-detailed-implementation-design.md` (v4.0)

## 1. 目的

名称必须同时表明所属领域边界与实体的确切生命周期。工程师与 Agent 不需要了解阶段历史（`P1`–`P17`、`AH*`、`F*`、`wave*`、`batch*`）就能理解一个生产类型、模块、路由或界面文案。

v4.0 起，设计文档（`00`–`02`）使用平实的领域术语，不使用隐喻式命名；代码中已存在的隐喻式标识符（如 `semantic-cpu`、`cpu_registers`、`irq`）保持可用，**不强制改名**，但新增标识符应优先采用本文 §3 的平实命名。

## 2. 权威领域词表

| 权威名称 | 含义 | 禁用或退役的别名 |
|---|---|---|
| `Project` | 绑定规范化宿主目录的顶层容器 | `ConversationOnly` 项目、裸文件夹 |
| `Workspace` | 长期责任 × 双轴权限上限 × 隔离执行环境的统一单元（中文界面"工作区"） | `Agent` 实体、作名词的"分工"、界面文案"责任" |
| `WorkspaceIsolationRoot` | 工作区物理执行根（`ProjectRootDirect \| IsolatedGitWorktree \| IsolatedSnapshotCopy`） | 共享目录挖空的 `OwnershipRegion` |
| `Work` | 阶段成果契约（`Open \| Completed \| Cancelled`，另有 `SealedReadOnly` 元数据） | `Task`、`Ticket`、`Accepted-but-Open` |
| `Execution` | 可恢复运行片段（`ConversationResponseEpisode \| WorkEpisode \| InboxEpisode \| ExecutionBoundAgentBinding`） | `Coordination` 焦点、持久 `AgentId` |
| `Extension` | 扩展：Skills、项目指令、MCP 服务器、钩子、插件、定时任务、通知、外部集成 | "插件"泛指一切扩展（插件只指打包形式） |
| `ProjectInstructions` | 仓库中人维护的项目指令（`AGENTS.md`、`CLAUDE.md`、`.arbor/rules`、`.arbor/MEMORY.md`、`.arbor/memory.json`） | "项目记忆"、"Project Memory"（易与长期记忆混淆） |
| `WorkspaceLongTermMemory` | 数据目录中的工作区长期记忆（索引 + 专题），只由离线记忆整理与人类编辑写入 | Agent 实时写仓库的 `memory_write`、`MemoryId` |
| `BackgroundActivity` | 无人在场时由守护进程发起的活动（离线记忆整理、定时任务、通知投递、周期备份） | 无界后台轮询 |
| `WorkspaceSandboxAuthorization` | 工作区单一沙箱与网络授权账本（文件上限、网络模式、显式域名、`sshAgentForwarding`、来源与撤权/收紧锁） | 并行的 `WorkspaceNetworkGrant`、默认 `Enabled`、"有 SSH agent 就挂载" |
| `Approval` | 统一审批对象（命令 / 域名 / 工具 / 范围 / 拆分，经 `ResolveApproval` 裁决） | `ResolveExecutableApproval`、`ResolveControlApproval`（均退役为只读解码兼容） |
| `IndependentVerifier` | 在隔离副本中运行、只有只读工具与测试 `shell`、零共享的验证角色 | `VerificationRuntime` |
| `ChangesetDeliverable` | 子工作区不可变产出（`baseSnapshot → headSnapshot + changedPaths[]`） | 不绑定快照的标签式交付 |
| `WorkspaceKnowledgeView` | 工作区职责、决策与已验收成果的确定性只读投影 | 自由形式 `Memory` 聚合 |
| `WorkspacePermissionMode` | 轴 2 审批档位（`Plan \| Ask \| Bypass`） | 逐次人工 `DecideSandboxPolicy` |
| `AgentLoop` / `AgentLoopStep` | 一个 `Execution` 的完整驱动 / 一次可恢复迭代 | `AgentTurn`、`Turn`、`DecisionTurn`、`turnNo` |
| `ProviderTurn` | 一次逻辑模型调用（含副作用前的瞬断重试） | 泛称 `Turn` |
| `ToolInvocation` | 经工具运行时路由的一次可执行工具调用 | `Directive`、控制动作 |
| `AgentAction` | 解码后路由到应用/结算边界的控制动作 | `Directive` |

## 3. 平实术语与代码标识符对照

设计文档使用左列术语；右列为现有代码标识符。新增代码优先使用"建议的新标识符"列；该列为空表示沿用现有标识符。

| 设计术语（02） | 现有代码标识符 | 建议的新标识符 |
|---|---|---|
| 工作区执行架构（规划者 × 执行者 × 确定性运行时） | `semantic-cpu`、`Semantic-CPU` | `workspace-runtime` |
| 规划者 | `Planner` | |
| 执行者 / 主执行者 | `SemanticExecutor` / `WarmMainExecutor`、`WarmMain` | `Executor` / `MainExecutor` |
| 只读调研 | `ParallelReadOnlyExecutor`、`ParallelReadOnly` | `ReadOnlyResearch` |
| 无工具提炼 | `PureExtractExecutor`、`PureExtract` | `ToolFreeExtract` |
| 确定性运行时 | "OS 内核底座" | `DeterministicRuntime` |
| 外置输出 / 句柄 | `.blobs`、`BLOB_REF`、`RegisterSlot`、`cpu_registers`、SSA 寄存器 | `OffloadedOutput` / `OutputHandle` |
| 句柄单趟绑定 | `$ref` / `{{ref}}`、寄存器绑定 | |
| 引用钉住 | `cpu_blob_pins` | |
| 确定性数据算子 | `transform`（6 个 0-AI 算子） | |
| 会话草稿本 | `WorkingNotes`、`mem`、`local_plan` | `SessionNotes` |
| 事件收件箱 | `cpu_irq_queue`、IRQ、`Inbox`、`InboxEpisode` | `WorkspaceEventInbox` |
| 会话代次 | `frontier_epoch`、`current_frontier_epoch` | `SessionGeneration` |
| 失败步骤回滚 | 脏步冲刷、Pipeline Flush、Clean Commit | `FailedStepRollback` |
| 文件版本失效标记 | D-Cache 失效 | |
| 边界复位 | `reset_executor`、`warm_epoch` | |
| 交付关口 | OS 交付关口、`DeliveryGate` | |
| 变更集指纹 | `changesetDigest`、`changeset_digest` | |
| 离线记忆整理 | `Dreaming`、`DreamRun`、`workspace_dream_runs` | （界面保留"Dreaming"名称并附中文说明） |
| 静默等待 | `wait_external`、`SUSPENDED_WAIT_EXTERNAL` | |
| `shell` 串行且按非幂等处理 | Full Fence `BARRIER`、`non_idempotent = 1` | |
| 工作区协作协议 | W2W v1 | |
| 用量预算 | FinOps | `UsageBudget` |

## 4. 代码与传输命名规则

1. **新生产标识符不得带阶段或工单前缀**：不得以历史波次、阶段、批次或缺陷编号命名新模块、处理器、DTO 或枚举字面量（如 `v1-wave2-handlers`、`v1-batch4-*`、`F18VerificationSignalReconciliation`、`AH19*`）。既有历史数据库列或事件解码器只保留 `Legacy*` 只读兼容适配器。既有带批次前缀的文件在触及时顺带改名。
2. **动词约定**：
   - `build*`：组装应用或 Effect Layer 图；
   - `make*`：由显式依赖构造本地服务或命令处理器；
   - `resolve*`：确定性派生值（纯函数时 `R = never`）；
   - `record*`：持久化已确立的领域事实；
   - `execute*`：执行有副作用的运行时或沙箱操作；
   - `decode*`：无副作用地解析不可信的线上数据或模型输出。
3. **界面呈现**：不得把内部枚举字符串、工单编号、裸 UUID 或带前缀的机器 ID（`ws_*`、`wrk_*`、`exe_*`、`ver_*`）作为主要标题；渲染本地化 `zh-CN` / `en` 文案，机器 ID 收折为可复制徽章或可展开的技术详情。

## 5. 退役名称

以下名称不得出现在新写路径中（只读解码兼容除外）：`merge_child`、`initialPrompt`（子工作区委派）、`memory_write`、`accept_result`、`send_message`、`produce_deliverable`、`deliver`、`declare_dependency`、`resolve_work_blocker`、`spawn_agent`、`spawn_specialist`、`compute`、`update_plan`、`workspace-verify-agent`、`classic_react`、`ExecutionFocus`、`CoordinationCompleted`、`QueryCompleted`、`ConversationOnly`、`TrustedLocal`、`FullAccess`、`DecideSandboxPolicy`、`ResolveExecutableApproval`、`ResolveControlApproval`、`GrantPermission`、`RevokePermission`。
