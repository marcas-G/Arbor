# 领域契约 06 — 单机 SQLite、两阶段恢复、后台活动与发布运维

**Version:** 4.0
**Owner:** `03-detailed-implementation-design.md` §5.1、§7
**语义来源:** `02-system-design.md` §4.5、§6

---

## 1. 单机 SQLite 与统一运行时上下文

1. **统一 `${ARBOR_DATA_DIR}` 上下文**：`arbor.db`、`.blobs/`、`workspace-memory/`、`sandbox-authority/`、`workspaces/`、`verification-runs/`、`backups/`、`trusted-workspaces.json` 与 `daemon.token` 必须由同一显式运行时上下文派生（目录 `0700`，密钥与数据库文件 `0600`）。生产环境永不使用 `/tmp` 存放持久外置输出或验证副本，永不把长期记忆写入用户 Git 仓库，显式上下文存在时永不静默回退 `~/.local/share`。
2. **单写者许可**：Arbor 以单个本机守护进程运行，持有经 PID 与 Linux `/proc/<pid>/stat` 启动时刻校验的独占写者许可。
3. **公开 Schema 谱系（`arbor_release_lineage`）**：Schema **59**（`v1.0.0`）→ **60**（`v3.0.0`）→ **61**（`v3.1.0`）非破坏性迁移，每步迁移前做一致性备份。
   - **Schema 60**（严格针对 Schema 59 的实际表名与主键）：`workspaces.current_frontier_epoch`、`action_approvals` 包与审计列，以及 8 张表 `cpu_runs`、`cpu_packets`、`cpu_instruction_intents`、`cpu_registers`、`cpu_working_notes`、`cpu_blob_pins`、`cpu_irq_queue`、`workspace_dream_runs`。
   - **Schema 61**：
     1. 重建 `verifications`：可空 `work_id TEXT NULL REFERENCES works(work_id)`、`trigger_kind TEXT NOT NULL DEFAULT 'WorkCompletion'`（`WorkCompletion | DeliveryGate | HumanManual`）、`verification_tier TEXT NOT NULL DEFAULT 'Standard'`（`Fast | Standard`）、`source_execution_id TEXT NULL`、`changeset_digest TEXT NULL`；部分唯一索引 `idx_verifications_one_open_work`（`(work_id, target_work_revision) WHERE work_id IS NOT NULL AND state = 'Open'`）与 `idx_verifications_one_open_workspace`（`(owner_workspace_id) WHERE work_id IS NULL AND state = 'Open'`）；内容寻址查找索引 `idx_verifications_ws_changeset`（`(owner_workspace_id, changeset_digest, state, verdict)`）。
     2. `cpu_warm_sessions`：以 `(workspace_id, frontier_epoch)` 为键持久化主执行者状态（`warm_epoch`、`estimated_tokens`、`messages_json`、`dcache_json`、`paused_approval_json`、单调 `next_inner_tool_seq`、`updated_at`），使守护进程重启与审批暂停不丢失上下文，也不在合成子 `tool_invocations` 上冲突。
     3. `conversation_response_jobs` 增列：`verification_id TEXT NULL`、`verification_verdict TEXT NULL`、`baseline_changeset_digest TEXT NULL`、`verification_rework_count INTEGER NOT NULL DEFAULT 0`。
4. **v4.0 新增持久状态**（下一个 Schema 版本引入，版本号实现时回填 03 §7.1）：
   - 扩展既有 `workspace_sandbox_authorizations` 单一账本：新增 `sshAgentForwarding` 字段与人类部分收紧上限锁（不另建并行 `WorkspaceNetworkGrant` 表）；
   - 扩展既有 `workspace_permission_rules`：新增 `rule_kind`（`Command | Domain | Tool`）、`match_mode`（`Exact | Prefix`）、`target_pattern` 与可选 `expires_at`；迁移时把当前有效、主体为 `WorkspaceAgent` 的 `PermissionGrant` 记录迁入本表（未使用的 `HumanPrincipal` / `Execution` 旧记录保持只读归档）；
   - `action_approvals` 增加审批种类（`Command | Domain | Tool | Scope | Formation`）与种类相关的目标字段，保留 `expectedRevision` 并发保护；升级瞬间挂起的旧审批须可经 `ResolveApproval` 裁决或显式失效提示；
   - 项目扩展信任：受信任目录及确认时的仓库级可执行扩展内容指纹（目前在 `trusted-workspaces.json`，迁入数据库以纳入备份与审计）；
   - 后台活动记录：定时任务定义与每次运行结果、通知投递记录（目前在宿主配置 JSON 中）。

---

## 2. 两阶段崩溃恢复、全局工具配对闭合与 `OutcomeUnknown`

1. **全局工具配对闭合不变量**：
   - 把模型 `tool_use` 写入主会话与创建 `cpu_packets(EXECUTING)` 在同一 `BEGIN IMMEDIATE` 事务中完成。
   - `cpu_instruction_intents(INTENT_DISPATCHED)` 严格在启动 `bwrap` 或发出外部 MCP 请求**之前**提交。
   - `Execution` 退出或释放主锁（`ReadmissionHold`、`StopExecution`、`CancelWork`、`HumanRevoked`、审批复核失败或 `ResolveOutcomeUnknownAction`）时，原子提交 `cpu_packets(REPORT_COMMITTED)`，并为 `tool_call_refs_json` 中每个引用追加成对的 `PortableToolResult`，保证零孤儿调用 HTTP 400。
2. **阶段 1 — 启动独占恢复清扫（不调用模型）**：
   - `AWAITING_APPROVAL`：保持为 `SUSPENDED_APPROVAL`（不误判为结果未知）；域名审批除外——其挂起连接已随重启断开，审批作废，由命令自身的网络错误或结果未知流程处理；
   - `INTENT_PENDING`（尚未启动）：重新校验策略后干净恢复；
   - `INTENT_DISPATCHED` 且 `non_idempotent = 1`（全部 `shell@3`、`background_process@1`、`browser@1` 与非幂等 MCP 调用）：幂等转为 `OUTCOME_UNKNOWN` → `OutcomeUnknownBlocked`，生成持久人类待处理事项（重复重启幂等、零重复告警、`Bypass` 下也零自动重放）；
   - 孤儿验证：清理过期 `verification-runs/<verId>`，在 `MAX_ORPHAN_VERIFICATION_RETRIES = 2` 内自动重排。
3. **阶段 2 — 人类处置（`ResolveOutcomeUnknownAction`）**：
   - `MarkCompleted`：写 WAL 闭合 `DONE_RESOLVED_COMPLETED`，跳过后续串行阶段；声明了 `dst` 时插入确定性的 `outputUnavailable: true` 句柄；闭合 `REPORT_COMMITTED` 与成对结果，在同一 `WorkRevision` 上继续；
   - `Abandon`：写 `DONE_INDETERMINATE_ABANDONED`，跳过后续阶段，闭合 `REPORT_COMMITTED`，把失败上下文交回规划者；
   - `ReExecute`：闭合 `attempt = 1`（`DONE_SUPERSEDED_REEXECUTE`），以明确的人类来源创建 `attempt = 2`（`INTENT_PENDING`，新的 `:a2` `ToolInvocationId`）。
4. **失败即关闭的历史封存（`SealedReadOnly`）**：损坏的历史 `Work` 保持失败即关闭（`work/sealed-read-only`），提供 `CreateReplacementWork`（记录 `replacedSealedWorkId`）。

---

## 3. 后台活动调度（`02` §4.5）

| 活动 | 运行器 | 是否调用模型 | 护栏与记录 |
|---|---|---|---|
| 离线记忆整理 | `execution-runtime` 护栏调度器 | 是 | 见 `domains/04` §4；`workspace_dream_runs` |
| 定时任务 | `startCronScheduleRunner`（检查周期见 03 §10） | 是（经 `SubmitHumanMessage`） | 见 `domains/09` §6；每次运行记录结果、生成的消息与跳过原因 |
| 通知投递 | `startNotificationWebhookDispatcher`（读取本地待处理事项，**不轮询网络**） | 否 | 见 `domains/09` §7；按事件去重键记录投递与重试 |
| 周期自动备份 | `scheduled-auto-backup`（周期与重试见 03 §10） | 否 | 与升级备份共用保留规则；失败退避重试 |

- 守护进程启动时，若未配置可用模型，调用模型的后台活动不启动；配置恢复后自动启用。
- 设置页提供全局开关：一键停用全部定时任务、一键关闭离线记忆整理。
- 后台活动的模型用量计入同一用量预算；触达预算上限时停止发起新的后台模型调用，并在工作台提示。

---

## 4. 迁移前自动备份、升级与打包

1. **迁移前自动一致性备份**：
   - 在任何 DDL 前检测到 Schema 59（`v1.0.0`）或更低的公开谱系时，执行 `PRAGMA wal_checkpoint(TRUNCATE)`，把 `arbor.db`、`.blobs/`、`workspace-memory/` 与目录绑定复制到 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/`，逐文件 SHA-256 校验（`user-data-backup.ts` 校验 `cpu_registers`、`cpu_working_notes`、`cpu_irq_queue`、`cpu_blob_pins` 与 `workspace-memory/` 的闭包）。
   - 保留规则见 03 §10（按先进先出轮换）；手动备份（`arbor backup --to`）永不自动清理。
   - 迁移或完整性检查失败即非破坏性中止，不改动原数据库。
2. **Linux 自包含发行物**：提供自包含的 `Linux x64` 与 `Linux arm64` `tar.gz` 包，不含测试或假模型代码，零后台遥测，零静默自动更新，命令行诊断支持 `zh-CN` / `en`。
