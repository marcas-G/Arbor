# Domain Contract 08 — Inter-Workspace Communication Protocol (`W2W v1`)

**Version:** 2.0
**Owner:** `03-detailed-implementation-design.md` §3.2, §4.1
**Complements:** `domains/01-workspace-and-isolation.md`, `domains/02-work-verification-acceptance.md`, `domains/04-conversation-context-runtime.md`

---

## 1. 严格树形拓扑与作用域边界

1. **严格树形边约束**：工作区之间只允许沿直接父子树边通信（`Parent ↔ Direct Child`），以及外边界 `Human ↔ Root Workspace` 与 `Runtime → Direct Parent Workspace`。
2. **禁止兄弟私聊与跨兄弟依赖声明**：模块间协调或契约冲突一律通过 `Escalate` 上报共同的直接父工作区裁决与统筹（父节点可选择通过 `Guide` / `Assign` 改派并通过基线同步分发结果）；新写路径不再向模型暴露兄弟间 `send_message` 或跨兄弟 `declare_dependency`。
3. **组织治理动作与通信协议解耦**：创建/退役工作区（`propose_workspace` / `RetireChildWorkspace`）与分配沙箱上限（`allocate_workspace_sandbox`）属于组织结构与权限治理，不属于工作区通信消息原语；其中 `allocate_workspace_sandbox` 严格拒绝已过期或非法的 `expiresAt`（避免静默写入失效授权）。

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
| **`Guide`** | 父 → 子 | Parent (`guide_child`) | 答复子阻塞求助或中途纠偏：`ReplyOrGuidance` 保持 `WorkRevision` 不变；`ContractAmendment` 推进 `WorkRevision + 1`；自动同步最新基线、清理对应阻塞与等待并唤醒子工作区 | 子工作区携带新指令原地恢复推进 |
| **`Review`** | 父 → 子 | Parent (`review_delivery`) | 针对已通过独立验证 `Pass` 的子成果执行 `Accept`（范围守卫检查 + 原子合并变更集并完结子 `Work`）或 `Rework`（附带修改意见打回同一 `Work` 并立即唤醒子工作区返工） | `Accept` → `Completed`；`Rework` → 子继续修复 |
| **`Cancel`** | 父 → 子 | Parent (`cancel_child_work`) | 终止进行中或阻塞中的子 `Work`（调用 `CancelWork` 置 `Cancelled` 并清理等待）；可选同步退役并零污染清理子隔离工作区 | `Cancelled`（或 `Retired`） |
| **`Deliver`** | 子 → 父 | Runtime（`VerificationConcluded(Pass)` 后自动签发） | 固化不可变 `Changeset` 与验证摘要进入父收件箱（`envelopeKind = "Deliver"`）；本地验证 `Fail` 留在子节点内部返工，绝不上行 | 等待父节点 `Review` |
| **`Escalate`** | 子 → 父 | Child (`escalate`) | 子节点遇到本层无法消解的认知、契约或权限阻碍时主动挂起上报，强制携带 `category`（`NeedClarification \| NeedDecision \| NeedAuthority \| ContractConflict \| TrialExhausted`）、`summary`、`triedSummary` 与可选 `evidenceRefs` | 子挂起等待，唤醒父节点收件箱 |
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

## 5. 2B 模型控制工具面与历史只读兼容

1. **面向模型的新写控制面收口**：
   - `RootConversation`、`WorkspaceWork` 与 `WorkspaceInput`（`InboxEpisode`）统一暴露清晰可判别的 W2W 通信工具：`assign_work`、`guide_child`、`review_delivery`、`cancel_child_work`、`escalate`（下行组视场景开放；上行 `escalate` 供子工作区主动上报）。
   - `send_message`、`accept_result`、`produce_deliverable`、`deliver`、`declare_dependency` 与 `resolve_work_blocker` 从面向模型的新写工具目录退休。
2. **只读历史回放保证**：旧版指令名、事件负载与命令编解码器作为历史兼容与审计只读路径完整保留，不得破坏现有 SQLite Schema 59+ 历史记录。
