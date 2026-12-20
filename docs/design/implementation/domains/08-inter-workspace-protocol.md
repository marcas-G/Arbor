# 领域契约 08 — 工作区协作协议

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §3、§4.1
**语义来源:** `02-system-design.md` §2.2–2.3、§4.3
**相关契约:** `domains/01`、`domains/02`、`domains/04`

代码中本协议的版本标识为 `w2w/1`（历史称 W2W v1），保持不变。

---

## 1. 严格树形拓扑与作用域

1. **严格树形边**：工作区之间只沿直接父子边通信（父 ↔ 直接子），外加外边界"人类 ↔ 活跃工作区"（根或子的统一对话流）与"运行时 → 直接父工作区"。
2. **禁止兄弟私聊与跨兄弟依赖声明**：模块间协调或契约冲突一律经 `Escalate` 上报共同的直接父工作区裁决（父工作区可经 `Guide` / `Assign` 改派并经基线同步分发结果）；新写路径不向模型暴露兄弟间 `send_message` 或跨兄弟 `declare_dependency`。
3. **子工作区委派一律为结构化 `Work`**：
   - **根工作区首次拆分始终需人类批准**：无论处于 `Plan`、`Ask` 或 `Bypass`，根工作区调用 `propose_workspace` 都生成 `FormationProposal` 交由人类 `RecordDecision(Approve)`；已批准的子工作区可在自身责任范围与权限上限内自主继续拆分。
   - `propose_workspace` 激活时同事务创建首个结构化 `Work`（不再接受 `initialPrompt`；历史记录只读解码为初始 `Work`），子工作区因此天然具备目标驱动防停摆、超轮次续跑、工作区内写文件免弹窗与结构化 Diff 交付。父工作区作为雇主经 `requireVerification` 决定子任务在子层独立验证（`true`：失败留在子层返工，`Pass` 凭证按变更集指纹绑定，避免父层重复验证）还是合入父层后统一集成验证（`false`，默认）。
   - 父工作区调用 `guide_child` 时：子工作区有活跃 `Open Work` → 走 `SteerWork`（方向提示保持 `WorkRevision`；契约修订推进 `WorkRevision + 1`）；无活跃 `Open Work` → 以该指令创建新的结构化 `Work` 并同步父基线（等同 `Assign`）。
   - **合入只经交付审阅**：`review_delivery(Accept)` 经 `AcceptWorkOutcome` 在校验范围与验证要求后原子合入父工作区并推进子工作区 `baseCommitSha`；`review_delivery(Rework)` 经 `RequestWorkRework` 打回。合并冲突时向父工作区返回结构化冲突摘要。`merge_child` 已退役。
4. **组织治理与通信解耦**：创建/退役工作区（`propose_workspace` / `RetireChildWorkspace`）与分配沙箱上限（`allocate_workspace_sandbox`）属于组织与权限治理，不是通信原语。`allocate_workspace_sandbox` 只能在父工作区自身有效上限内分配（含网络模式与以 `ParentDelegation` 下放的网络放宽，见 `domains/03` §3.1），存在 `HumanRevoked` 锁时拒绝，并严格拒绝已过期或非法的 `expiresAt`。

---

## 2. 统一不可变信封（`WorkspaceEnvelopeV1`）

所有跨工作区事实投递与运行时告警统一用 `WorkspaceEnvelopeV1`（`protocolVersion: "w2w/1"`）建模：

- `envelopeId`：唯一信封标识
- `protocolVersion`：`"w2w/1"`
- `fromWorkspaceId` / `toWorkspaceId`：严格校验为直接父子边
- `direction`：`"Downward" | "Upward" | "SystemToParent" | "HumanToRoot"`
- `kind`：闭合的 7 种原语 `"Assign" | "Guide" | "Review" | "Cancel" | "Deliver" | "Escalate" | "Alert"`
- `correlationId` / `causationId`：串联同一任务与阻塞因果链
- `workId?` / `workRevision?`：精确绑定的工作项与契约版本
- `originFrontierEpoch`：发起方父工作区的会话代次（§5.3）
- `payload`：按 `kind` 强类型判别的结构化载荷

---

## 3. 四种下行 + 三种上行原语

| 原语 | 方向 | 触发 | 语义与事务副作用 | 后置状态 |
|---|---|---|---|---|
| **`Assign`** | 父 → 子 | 父（`assign_work`） | 下发新 `Work`，自动把父工作区最新基线同步到子隔离目录；在根对话、`WorkEpisode` 与 `InboxEpisode` 中均可用 | 子 `Work` 为 `Open` 并可调度 |
| **`Guide`** | 父 → 子 | 父（`guide_child`） | 答复子工作区求助或下达指令（§1.3）；同步基线、清除阻塞并唤醒子工作区 | 子工作区在原 `Work` 或新 `Work` 中推进 |
| **`Review`** | 父 → 子 | 父（`review_delivery`） | 对满足验证要求的子成果执行 `Accept`（范围守卫 + 原子合并 + 推进子 `baseCommitSha` + 完成子 `Work`）或 `Rework`（附意见打回同一 `Work` 并唤醒）；`InboxEpisode` 未显式 `Review` 时不吞掉待审 `Deliver` | `Accept` → `Completed`；`Rework` → 子继续修复 |
| **`Cancel`** | 父 → 子 | 父（`cancel_child_work`） | 终止进行中或阻塞中的子 `Work`（`CancelWork` 置 `Cancelled` 并清理等待）；可选同时退役并零污染清理子隔离工作区 | `Cancelled`（或 `Retired`） |
| **`Deliver`** | 子 → 父 | 运行时（满足验证要求后自动签发） | 固化不可变变更集与验证摘要进入父收件箱；本地验证 `Fail` 留在子工作区内部返工，绝不上行 | 等待父工作区 `Review` |
| **`Escalate`** | 子 → 父 | 子（`escalate`） | 子工作区遇到本层无法消解的认知、契约或权限阻碍时挂起上报（根工作区无此工具），必须携带 `category`（`NeedClarification \| NeedDecision \| NeedAuthority \| ContractConflict \| TrialExhausted`）、`summary`、`triedSummary` 与可选 `evidenceRefs` | 子挂起等待，唤醒父工作区 |
| **`Alert`** | 运行时 → 父 | 运行时（调度 / 验证 / 执行边界） | 子工作区遭遇 `SandboxPolicyBlocked`、`SandboxAuthExpired`、`ProviderUnavailable`、`VerificationUnknown` 或 `OutcomeUnknown` 时自动告警并唤醒父工作区，禁止静默死锁。子工作区的待审批事项（含域名审批）不经 `Alert` 上行，直接进入人类待处理事项 | 父工作区感知异常，可介入或上报人类 |

---

## 4. 顺序化入箱与唤醒

1. **全路径顺序化入箱**：所有 `Deliver`、`Escalate`、`Alert` 与答复引导经单调递增的收件箱序列号（`admitUpsertSequenced`）写入 `inbox_entries`，持久化强类型 `envelopeKind` 与 `correlationId`，不再靠字符串前缀条件分流。
2. **统一唤醒（`EnvelopeArrived`）**：信封入箱后携带 `inboxSequence` 进入统一唤醒消费者，同时负责清除目标工作区的 `InboxAdvanced` 等待条件，并驱动空闲父/子工作区重新调度进入 `InboxEpisode` 或恢复 `WorkEpisode`。执行中的工作区则经事件收件箱在步骤边界吸收（`domains/04` §2.3）。
3. **跨回合能力一致**：只要当前工作区是目标子工作区的直接合法父工作区，无论运行在根对话、`WorkEpisode` 还是 `InboxEpisode`，下行原语（`assign_work`、`guide_child`、`review_delivery`、`cancel_child_work`）保持同一权威边界与校验。
4. **结构化拒绝（`W2WProtocolError`）**：协议拒绝统一返回 `{ code, reason, allowedNextActions, doNotMutate }`，明确模型可调用的下一步并禁止误改无关授权。

---

## 5. 静默等待、防乒乓与会话代次

1. **静默等待与人类待处理事项解耦**：
   - 父工作区规划者派发直接子工作区后可调用 `wait_external`（`watchWorkspaces[]`，`wakePolicy: "ANY" | "ALL"`），同事务提交回报并把 `cpu_runs.status` 置为 **`SUSPENDED_WAIT_EXTERNAL`**（**不生成红点、零空闲模型调用、零轮询**）。
   - `wakePolicy = "ALL"` 暂存常规回报/交付，凑齐后一次唤醒；任一子工作区发出 `Escalate` 或 `Alert` 立即打破 `ALL` 抢占唤醒，杜绝死锁。
   - 工作区树为 `SUSPENDED_WAIT_EXTERNAL` 呈现柔和、无红点的"等待子工作区中"状态。
2. **防乒乓规则**：
   - 只有 `senderKind === "ParentWorkspace"` 的子对话结算或子 `Work` 交付时单向上行汇报，父工作区消费后不自动回发；
   - `dedup_key = sha256("settlement-report", childWorkspaceId, childJob.messageId)` 在 `inbox_entries` 与 `cpu_irq_queue(UNIQUE(workspace_id, dedup_key))` 双重幂等去重；
   - 入队载荷超过外置阈值时外置并钉住（`cpu_blob_pins(IRQ_PAYLOAD)`），消费时分配 `t{turn}_irq{seq}.payload` 句柄；
   - 独立验证 `Fail` 留在子工作区内部以高优先级事件唤醒返工，不上行；
   - 同一 `(parentWorkspaceId, childWorkspaceId, correlationId)` 连续 `Rework` / `Escalate` 达到 `MAX_W2W_ROUNDTRIPS = 5` 时熔断，转交人类待处理事项。
3. **会话代次防幽灵复活**：所有下行委派（`propose_workspace` / `guide_child` / `assign_work`）携带父工作区当前 `originFrontierEpoch`，子工作区汇报/交付时原样回带：
   - **等待中收到 `guide_child` 或人类新消息**：对话回合干净结算旧的挂起 `Execution`（会话代次、草稿本与句柄不变）并由唯一新执行承接，不误杀运行中的孙工作区；`WorkEpisode` 经 `SteerWork` 原位唤醒；
   - **等待中人类执行 `ClearRootConversation`**：单事务推进会话代次、归档旧草稿本与句柄、解除钉住并复位主执行者；之后到达的旧代次回报（`originFrontierEpoch !== current_frontier_epoch`）**不得自动复活旧会话或触发后台模型调用**，只在收件箱与树中呈现待人工处理；
   - **等待中人类撤权（`HumanRevoked`）**：清除失效的等待监视列表，转 `ReadmissionHold(HUMAN_REVOKED)`，按单调上限级联停止越权的子/孙执行（含失效的网络放宽）；父工作区存在 `HumanRevoked` 时，子工作区 `Alert` 直接上浮人类，零无效模型调用。

---

## 6. 模型控制工具面与历史只读兼容

1. **面向模型的新写控制面**：规划者与轻量分流（`WorkspaceInput`）暴露强类型协作工具 `propose_workspace`、`assign_work`、`guide_child`、`review_delivery`、`cancel_child_work`、`wait_external`、`escalate`（根工作区隐藏）；独立验证位于工作区之外，不作为规划者工具。
2. **已退役（只读解码兼容）**：`merge_child`、`send_message`、`accept_result`、`produce_deliverable`、`deliver`、`declare_dependency`、`resolve_work_blocker`，以及子工作区委派的 `initialPrompt` 字段。
3. **历史回放保证**：旧指令名、事件载荷与命令编解码器作为审计只读路径完整保留，不破坏 Schema 59 → 60 → 61 的历史记录。
