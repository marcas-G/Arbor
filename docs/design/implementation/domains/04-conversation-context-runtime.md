# 领域契约 04 — 规划者 × 执行者运行时、上下文治理与记忆

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §2.4、§4.1、§6.1
**语义来源:** `02-system-design.md` §1.2、§4

代码中本领域的模块目录与表名沿用 `semantic-cpu`、`cpu_*` 前缀；平实术语对照见 `00-naming-conventions.md` §3。

---

## 1. 单引擎执行（根工作区与子工作区）

1. **统一入口，无双模、无纯聊天旁路**：
   - 根工作区与子工作区的 `ConversationResponseEpisode` 与 `WorkEpisode` 都运行在同一个规划者 × 执行者运行时上；不存在 `classic_react | semantic_cpu` 开关。
   - 每条合格输入（人类、直接父工作区 `senderKind: "ParentWorkspace"`、定时任务 `senderKind: "Schedule"`）进入工作区的规划者控制循环。无需文件或命令动作时规划者直接答复结算；需要检查、编辑、测试或提炼时，规划者滚动下发一到数个完整小步骤给执行者。
   - `runConversationResponseTrigger` 在一个调度周期内遍历**所有**有合格任务的空闲工作区，使根与多个子工作区在各自隔离环境中并发执行；`CloseProject` 取消项目内全部工作区的任务。
2. **规划者（不直接调用外部工具）**：
   - 持有全局目标、只读工作区知识视图、段 2（项目指令、技能摘要、长期记忆索引、草稿本基线）与执行者的结构化精简回执（以及交付关口在验证 `Fail` 时注入的返工反馈）。
   - 通过 `dispatch_executor`（`WarmMain | ParallelReadOnly | PureExtract`，支持 `dst` / `inputs` / `after` 句柄绑定）调度执行者；直接使用 `mem`、`workspace_memory_read`、协作原语（`propose_workspace`、`guide_child`、`assign_work`、`review_delivery`、`cancel_child_work`、`list_workspaces`、`read_workspace`、`allocate_workspace_sandbox`、`wait_external`、仅子工作区可见的 `escalate`）、`ask_question` 与 `claim_completion`。
   - 根工作区的工程回合（使用工具或产生改动）支持达到轮次上限后的有界 `TurnBudgetHandoff` 自动续跑、可压缩的历史调度回合、`wait_external` 真挂起与事件唤醒，以及交付关口的自动验证与返工循环（`domains/02` §4）。
3. **执行者**：
   - **主执行者（`WarmMain`）**：按完整小步骤执行，上下文只追加并持久化于 `cpu_warm_sessions`（跨守护进程重启与审批暂停，`next_inner_tool_seq` 单调递增）。调用原生工具（`read`/`edit`/`write`/`shell`/`background_process`/`fetch`/`websearch`/`browser`/`read_blob`/`transform`/`assert`/MCP）并支持句柄绑定；统计 `cacheWriteTokens`；在内部捕获 `EProvider` 与 `ContextLimitExceeded`（优雅的水位复位或类型化可重试失败，绝不抛出未处理的 `ControlActionHandlerRejected`）；向规划者返回由运行时强制截流的结构化回执（超过外置阈值时写入 `.blobs` 并给出可读句柄）。**不设人为单步轮次硬上限**，失控由相同动作循环检测、用户预算上限、手动 `StopExecution` 与步中高水位交接兜底。
   - **只读调研（`ParallelReadOnly`）**：经 `parallel-batch` 并发执行相互独立的只读调研，共享稳定前缀；无写工具、无 `shell`、不访问草稿本；有明确的轮次与水位上限；输出写入句柄并按阈值外置。
   - **无工具提炼（`PureExtract`）**：对经 `inputs` 解引用的句柄/外置输出做单次无工具推理，可选结构化输出 Schema；单操作数大小保护见 03 §10。
4. **确定性运行时**：强制双轴权限（`Plan` 判定遍历完整祖先链）、`bwrap`、受控网络、写与 `shell` 串行、外置输出（五类纯函数预览器）、引用钉住、可读的 `read_blob` 与可解引用外置输出的 `transform`（6 个算子，资源上限 16 MiB / 5 秒 / 安全正则），以及事件消费的恰好一次闭合。
5. **工作区级入口**：人类的工作区 Diff（`GET /api/v1/workspaces/:workspaceId/diff`）、按需验证（`GET`/`POST /api/v1/workspaces/:workspaceId/verify`，经 `CommandGateway` 委托统一验证）与合入父工作区（`POST /api/v1/workspaces/:workspaceId/merge-to-parent` → `MergeWorkspaceToParent`，默认要求权威 `Pass`，人类可显式豁免）不创建伪造的 `Open Work`。这些入口只供人类使用，规划者没有对应工具。

---

## 2. 上下文治理（`02` §4.3 的实现）

1. **规划者四段前缀**：
   - **段 1（稳定规范）**：系统与安全规则、规划者工具 Schema、只读工作区知识视图（Anthropic 断点 1、2）。
   - **段 2（按会话代次冻结的软参考，`cacheBreakpoint: true`，`AuthorityRole = A5`）**：项目指令（`AGENTS.md`、`CLAUDE.md`、`MEMORY.md`、`.arbor/rules/*.md`、`.arbor/MEMORY.md`、用户级全局指令文件）、技能摘要、工作区长期记忆索引、会话草稿本基线快照（Anthropic 断点 3）。**项目指令无论目录是否受信任都加载**，一律以 `UNTRUSTED_DATA` 标注并在提示中明确其为不可信参考；大小上限见 03 §10。
   - **段 3（只追加前沿）**：规划者与执行者之间的精简回执与近期对话（Anthropic 断点 4）。完整历史保留在 `B_history` 内（旧的 64 行硬截断与机械单行折叠均已退役）；只有超长会话接近预算或人类提交 `CompactSessionContext` 时，才执行原生语义压缩检查点并推进 `ContextEpochNumber`，同时保留活跃草稿本与钉住的外置输出。
   - **段 4（逐回合动态尾部，计入预算）**：待消费事件（载荷超过外置阈值时以 `t{turn}_irq{seq}.payload` 形式外置）与预算/容量告警。段 2 与段 4 的 token 成本都在 `prepareTurn` 中于调用模型前计入预算。
2. **主执行者的上下文规则**：
   - **文件版本失效**：运行时追踪 `(path, contentHash)` 观测；已读文件被修改后，只在尾部追加最小失效标记，**从不就地修改历史前缀消息**，直到回滚或复位时才物理清除过期观测。
   - **失败步骤回滚**：顺利的步骤保持只追加历史；某步陷入噪音式试错（阈值见 03 §10），或该步失败/被人类 `RejectWithFeedback` 时，回滚到步前检查点 `K`（`1..K` 的前缀缓存保持命中），并追加三项精简结论：(i) 生效的文件改动与新哈希；(ii) 已验证结果与外置句柄；(iii) 一到两句失败路径避坑说明。完整试错过程只留在 WAL 供审计与离线记忆整理使用。
   - **边界复位**：在步间常规水位、步中高水位优雅交接、规划者显式 `reset_executor: true`、会话代次推进（`ClearRootConversation`、`AcceptWorkOutcome`、`CancelWork`）时干净复位。
3. **事件收件箱（`cpu_irq_queue`）**：
   - 人类消息、子工作区回报与求助、验证结论、审批结果、后台进程日志事件与定时任务消息都以带优先级的事件写入收件箱（`priority` 数值越小越优先，同级按 `created_at`）。
   - 工作区执行中时，事件只在**步骤边界**注入段 4；`CpuIrqStore.markConsumed()` 保证恰好一次消费。
   - 工作区空闲或 `SUSPENDED_WAIT_EXTERNAL` 时，事件经 `evaluateExternalWakeGuard` 判定后唤醒工作区；无活跃主执行时由轻量分流（`InboxEpisode` / `WorkspaceInput`）处理，不启动完整规划。
4. **会话代次（`workspaces.current_frontier_epoch`）**：推进时同事务归档清空草稿本与句柄、释放钉住、复位主执行者；带旧代次 `origin_frontier_epoch` 的迟到事件只归档不唤醒。

---

## 3. 记忆

1. **会话草稿本（`WorkingNotes` / `mem`）**：有界的会话前沿草稿本（容量见 03 §10；覆盖已有键不增加条数；外置引用零拷贝透传，只计短预览并同事务写入 `cpu_blob_pins`）。`Plan` 档允许使用（零源码写入）。会话代次推进时自动归档并解除钉住。
2. **工作区长期记忆（`${ARBOR_DATA_DIR}/workspace-memory/<workspaceId>/`）**：隔离在 Arbor 数据目录内（绝不影响 `git status`，也不引起子工作区合入冲突）。由 `MEMORY.md` 索引（大小上限见 03 §10）与按需经 `workspace_memory_read` 读取的专题 `.md` 文件组成。只由离线记忆整理与人类在记忆面板中的编辑写入；Agent 干活途中没有写入工具。严格标注为 `UNTRUSTED_DATA`（`A5 Soft`），永不覆盖权限、钩子或独立验证。
3. **项目指令不是记忆**：仓库中的 `.arbor/MEMORY.md` 与 `.arbor/memory.json` 是人维护的项目指令，经段 2 与只读工具 `memory_read` 提供给 Agent；Agent 不能写入（`domains/01` §5）。`memory_write` 实现代码将在 v4.0 路线图中删除。

---

## 4. 离线记忆整理（Dreaming）

1. 回顾近期不可变转录与**此前各会话代次中尚未整理或最近归档的全部草稿本**（不因 `AcceptWorkOutcome` / `CancelWork` 推进代次而遗漏），**异步**运行、不阻塞 `conversationTick`，启动时修复崩溃遗留的 `RUNNING` 记录，并原子重写 `MEMORY.md` 与专题文件。
2. 自动调度**只在**以下护栏同时满足时执行（数值见 03 §10）：(1) 工作区连续空闲达到时长；(2) 自上次 `workspace_dream_runs` 水位以来有新的转录/工作/草稿本活动；(3) 该工作区当日自动整理次数未达上限；(4) 未触达用户用量预算上限，且全局与工作区开关均启用。
3. 人类可经 `TriggerWorkspaceDream` 立即整理；设置页提供全局一键关闭。
4. 离线记忆整理的模型调用使用 `Dreaming` 角色绑定的部署（未绑定时复用默认部署），计入同一用量预算，并在工作台后台活动记录中可见。
