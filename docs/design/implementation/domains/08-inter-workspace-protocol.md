# Domain Contract 08 — Inter-Workspace Communication Protocol (`W2W v1`)

**Version:** 3.1
**Owner:** `03-detailed-implementation-design.md` §3.2, §4.1
**Complements:** `domains/01-workspace-and-isolation.md`, `domains/02-work-verification-acceptance.md`, `domains/04-conversation-context-runtime.md`

---

## 1. 严格树形拓扑与作用域边界

1. **严格树形边约束**：工作区之间只允许沿直接父子树边通信（`Parent ↔ Direct Child`），以及外边界 `Human ↔ Active Workspace`（Root 或 Child 统一对话流）与 `Runtime → Direct Parent Workspace`。
2. **禁止兄弟私聊与跨兄弟依赖声明**：模块间协调或契约冲突一律通过 `Escalate` 上报共同的直接父工作区裁决与统筹（父节点可选择通过 `Guide` / `initialPrompt` / `Assign` 改派并通过基线同步分发结果）；新写路径不再向模型暴露兄弟间 `send_message` 或跨兄弟 `declare_dependency`。
3. **结构化子 `Work` 统一委派（默认路径，确保自动验证与 Diff 闭环）**：
   - **L0→L1 架构审批边界始终保留**：无论工作区处于 `Plan`、`Ask` 或 `Bypass` 模式，L0 根工作区调用 `propose_workspace` 始终生成 `FormationProposal` 交由人类 `RecordDecision(Approve)` 审批；已批准的 L1+ 子工作区可在自身责任范围与权限上限内自主拆分 L2+。
   - **子工作区委派一律绑定结构化 `Work` 契约与雇主控制防重复验证**：`propose_workspace` 激活后与父级委派统一创建/绑定结构化 `Work`（`WorkEpisode`；若调用方传入 `initialPrompt` 则自动封装为初始 `Work` 契约以保持向后兼容），确保子工作区天然享有 `GoalDirected` 防停摆、超轮次自动续跑、工作区内写文件免弹窗与 `readyResults` 结构化 Diff 交付；父工作区作为雇主通过 `requireVerification` 显式决定该子任务是在子层独立验收（`true`，验证失败留在子层返工，`Pass` 凭证按 `changesetDigest` 绑定避免父级重复验）还是默认合入父工作区后由父级统一集成验收（`false`）；
   - 父工作区调用 `guide_child` 时，对存在活跃 `Open Work` 的子工作区走 `SteerWork`（`ReplyOrGuidance` 保持 `WorkRevision` 不变；`ContractAmendment` 推进 `WorkRevision + 1`），对无活跃 `Open Work` 的子工作区自动建立/启动新结构化 `Work` 并同步父基线；
   - **受控合入与基线同步**：`review_delivery(Accept)` 经 `AcceptWorkOutcome` 在校验范围与验证要求后原子合入父工作区并同步推进子工作区 Git `baseCommitSha`；`merge_child` 接受不透明 `wref_...`（兼容 `ws_...`）并在目标任务要求验证时校验 `changeset_digest` 权威 `Pass` 记录（允许人类显式覆盖）；遇到合并冲突时向父工作区暴露结构化冲突摘要以便返工对齐。
4. **组织治理动作与通信协议解耦**：创建/退役工作区（`propose_workspace` / `RetireChildWorkspace`）与分配沙箱上限（`allocate_workspace_sandbox`）属于组织结构与权限治理，不属于工作区通信消息原语；其中 `allocate_workspace_sandbox` 严格拒绝已过期或非法的 `expiresAt`（避免静默写入失效授权）。

---

## 2. 统一不可变信封（`WorkspaceEnvelopeV1`）

所有跨工作区事实投递与运行时告警统一采用 `WorkspaceEnvelopeV1`（`protocolVersion: "w2w/1"`）建模：

- `envelopeId`: 唯一信封标识
- `protocolVersion`: `"w2w/1"`
- `fromWorkspaceId` / `toWorkspaceId`: 严格校验为直接父子边
- `direction`: `"Downward" | "Upward" | "SystemToParent" | "HumanToRoot"`
- `kind`: 闭合 7 原语 `"Assign" | "Guide" | "Review" | "Cancel" | "Deliver" | "Escalate" | "Alert"`
- `correlationId` / `causationId`: 串联同一任务与阻塞因果链
- `workId?` / `workRevision?`: 精确绑定的工作项与契约版本
- `payload`: 按 `kind` 强类型判别的结构化载荷

---

## 3. 四下行 + 三上行协议原语矩阵

| 动词 | 方向 | 触发主体 | 核心语义与事务副作用 | 后置状态 |
|---|---|---|---|---|
| **`Assign`** | 父 → 子 | Parent (`assign_work`) | 下发新 `Work`；自动将父工作区最新基准同步至子隔离工作目录；支持 `RootConversation`、`WorkEpisode` 与 `InboxEpisode` | 子 `Work` 为 `Open` 并可被调度 |
| **`Guide`** | 父 → 子 | Parent (`guide_child`) | 答复子阻塞求助或直接下达指令：当目标直接子工作区无 `Open Work` 时，自动同步父基线并将指令直接投递至子工作区统一对话流（`SubmitHumanMessage`，`principal = "workspace:<parentWorkspaceId>"`，`senderKind: "ParentWorkspace"`）；当存在 `Open Work` 时沿用既有 `SteerWork`（`ReplyOrGuidance` 保持 `WorkRevision` 不变；`ContractAmendment` 推进 `WorkRevision + 1`），同步基线、清理阻塞并唤醒子工作区 | 子工作区携带新指令在统一对话流或原 `Work` 中推进 |
| **`Review`** | 父 → 子 | Parent (`review_delivery`) | 针对已通过独立验证 `Pass` 的子成果执行 `Accept`（范围守卫检查 + 原子合并变更集、推进子 Git `baseCommitSha` 并完结子 `Work`）或 `Rework`（附带修改意见打回同一 `Work` 并立即唤醒子工作区返工）；`InboxEpisode` 未显式 `Review` 时不吞掉待审 `Deliver` 信封 | `Accept` → `Completed`；`Rework` → 子继续修复 |
| **`Cancel`** | 父 → 子 | Parent (`cancel_child_work`) | 终止进行中或阻塞中的子 `Work`（调用 `CancelWork` 置 `Cancelled` 并清理等待）；可选同步退役并零污染清理子隔离工作区 | `Cancelled`（或 `Retired`） |
| **`Deliver`** | 子 → 父 | Runtime（`VerificationConcluded(Pass)` 后自动签发） | 固化不可变 `Changeset` 与验证摘要进入父收件箱（`envelopeKind = "Deliver"`）；本地验证 `Fail` 留在子节点内部返工，绝不上行 | 等待父节点 `Review` |
| **`Escalate`** | 子 → 父 | Child (`escalate`) | 子节点在 `RootConversation`、`WorkEpisode` 或 `WorkspaceInput` 中遇到本层无法消解的认知、契约或权限阻碍时主动挂起上报（`Root Workspace` 过滤此工具），强制携带 `category`（`NeedClarification \| NeedDecision \| NeedAuthority \| ContractConflict \| TrialExhausted`）、`summary`、`triedSummary` 与可选 `evidenceRefs` | 子挂起等待，唤醒父节点收件箱 |
| **`Alert`** | 运行时 → 父 | Runtime（预调度 / 验证 / 执行边界自动签发） | 当子节点遭遇 `SandboxPolicyBlocked`、`SandboxAuthExpired`、`ProviderUnavailable`、`VerificationUnknown` 或 `OutcomeUnknown` 时，运行时自动生成标准告警发往父节点并触发父节点唤醒，禁止静默死锁 | 父节点感知异常并可介入治理或上报人类 |

---

## 4. 单一顺序化入箱与唤醒管线

1. **全路径顺序化入箱**：所有 `Deliver`、`Escalate`、`Alert` 与答复引导均通过单调递增的收件箱序列号（`admitUpsertSequenced`）写入 `inbox_entries`，持久化强类型 `envelopeKind` 与 `correlationId`，彻底消除靠 `child-result:` / `msg:` / `dep-request:` 字符串前缀做条件分流的脆性耦合。
2. **统一唤醒语义（`EnvelopeArrived`）**：任何顺序化信封入箱后携带 `inboxSequence` 进入统一唤醒消费者；同一信号路径同时负责：
   - 清理目标工作区正在挂起等待的 `InboxAdvanced` 条件（无论来自 `WorkBlocked`、`DecisionRequest`、`Deliver` 还是 `Guide`）；
   - 驱动空闲父/子工作区的调度重评估进入 `InboxEpisode` 或恢复 `WorkEpisode`。
3. **跨 Episode 能力一致性**：只要当前工作区是目标子工作区的直接合法父节点，无论其当前运行在 `RootConversation`、`WorkEpisode` 还是 `InboxEpisode`，下行协议动作（`assign_work`、`guide_child`、`review_delivery`、`cancel_child_work`）均保持同一权威边界与校验语义。
4. **结构化拒绝契约（`W2WProtocolError`）**：协议拒绝统一返回 `{ code, reason, allowedNextActions, doNotMutate }` 语义，明确指示模型可调用的下一步并禁止误改无关沙箱授权。

---

## 5. `wait_external` 静默等待、五重防 Ping-Pong 与 `frontier_epoch` 防幽灵复活

1. **`wait_external` 与人类 Attention 队列彻底解耦**：
   - 父工作区 `Planner` 在派发直接子工作区后可调用原生控制工具 `wait_external`（`watchWorkspaces[]`, `wakePolicy: "ANY" | "ALL"`），同事务提交包回报并将 `cpu_runs.status` 置为 **`SUSPENDED_WAIT_EXTERNAL`**（**不生成人类 Attention 红点、0 空闲 LLM 调用、0 轮询**）；
   - `wakePolicy = "ALL"` 暂存常规 `Report`/`Deliver` 凑齐后一次唤醒，但任一子工作区发出 `Escalate` 或 `Alert` 立即打破 `ALL` 抢占唤醒以杜绝死锁；
   - `TreeViewNode` 为 `SUSPENDED_WAIT_EXTERNAL` 呈现柔和无红点的“等待子工作区中”状态。
2. **五重防 Ping-Pong 死循环铁律**：
   - 仅当 `senderKind === "ParentWorkspace"` 的子对话结算或子 `Work` 验证 `Pass`（`Deliver`）时单向上行汇报，父消费后绝不自动回发；
   - `dedup_key = sha256("settlement-report", childWorkspaceId, childJob.messageId)` 在 `inbox_entries` 与 `cpu_irq_queue(UNIQUE(workspace_id, dedup_key))` 双重幂等去重；
   - 入队载荷 `> 4 KiB` 统一走 `.blobs` 截流 + `cpu_blob_pins(IRQ_PAYLOAD)` + `Previewer`，消费时分配 `t{turn}_irq{seq}.payload`；
   - 独立验证 `Fail` 留在子工作区内部以 P1 `IRQ` 唤醒返工，绝不上行惊动父工作区；
   - 同 `(parentWorkspaceId, childWorkspaceId, correlationId)` 连续 `Rework`/`Escalate` 达 `MAX_W2W_ROUNDTRIPS = 5` 熔断转交人类 `Attention`。
3. **`origin_frontier_epoch` 防幽灵复活与三分支异步中断语义**：
   - 所有下行委派（`propose_workspace` / `guide_child` / `assign_work`）强制携带父工作区当前 `origin_frontier_epoch` 并在子汇报/交付时原样回带：
     - **分支 1（等待中收到 `guide_child` 或人类新消息）**：`ConversationResponseEpisode` 干净结算旧挂起 `Execution`（保持 `frontier_epoch` 与草稿/寄存器不变）并由唯一新执行承接，不误杀运行中孙工作区；`WorkEpisode` 走 `SteerWork` 原位唤醒；
     - **分支 2（等待中人类执行 `ClearRootConversation`）**：单事务递增 `frontier_epoch + 1`、归档旧草稿/寄存器、解 Pin 并复位主 Executor；后续到达的旧纪元子回报检出 `origin_frontier_epoch !== current_frontier_epoch` 时**严禁自动复活旧会话或触发后台 LLM**，仅在收件箱/树中呈现待人工处理；
     - **分支 3（等待中人类执行撤权 `HumanRevoked`）**：清空失效 `wait_watch_workspaces_json` 转 `ReadmissionHold(HUMAN_REVOKED)`，按单调上限级联停止越权子/孙执行，且在 `hasHumanRevoked(Parent) === true` 时将子 `Alert` 直接透传上浮人类，0 无效模型调用。

---

## 6. 2B 模型控制工具面与历史只读兼容

1. **面向模型的新写控制面收口**：
   - `Planner`（主对话与主任务）及 `WorkspaceInput` 统一暴露清晰强类型的原生 W2W 控制工具：`propose_workspace`、`assign_work`、`guide_child`、`review_delivery`、`merge_child`、`cancel_child_work`、`wait_external`、`escalate`（对 `Root Workspace` 隐藏）；外部独立验收 Agent 严格位于工作区 Semantic-CPU 之外，不作为 Planner 工具暴露。
   - `send_message`、`accept_result`、`produce_deliverable`、`deliver`、`declare_dependency` 与 `resolve_work_blocker` 从面向模型的新写工具目录退休。
2. **只读历史回放保证**：旧版指令名、事件负载与命令编解码器作为历史兼容与审计只读路径完整保留，不得破坏现有 SQLite Schema 59 → 60 历史记录。
