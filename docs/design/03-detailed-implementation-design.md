# Arbor Detailed Implementation Design

**Version:** 3.1
**Status:** FROZEN — Unified v3.1 Executable Contracts (Long-Horizon Autonomous Delivery, Single Authoritative Verification Engine, Schema 61, Dual-LLM Semantic-CPU & Two-Tier Dreaming Memory)
**Date:** 2026-12-17
**Depends on:** `Arbor System Design Specification v3.1`
**Owns:** 包拓扑与依赖矩阵、双大模型 Semantic-CPU 领域类型与状态机契约、应用命令与纯权限解析器签名、Planner × Warm Executor 工具面与 0-AI 算子、Linux 原生沙箱与网络 V2 协议、四段前缀缓存与现网三大原生 Provider 接口、单机 SQLite Schema 60 基线与两阶段恢复/备份矩阵、两层记忆与四道护栏后台 Dreaming、双面 HTTP/WS 传输与 Web 工作台契约、v3.0 分阶段落地路线图
**Does not own:** 顶层产品使命（`00`）、用户可感知端到端场景（`01`）、高层领域哲学（`02`）

---

## 0. 文档定位与子契约索引

本文是 Arbor 的可执行实现总纲，消除了旧版（v1.4–v1.69）因四十余次首尾补丁堆叠造成的内部冲突与废弃模型残留。各子模块的细化实现规范按**领域职责**（而非历史开发阶段）组织于 `docs/design/implementation/domains/`：

| 领域子契约文档 | 归属范围 |
|---|---|
| [01-workspace-and-isolation.md](implementation/domains/01-workspace-and-isolation.md) | 项目真实目录绑定、子工作区 `git worktree`/快照副本隔离环境、变更集交付与范围校验合并 |
| [02-work-verification-acceptance.md](implementation/domains/02-work-verification-acceptance.md) | `Work` 生命周期、自然语言增量纠偏、原位故障恢复、分级防篡改验证与原子 `AcceptWorkOutcome` |
| [03-permissions-sandbox-network.md](implementation/domains/03-permissions-sandbox-network.md) | 双轴两层权限引擎、`Plan/Ask/Bypass` + 记住规则、`linux-bwrap`、Network V2 与本机预览网关 |
| [04-conversation-context-runtime.md](implementation/domains/04-conversation-context-runtime.md) | 双大模型 Semantic-CPU（Planner × 常驻热缓存主 Executor × 并行只读/纯提炼模式）、四段前缀缓存、两层记忆与四道护栏后台 Dreaming |
| [05-tools-and-providers.md](implementation/domains/05-tools-and-providers.md) | Planner 与 Executor 强类型工具面（含 `transform`/`assert`/`mem`/`wait_external`，下线实时 `memory_write`）、`shell@3` 全屏障与现网三大原生 Provider 适配 + 角色分模 |
| [06-persistence-recovery-ops.md](implementation/domains/06-persistence-recovery-ops.md) | 单写者 SQLite Schema 60（对齐真实表与主键 + 8 张内核/整理表 + `cpu_blob_pins`）、两阶段崩溃恢复与全局 Tool-Pairing 闭合、含 `workspace-memory/` 自动备份升级 |
| [07-transport-and-web-surface.md](implementation/domains/07-transport-and-web-surface.md) | `/commands` + `/views/:view` + `/api/v1/*` 双面传输、Planner/Executor 折叠卡片与 Blob 查看、工作区可折叠记忆面板、Dreaming/分模设置与 `wait_external` 无红点态 |
| [08-inter-workspace-protocol.md](implementation/domains/08-inter-workspace-protocol.md) | 工作区严格树形 W2W v1 协议、`wait_external` 静默等待（与人类 Attention 解耦）、五重防 Ping-Pong 与 `frontier_epoch` 防幽灵复活 |

> **历史档案说明**：`docs/design/implementation/{MAC,P1..P17}/` 作为早期分阶段建设的历史溯源档案只读保留，不再作为新增开发的当前规范依据；若历史阶段文档与本文或上述 8 份领域子契约冲突，一律以本文为准。

---

## 1. 包架构与单向依赖图（Package DAG）

### 1.1 允许的内部直接依赖（`ALLOWED_EDGES`）

全仓采用严格有向无环图（DAG），由 `tests/architecture/**` 通过 AST 静态分析强制执行：

| 包路径 | 允许直接依赖的内部包 | 核心职责与硬约束 |
|---|---|---|
| `packages/domain` | 无 | 纯领域值对象、ADT、状态转移与不变量（强制 `R = never`，零基础设施导入） |
| `packages/ports` | `domain` | 仓储、沙箱、工具、Provider、投影与时钟/事务端口接口定义 |
| `packages/application` | `domain`, `ports` | 应用命令处理器、`CommandGateway`、纯权限决策器（`AuthorityResolver`，`R = never`） |
| `packages/model-context` | `domain`, `ports` | `TurnProfileResolver`、按 Token 预算组装上下文与摘要检查点选择（`!-> tool-runtime`） |
| `packages/agent-runtime` | `domain`, `ports`, `application`, `model-context` | 双大模型 Semantic-CPU 驱动（Planner 控制循环 × 常驻热缓存主 Executor × 并行只读/纯提炼模式）、6 算子 `transform`、`assert`、原位审批恢复与两阶段崩溃恢复 |
| `packages/execution-runtime` | `domain`, `ports`, `application`, `agent-runtime` | 工作区单活跃主 `Execution` 调度器、`wait_external` 静默等待唤醒、四道护栏后台 Dreaming 调度与启动恢复编排 |
| `packages/provider-runtime` | `ports` | 模型流式调用、透传 `cacheBreakpoint`/`responseSchemaJson`/`toolChoice`、无副作用瞬断重试与错误归一 |
| `packages/tool-runtime` | `domain`, `ports` | 内置强类型工具目录（含 `ShellRiskClassifierPort` 导出，下线实时 `memory_write`）、双轴权限复核、审批消费、4 KiB Blob 截流与沙箱调用 |
| `packages/projection-runtime` | `domain`, `ports` | 只读视图投影、`Attention` 聚合、`WorkspaceKnowledgeView`、草稿本/长期记忆/静默等待态只读投影（**严禁决定权限**） |
| `packages/api-contracts` | `domain` | 基于 `effect/Schema` 的前后端共享 DTO、命令载荷与双语结构化错误码目录 |
| `adapters/persistence-sqlite` | `domain`, `ports` | 单机 SQLite Schema 60 仓储、事务、迁移、`cpu_*` & `workspace_dream_runs` 实现与事件日志 |
| `adapters/blob-local` | `domain`, `ports` | `${ARBOR_DATA_DIR}/.blobs` 原子文件存储、`cpu_blob_pins` 防 GC 守卫与 SHA-256 完整性校验 |
| `adapters/environment-resolver-local` | `domain`, `ports` | 本地项目目录、Git worktree、快照指纹与 `${ARBOR_DATA_DIR}/workspace-memory/` 路径解析 |
| `adapters/sandbox-native-posix` | `domain`, `ports` | Linux `bubblewrap` + `systemd` 用户单元 + `libseccomp` 进程隔离执行器 |
| `adapters/sandbox-local` | `domain`, `ports` | 受控文件系统挂载边界校验、子工作区副本与独立验证临时副本拷贝/清理 |
| `adapters/provider-{openai-responses,anthropic,gemini}` | `domain`, `ports` | 现网三大生产原生模型协议适配器（Anthropic 4 断点分配器、OpenAI Responses `text.format`、Gemini `responseSchema`；已下线旧 `provider-openai` Chat Completions） |
| `adapters/secret-{file,env}` | `domain`, `ports` | `0600` 本机私有凭据文件与受控环境变量读取 |
| `adapters/worker-local` | `domain`, `ports` | 本机进程内执行工作器 |
| `apps/single-workspace` | 生产所需内部包与生产适配器 | 守护进程组合根、`/commands` + `/views` + `/api/v1/*` 传输层、网络代理与预览网关（**严禁依赖 `provider-fake`、`provider-testecho` 或测试裸跑端口**） |
| `apps/web` | `api-contracts`, `domain` | React 19 + TanStack Query + Tailwind v4 + Radix UI 本地工作台前端 |
| `packages/testkit`、`adapters/provider-{fake,testecho}` | 测试专用依赖 | 仅限自动化测试套件引用，严禁进入生产构建与发行包闭包 |

> **工程红线**：禁止跨包深层路径导入（仅经 `index.ts` 导出）；禁止引入全局 Service Locator 或宽泛 `catch-all Error`；所有源码与测试单文件严格遵守 `<= 800` 物理行上限（`pnpm check:source-lines`）。

---

## 2. 核心领域类型与状态机契约（`packages/domain`）

### 2.1 权威标识符集合

仅定义以下带前缀强类型品牌标识：
- **核心领域标识**：`ProjectId`（`prj_`）、`WorkspaceId`（`ws_`）、`WorkId`（`wrk_`）、`ExecutionId`（`exe_`）、`SessionId`（`ses_`）、`DeliverableId`（`del_`）、`DependencyId`（`dep_`）、`VerificationId`（`ver_`）、`AcceptanceId`（`acc_`）、`CommandId`（`cmd_`）、`ApprovalId`（`apr_`）、`RuleId`（`rul_`）。
- **活跃内部事件与证据标识**：`MessageId`（`msg_`）、`ProviderTurnId`（`ptn_`）、`ToolInvocationId`（`tin_`）、`EventId`（`evt_`）、`EvidenceId`（`evd_`）、`ArtifactId`（`art_`）、`DecisionId`（`dec_`）、`PermissionGrantId`（`pgr_`）。
**明确不存在**：`AgentId`、`MemoryId`、`SpecialistId`。

### 2.2 `Workspace` 与物理隔离根类型

```ts
export type WorkspaceIsolationRoot =
  | { readonly _tag: "ProjectRootDirect"; readonly hostRealPath: string }
  | {
      readonly _tag: "IsolatedGitWorktree";
      readonly worktreePath: string; // ${ARBOR_DATA_DIR}/workspaces/<wsId>/tree
      readonly branchName: string;   // arbor/<wsId>
      readonly baseCommitSha: string;
    }
  | {
      readonly _tag: "IsolatedSnapshotCopy";
      readonly copyPath: string;     // ${ARBOR_DATA_DIR}/workspaces/<wsId>/tree
      readonly baseSnapshotDigest: string;
    };

export interface ResponsibilityScope {
  /** 允许交付修改的相对路径 glob（如 ["packages/auth/**"]）；["**"] 表示全仓范围 */
  readonly allowedWriteGlobs: ReadonlyArray<string>;
}

export type WorkspacePermissionMode = "Plan" | "Ask" | "Bypass";
```

- **不变量**：`Root Workspace` 使用 `ProjectRootDirect`；任何 `Child Workspace` 必须使用 `IsolatedGitWorktree`（当父目录为有效 Git 仓库时）或 `IsolatedSnapshotCopy`（非 Git 目录），绝不共享父工作区的可写宿主路径。

### 2.3 `Work` 生命周期、修订与封存语义

```ts
export type WorkLifecycle = "Open" | "Completed" | "Cancelled";

export interface SealedWorkMetadata {
  readonly sealedAt: string;
  readonly reasonCode: "CorruptRecord" | "UnprovableLineage" | "MissingCriticalBlob";
  readonly replacedByWorkId: WorkId | null;
}
```

- **版本推进规则**：
  - `WorkRevision` 从 `1` 开始单调递增，**仅当任务的规范性产出目标、硬性约束或验收标准发生变更（`ContractAmendment`）时递增 `r -> r+1`**；
  - 纯方法建议/调试提示（`DirectionGuidance`）以及环境/模型故障恢复（`RetryWorkExecution`）**保持 `WorkRevision` 不变**，不作废当前修订上已生成的 `Deliverable` 与 `Verification`；
  - 一旦标记 `sealedMetadata != null`（`SealedReadOnly`），一切推进执行或产生外部副作用的命令一律返回 `work/sealed-read-only`。

### 2.4 `Execution` 绑定与双大模型 Semantic-CPU 领域契约（`packages/domain/src/semantic-cpu/`，`R = never`）

```ts
export type ExecutionEpisodeBinding =
  | { readonly _tag: "ConversationResponseEpisode"; readonly workspaceId: WorkspaceId; readonly messageId: string }
  | { readonly _tag: "WorkEpisode"; readonly workspaceId: WorkspaceId; readonly workId: WorkId; readonly workRevision: WorkRevision }
  | { readonly _tag: "InboxEpisode"; readonly workspaceId: WorkspaceId; readonly upToInboxSeq: number }
  | {
      readonly _tag: "ExecutionBoundAgentBinding";
      readonly hostWorkspaceId: WorkspaceId;
      readonly role:
        | { readonly _tag: "ReadOnlySubagent"; readonly parentExecutionId: ExecutionId } // 向后兼容解码；v3.0 统一由 Executor ParallelReadOnly 模式承接
        | {
            readonly _tag: "IndependentVerifier";
            readonly verificationId: VerificationId;
            readonly workId: WorkId;
            readonly targetWorkRevision: WorkRevision;
            readonly profile: "Standard" | "FastCheck";
          };
    };

export type ExecutorDispatchMode =
  | "WarmMain"          // 常驻热缓存主 Executor（读/写/shell/transform/assert，串行屏障）
  | "ParallelReadOnly"  // 并行只读调研 Executor（0 写、0 shell、不碰草稿本，统一取代 spawn_agent）
  | "PureExtract";      // 0 工具无历史纯净提炼 Executor（统一取代 compute）

export type EffectClass = "READ_ONLY" | "IDEMPOTENT" | "SIDE_EFFECT";
export type TrustLevel = "CONTROL" | "UNTRUSTED_DATA";
export type CanonicalRegRef = `t${number}_p${number}.${string}` | `t${number}_irq${number}.${string}`;

export interface RegisterAuditMeta {
  readonly kind: string;
  readonly sizeBytes: number;
  readonly trustLevel: TrustLevel;
  readonly sourceKind: string;
  readonly externalTainted: boolean; // 单调 OR 传播用于全链路审计与防权限篡改（Ask 不额外弹窗）
  readonly originTag?: string;
}
```

- **单活跃主执行与单引擎升级约束**：同一 `Workspace` 任一时刻至多存在一个活跃主 `Execution`（`ConversationResponseEpisode | WorkEpisode | InboxEpisode`）。`ConversationResponseEpisode` 与 `WorkEpisode` 统一由单引擎双大模型 Semantic-CPU（`Planner` × `WarmMainExecutor` + 受控并行只读/纯提炼模式）驱动，无双模切换开关；`IndependentVerifier` 运行于独立临时验证副本且与主工作区零状态共享。
- **队列确定性选取**：当同一 `Workspace` 无活跃主执行且存在多个可运行 `Open Work` 时，调度器直接按 `(priority DESC, createdAt ASC, workId ASC)` 选取 `Current Work`，不启动额外模型推理 Episode。

---

## 3. 应用命令与工作区隔离交付协议（`packages/application`）

### 3.1 核心外部与治理命令契约

所有领域状态变更均通过 `CommandGateway` 在单一 SQLite `BEGIN IMMEDIATE` 事务内执行幂等回执登记、纯权限校验、状态转换与领域事件追加：

| 命令类型 | 调用主体 | 核心语义与事务不变量 |
|---|---|---|
| `CreateProject` | 人类 | 绑定经宿主机校验的真实目录创建 `Project` 与 `Root Workspace`；若 Linux 沙箱合格则同事务写入 `SystemInitialization`（`WorkspaceWrite × Enabled`）与默认 `Ask` 档位。**拒绝空目录或 `ConversationOnly`** |
| `RebindProjectDirectory` | 人类 | 针对 `LegacyUnknown` 只读旧项目绑定真实宿主机目录，生成新 `ResourceBoundary` 修订；历史记录保持只读可审计 |
| `SubmitHumanMessage` / `ResumeConversationResponse` | 人类 / 直接 Parent（内部） | 提交当前项目下任意活跃工作区（`Root` 或 `Child`）统一对话消息（外部 HTTP/WS 仅限人类；内部 `System`/`ExecutionOrigin` 允许直接父工作区以 `principal = "workspace:<parentWorkspaceId>"` 经 `initialPrompt` / `guide_child` 写入子工作区对话流并携带 `senderKind: "ParentWorkspace"` 溯源；支持可选 `pinnedSkillIds` 与 `contextMentions`）。多工作区可并行执行 `ConversationResponseEpisode`；父级发起的子对话在结算（`Answered`/`NeedsAttention`）时幂等回报父工作区；若响应异常中断支持显式重试生成新 Attempt |
| `CompactSessionContext` / `ClearRootConversation` | 人类 | 人工触发 Planner 语义压缩（`reason: "UserRequested"` + 可选 `focusHint` 推进 `ContextEpochNumber + 1`）或在不删除历史审计记录的前提下推进 `workspaces.current_frontier_epoch + 1`，同事务归档清空旧前沿 `WorkingNotes`/`cpu_registers`、释放旧 `cpu_blob_pins`、复位主 Executor 并防旧子回报幽灵复活 |
| `TriggerWorkspaceDream` / `UpdateWorkspaceLongTermMemory` | 人类 / 护栏调度器 | 手动触发或经四道护栏自动执行工作区后台 Dreaming 记忆整理（写入 `workspace_dream_runs` 与 `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/`）；或由认证人类在 Web 记忆面板直接编辑/删除长期记忆文件 |
| `AnswerClarificationQuestion` | 人类 | 回复由 `ask_question` 控制工具挂起的结构化单选/多选/自由补充澄清问答，原位恢复对应 `Execution` |
| `AssignWork` | 人类 / Agent | 在目标工作区创建 `Open Work`（常规内部调用免人类弹窗审批） |
| `CreateChildWorkspace` | 人类 / Parent | 建立子工作区记录、`ResponsibilityScope`、不超父级上限的初始权限，并在受控目录初始化 `IsolatedGitWorktree` 或 `IsolatedSnapshotCopy`；`FormationProposal` 优先通过 `initialPrompt` 直接投递子工作区统一对话流（同时保留 `initialWork` → `AssignWork` 向后兼容） |
| `SteerWork` | 人类 / Parent | 支持自然语言输入：`intent = "DirectionGuidance"` 追加引导记录且**不递增 `WorkRevision`、不作废已有验证**；`intent = "ContractAmendment"` 更新结构化要求并推进 `WorkRevision + 1`（`urgency = "Critical"` 同步触发当前执行安全停止） |
| `StopExecution` | 人类 / Parent | 标记 `stop_requested_at`，中断模型流、终止对应 systemd 沙箱进程组及预览映射 |
| `RetryWorkExecution` | 人类 / Parent | 在网络、Provider 凭据或沙箱环境修复后，清除当前 `(WorkId, WorkRevision)` 上的 `ReadmissionHold` 并准入新 `WorkEpisode`，**保持 `WorkRevision` 及既有交付物/验证不变** |
| `StartVerification` / `StartWorkspaceVerification` / `ConcludeVerification` | OS 交付关口 / 系统 / 人类 / Verifier | 统一单一权威外部独立验收 Agent 引擎：支持绑定 `Work`（`WorkCompletion`）与面向活跃工作区的零伪造 Work 独立验证（`DeliveryGate` / `HumanManual`）；按 `(workspaceId, changesetDigest)` 内容寻址去重防重复验证，内核强注入原始需求与真实 Diff，捕获快照至 `${ARBOR_DATA_DIR}/verification-runs/<verId>/` 运行 Phase 0 确定性 Preflight + 隔离 `IndependentVerifier` 并记录 `Pass \| Fail \| Unknown`（`DeliveryGate` 失败时 OS 自动打回工作区返工修复最多 2 轮；孤儿验证启动恢复自动重跑） |
| `ProduceChangesetDeliverable` | Child Agent | 在验证 `Pass` 后固化隔离环境的 `baseSnapshot → headSnapshot`、`changedPaths[]` 与 Unified Diff Blob 引用，校验是否越出 `ResponsibilityScope` |
| `AcceptWorkOutcome` | 人类（Root）/ Parent（Child） | 校验 `(workId, currentRevision, passVerificationId)` 三重精确匹配：对 **Root Work** 仅接受认证人类，写入 `Acceptance` 并**同事务原子将 `Work` 置为 `Completed`**；对 **Child Work**（若含 `OutOfScopeChanges` 须带治理批准）将变更集原子合入父工作区环境并同事务将子 `Work` 置为 `Completed`（冲突则返回类型化 `ChangesetMergeConflict`） |
| `RetireChildWorkspace` | 人类 / Parent | 在子工作区无活跃进程后将其置为 `Retired` 并安全删除 `${ARBOR_DATA_DIR}/workspaces/<wsId>/`，零污染父目录 |
| `SetWorkspacePermissionMode` / `RevokeWorkspacePermissionRule` | 人类 / Parent | 切换 `Plan \| Ask \| Bypass`（校验 `<= parentEffectiveCeiling` 且无 `HumanRevoked` 锁）或撤销已记住的命令规则 |
| `ResolveExecutableApproval` | 人类 | 对 `Ask` 审批单执行 `ApproveOnce \| ApproveAndRememberWorkspaceRule \| RejectWithFeedback`；批准时一次性原子消费 `action_approvals.consumed_at` 并原位恢复挂起的热缓存主 Executor；拒绝时中止当前微指令并将反馈交回 Planner |
| `ResolveOutcomeUnknownAction` | 人类 | 对中断进入 `OutcomeUnknown` 的 `shell@3` 调用执行 `MarkCompleted \| Abandon \| ReExecute`；同事务写 WAL 闭合记录并合成配对 `tool_call_refs[]` 恢复回报（`ReExecute` 递增 `attempt` 使用 `:a${attempt}` 新 `ToolInvocationId`），杜绝孤儿 HTTP 400 |
| `CreateReplacementWork` | 人类 | 基于处于 `SealedReadOnly` 的损坏历史 `Work` 目标新建干净替代 `Work`（记录 `replacedSealedWorkId`，绝不继承未决副作用） |

---

## 4. 双层工具面、强类型原生工具与确定性算子契约（`packages/tool-runtime` & `model-context`）

### 4.1 角色级强类型工具暴露矩阵（方案 A：独立严格 Schema → 内部统一 6-Opcode IR）

| 角色 / `TurnProfile` | 模型可见工具面（均带独立严格 JSON Schema） | 隔离与边界铁律 |
|---|---|---|
| **`Planner`（主对话 & 主任务大脑）** | • 三核执行调度：`dispatch_executor`（`WarmMain \| ParallelReadOnly \| PureExtract`，可选 `reset_executor: true`，已接通 `dst`/`inputs`/`after` 寄存器绑定）；<br>• 记忆与草稿：`mem`（`LOAD`/`STORE`/`INVALIDATE` 会话草稿本，保留键 `local_plan` 吸收原 `update_plan`）、`workspace_memory_read`（按需只读长期记忆专题）；<br>• 原生协作控制：`propose_workspace`（L0→L1 始终需人类批准）、`guide_child`、`assign_work`（支持可选 `requireVerification`，默认 `false` 延迟至父级统一验收）、`review_delivery`、`merge_child`（支持 `wref_`）、`cancel_child_work`、`list_workspaces`、`read_workspace`、`allocate_workspace_sandbox`、`ask_question`、`wait_external`、`claim_completion`、`escalate`（仅 Child 可见） | **绝不暴露**任何底层文件读写、`shell@3`、外部 MCP 工具或独立验收控制权（外部独立验收 Agent 由 OS 交付关口自动触发与打回返工，干活 Planner 无权跳过或干预）；所有工具与 Prompt 100% 对齐无幽灵声明 |
| **`WarmMainExecutor`（常驻热缓存主执行器）** | 全部工作区可见底层强类型工具（`read@2`/`list@2`/`glob@1`/`grep@1`/`write@1`/`edit@1`/`multi_edit@1`/`patch@2`/`delete@1`/`move@1`/`shell@3`/`background_process@1`/`fetch@1`/`websearch@1`/`load_skill@1`/`read_artifact@1`/`read_blob@1`/`code_intelligence@1`/已授权 MCP），外加 **`transform`**（支持 `blobId`/`$reg` 解引用的 6 纯算子）与 **`assert`**（第一层执行者自检，自动注入默认 `cwd`），均支持可选 `$ref`/`{{ref}}` 单趟绑定 | 受工作区轴 1 沙箱与轴 2 `Plan`/`Ask`/`Bypass` 严格约束（`Plan` 含祖先继承剥离写与 `shell`）；会话热态与 `pausedApproval` 持久化于 `cpu_warm_sessions`；内部捕获 `EProvider` / `ContextLimitExceeded` 优雅降级；全部 `shell@3` 锁定 Full Fence 串行 `BARRIER` + `non_idempotent = 1`；**下线实时 `memory_write`** |
| **`ParallelReadOnlyExecutor`（并行只读调研模式）** | 严格只读子集：`read@2`/`list@2`/`glob@1`/`grep@1`/`load_skill@1`/`read_artifact@1`/`code_intelligence@1`/`transform`/`workspace_memory_read`（及工作区开网时的 `fetch@1`/`websearch@1`） | 物理屏蔽一切写工具、`shell@3`、草稿本写入与组织控制；共享稳定前缀支持多路并行，产出经 4 KiB `.blobs` 写回寄存器 |
| **`PureExtractExecutor`（纯提炼模式）** | **0 工具**（仅输入解引用后的寄存器/`.blobs` 文本、提炼指令与可选 `responseSchemaJson`） | 零历史、零副作用单次纯净推理；默认 64 KiB 单操作数保护（`allow_large: true` 放行至硬顶） |
| **`IndependentVerifier`（外部独立验证器）** | **防篡改验证子集**：`read@2`/`list@2`/`glob@1`/`grep@1` + 临时副本内 `shell@3` + `record_verification_evidence`/`conclude_verification` | 物理剥离一切源码写工具；**完全不继承** `WorkingNotes`、`cpu_registers` 与 `workspace-memory/` |
| **`WorkspaceInput`（轻量入箱分流）** | 只读查看：`read@2`/`list@2` + 组织协作控制 | 仅在无活跃主执行时运行；活跃执行直接经 `cpu_irq_queue` 吸收信封 |

### 4.2 首发 12 个生产内置工具精确契约

`ToolCatalogPortLive.visibleRefs()` **仅暴露具备完整权限绑定与生产执行器的内置工具**（彻底关闭未接通执行授权存储的动态自定义项目工具暴露，闭环 `GAP-TOOL-01`）：

| 工具标识 | `capabilityMetadata` | `sideEffectSemantics` | 核心行为与边界契约 |
|---|---|---|---|
| `read@2` | `["fs:read"]` | `ReadOnly` | 读取工作区挂载内常规文件切片（`offset` / `limit`） |
| `list@2` | `["fs:read"]` | `ReadOnly` | 列出挂载相对目录项 |
| `glob@1` | `["fs:read"]` | `ReadOnly` | 按 glob 模式检索边界内文件路径（受深度与数量上限约束） |
| `grep@1` | `["fs:read"]` | `ReadOnly` | 边界内文本/正则搜索（跳过二进制与超限大文件） |
| `write@1` | `["fs:write"]` | `Idempotent` | 边界内原子创建或覆写文件（校验 realpath，拒绝符号链接逃逸） |
| `edit@1` | `["fs:write"]` | `Idempotent` | 局部精确字符串替换（唯一匹配或 `replaceAll: true`，原子写回） |
| `patch@2` | `["fs:write"]` | `Idempotent` | 单文件 unified diff 原子补丁应用 |
| `delete@1` | `["fs:write"]` | `Idempotent` | 删除边界内目标，严禁删除工作区根目录与 `.git` |
| `move@1` | `["fs:write"]` | `Idempotent` | 边界内移动/重命名（源路径与目标路径双重校验） |
| `shell@3` | `["shell:exec"]` | **`NonIdempotent`** | 在 `SandboxProcessPort` 中运行 `bash -lc`；返回 `{ exitCode, stdout, stderr, stdoutRef, stderrRef, truncated }`（短输出直接内联，超长写入 Blob 引用）；中断超时进入 `OutcomeUnknown` 严禁自动重放 |
| `fetch@1` | **`["net:read"]`** | `ReadOnly` | 宿主受信无登录态 HTTP/HTTPS 只读抓取；逐跳重验 DNS/IP 阻断私网/回环/宿主机/`file://`，上限 2 MiB / 30s，结果标记 `ExternalUntrustedWebContent`；工作区禁网时拒绝 |
| `websearch@1` | **`["net:read"]`** | `ReadOnly` | 使用用户自配搜索服务 API Key 查询（未配 Key 时对模型隐藏）；记录服务商与来源 URL，结果 URL 不豁免后续 `fetch@1` 校验；工作区禁网时拒绝 |
| `load_skill@1` | `["fs:read"]` | `ReadOnly` | 按需渐进加载已发现技能（全局与工作区 `.arbor/skills` / `.claude/skills`）的 `SKILL.md` 正文与技能目录引用列表，结果编译为 `A5` 非覆盖指导 |

### 4.3 `Ask` 模式 `shell` 风险分类与去脱敏审批投影

1. **`shell-risk-classifier`**：解析复合管道/子命令，将本地读取、编译、类型检查、单测（如 `npm/pnpm/yarn test|build|lint|typecheck`、`cargo check|test`、`pytest`、`git status|diff|log`）判为 `Allow`；将含远端或跨边界写副作用命令（`git push`、`* publish`、`gh pr create|merge`、`scp`/`rsync`/`ssh`、含 `-X POST|PUT|DELETE|PATCH` 或 `-d`/`--data`/`-F`/`-T` 的 `curl`/`wget`、容器或系统级修改）判为 `RequireApproval`（命中工作区有效记住规则除外）。
2. **`ExecutableApprovalInspectionDto`**：向已认证本地人类返回真实受长度保护的 `command`、`cwd`、目标路径/URL 与风险标签，仅精确掩码已知密钥/Token 字面量；若参数 JSON 畸形不可解析，强制 `inspectable: false` 并禁用批准按钮。

---

## 5. Linux 原生沙箱、工作区网络 V2 与本机预览网关

### 5.1 单一运行时上下文（`RuntimeContext`）
启动器与组合根必须从同一 `${ARBOR_DATA_DIR}` 派生并一致性校验：
- 数据库：`${ARBOR_DATA_DIR}/arbor.db`
- 持久内容库：`${ARBOR_DATA_DIR}/.blobs`
- 沙箱资格目录：`${ARBOR_DATA_DIR}/sandbox-authority`
- 受信任项目目录注册表：`${ARBOR_DATA_DIR}/trusted-workspaces.json`（`0600`，`TrustedProjectDirectories` 持久化受信任工作区根）
- 本机回环会话凭据：`${ARBOR_DATA_DIR}/daemon.token`（`0600`，默认随单用户守护进程生成并随干净退出清理）
- 工作区长期记忆目录：`${ARBOR_DATA_DIR}/workspace-memory/<workspaceId>/`（`MEMORY.md` 索引上限 200 行 / 25 KiB + 专题 `.md` 文件，由后台 Dreaming 维护，绝不写入用户项目仓库）
- 子工作区隔离根：`${ARBOR_DATA_DIR}/workspaces/<workspaceId>/`
- 独立验证临时目录：`${ARBOR_DATA_DIR}/verification-runs/<verificationId>/`
- 自动备份目录：`${ARBOR_DATA_DIR}/backups/`
**严禁在显式上下文存在时静默回退 `~/.local/share`、`./arbor.config.json` 或 `/tmp`。**

### 5.2 `linux-bwrap` 隔离执行契约
- 使用 `systemd-run --user --scope`（限制 `MemoryMax`、`MemorySwapMax=0`、`OOMPolicy=kill`、CPU 配额及整组进程信号回收）包裹 `bwrap`（`--unshare-user`、`--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--disable-userns`、`--cap-drop ALL`、`--die-with-parent`、只读 `/proc`）：
  - `Disabled` 与 `Restricted` 追加 `--unshare-net` 隔离网络命名空间；
  - `Enabled`（默认）不传 `--unshare-net`，直接共享宿主机网络命名空间（只读挂载 `/etc/resolv.conf` 与 `/etc/nsswitch.conf`，透传宿主代理环境变量），并在宿主存在有效 `SSH_AUTH_SOCK` Unix 套接字与 `~/.ssh/known_hosts` 普通文件时仅显式只读挂载该套接字至 `/run/arbor-ssh-agent.sock` 与 `known_hosts` 至 `$HOME/.ssh/known_hosts`（严禁挂载 `~/.ssh/id_*` 私钥），其余文件系统、PID、IPC、UTS、userns、能力集与 seccomp 隔离保持不变。
- 挂载校验拦截共享只读目录中的任何宿主机 `S_IFSOCK`；`libseccomp` 过滤器禁止嵌套命名空间逃逸与外部抽象套接字，同时**放行沙箱私有 tmpfs（`/tmp`、`/run`）内的路径型 `AF_UNIX` 套接字及同命名空间 loopback TCP**。
- 停止执行（`StopExecution` 或 fiber 取消）必须等待整个 systemd 单元进程组与关联网络代理句柄完全退出后方可返回结算。

### 5.3 `network-proxy-broker-v2` 与 `workspace-preview-gateway`
- **出站代理 V2（`Restricted` 模式）**：在 `Restricted` 白名单模式下，每工作区/执行通过受控 Unix socket 桥接宿主 `network-proxy-broker-v2`，支持客户端端到端 TLS 验证下的 IPv4/IPv6 公网 `:443` CONNECT、公开软件源 `:80` HTTP、宿主侧接入上游代理（凭据不进沙箱）以及非 MITM 宿主侧 Git Smart HTTP→HTTPS 代理（`git-proxy.sock`，沙箱内通过 `127.0.0.1:3129` 与 `url.insteadOf` 透明改写，仅放行标准 Git Smart HTTP 路由并于宿主 TLS 出站请求头注入 `Authorization: Basic`，明文凭据永不进入沙箱；阻断全部 RFC1918/回环/链路本地/元数据地址及宿主机 `$HOME/.ssh`）。`Enabled` 模式直接共享宿主机网络，不再强制启动 `network-proxy-broker-v2`。**退役旧版 V0 `network-socket-broker`、V1 `pref64-discovery` / `network-tls-authority` 及旧 `git-cred.sock` / `git-credential-helper.mjs`。**
- **本机开发预览网关**：仅转发用户显式开启的当前工作区内部端口至宿主机 `127.0.0.1:<ephemeralPort>`（独立隔离 Origin，严禁 `0.0.0.0`），支持 HTTP 与 HMR WebSocket，剥离控制面 Cookie/Authorization，随停止/撤权/退出同步关闭。

---

## 6. 双热缓存四段上下文编译与三大原生 Provider 矩阵

### 6.1 四段 KV Prefix Cache、4 KiB Blob 截流与自然复位（无机械 64 行截断、无机械 D19 折叠）
- **Planner 四段前缀缓存**：Seg 1（系统规则 + 控制面 Schema + 只读 `WorkspaceKnowledgeView`）→ Seg 2（Epoch 冻结块，附 `cacheBreakpoint: true`：受信任仓库规则 + 技能摘要 + `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/MEMORY.md` 精简索引 + 当前会话草稿本 `WorkingNotes` Base Snapshot）→ Seg 3（只追加执行前沿：每步精简回执与对话）→ Seg 4（按需尾部动态区：待消费 IRQ 与告警）。超长时调用 Arbor 原生语义压缩 Checkpoint（保留活跃草稿本与 Pin 住的 Blob）。
- **WarmMainExecutor 阶段热缓存与五道 CPU 工程护栏**：
  - **Semantic Chunk 派活粒度**：Planner 按完整小闭环下发微指令，避免单次只读/单行改动跨层来回；
  - **Append-Only D-Cache 文件版本失效**：内核追踪已读 `(path, contentHash)`，文件变更后在热期内严禁就地修改历史前缀字节，仅在末尾追加极短失效标记；在 Pipeline Flush 或全量复位时才物理清除过期旧观测；
  - **Clean Commit vs 脏步 Pipeline Flush**：顺畅步骤保持 Append-Only 复用热缓存；仅在单步内工具调用 `>= 6` 且含 `>= 2` 次报错重试、或净增上下文 `>= 12K tokens` 且含报错/试错噪音、或单步失败/被拒绝时，回退到步前检查点 `K`（保留前序 100% 前缀缓存命中）并追加三要素 Commit（生效改动、验证结果与 `.blobs` 句柄、1～2 句避坑备忘）；
  - **75% 步中水位优雅交接与自然复位**：不设人为步数封顶；单步内触达 75% 上下文安全水位时优雅暂停交接已完成/剩余清单给 Planner 并复位续跑；步间触达 ~65% 水位、Planner 显式 `reset_executor: true` 或 `frontier_epoch` 推进时干净复位；
  - **确定性 4 KiB 截流与回执硬门禁**：大工具输出与 Executor→Planner 汇报均由纯代码强制结构化截流（超 4 KiB 落 `.blobs` + 5 类纯函数确定性 `Previewer`：`shell_output`/`json`/`diff`/`code_text`/`binary_media`，`<= 400` 字预览）。
- **跨包单趟绑定**：支持 `"$name"` 原类型整值直替与 `"{{name}}"` 单趟非递归模板插值（防二次模板注入）；`mem(STORE, { val: "$reg" })` 遇 `BLOB_REF` 零拷贝透传并同事务写 `cpu_blob_pins`。

### 6.2 现网三大原生模型适配器、协议增量与角色分模
- 生产构建锚定现网 **3 大原生协议族**：`@arbor/provider-openai-responses`（`prompt_cache_key` + `text.format` 映射 `responseSchemaJson`）、`@arbor/provider-anthropic`（集中分配 `<= 4` 个 `cache_control: { type: "ephemeral" }` 断点：`tools[last]`、`system[0]`、Seg 2 `cacheBreakpoint: true`、`messages[last]`）、`@arbor/provider-gemini`（稳定前缀隐式/显式缓存 + `generationConfig.responseSchema`）。已退役的旧 `provider-openai` Chat Completions 不得在生产闭包复活。
- 扩展 `PortableModelRequestV2` 增量字段：`cacheBreakpoint?: true`、`responseSchemaJson?: string`、`toolChoice?: "auto" | "none"`。
- **可选角色分模路由**：支持在设置页分别指定 `Planner`、`Executor`、`Dreaming`（及既有 `Compaction`、`IndependentVerifier`）部署 ID；未显式分模时全部自动复用默认部署。
- 凭据以 `0600` 原子写入私有文件（先写临时文件 + `fsync` + `rename` + 目录 `fsync`，响应永不回显明文 Key）；配置修改经进程内配置快照刷新对后续新发起回合直接热生效。
- 模型部署与 `qualified-models.manifest.json` 比对：精确命中候选发布资格指纹返回 `qualificationStatus: "Verified"`，其余连通性通过模型返回 `"Experimental"`。

---

## 7. 单机 SQLite Schema 61 基线、两阶段崩溃恢复与备份升级矩阵

### 7.1 Schema 60 → Schema 61 增量迁移与现网真实表名对齐
- 公开升级基线沿 **Schema 59 (`v1.0.0`) → Schema 60 (`v3.0.0`) → Schema 61 (`v3.1.0`)** 非破坏性演进（均登记于 `arbor_release_lineage` 并在迁移前自动生成一致性备份）：
  - **Schema 60 基线**：`workspaces.current_frontier_epoch`、`action_approvals` 内核审计列及 8 张内核/整理表（`cpu_runs`、`cpu_packets`、`cpu_instruction_intents`、`cpu_registers`、`cpu_working_notes`、`cpu_blob_pins`、`cpu_irq_queue`、`workspace_dream_runs`）；
  - **Schema 61 增量**：
    1. `verifications` 表重构支持统一工作区与工作项验证：`work_id TEXT NULL REFERENCES works(work_id)`、新增 `trigger_kind`（`WorkCompletion | DeliveryGate | HumanManual`）、`verification_tier`（`Fast | Standard`）、`source_execution_id`、`changeset_digest`，配对双部分唯一索引（有 `work_id` 时每 `(work_id, target_work_revision)` 至多 1 个 `Open`；无 `work_id` 时每 `owner_workspace_id` 至多 1 个 `Open`）及按 `(owner_workspace_id, changeset_digest)` 查重索引；
    2. 新增 `cpu_warm_sessions` 表：按 `(workspace_id, frontier_epoch)` 持久化 `WarmMainExecutor` 消息前沿、D-Cache、`warm_epoch`、`estimated_tokens`、`paused_approval_json` 与单调递增 `next_inner_tool_seq`，彻底消除重启与 `Ask` 审批恢复时的上下文丢失与 `ToolInvocationIdentityConflict`；
    3. `conversation_response_jobs` 增量 `verification_id`、`verification_verdict`、`baseline_changeset_digest`、`verification_rework_count` 字段支撑 OS 交付关口自动触发外部独立验收、自动打回返工计数与不可伪造验证状态徽章。
- 守护进程启动获取 `${ARBOR_DATA_DIR}` 独占单写者锁，在同一启动独占恢复事务中执行**两阶段崩溃恢复与全局 Tool-Pairing 闭合**：
  1. `AWAITING_APPROVAL` 保持原位挂起；`INTENT_PENDING`（未启动进程）复核权限后继续；`INTENT_DISPATCHED` 且 `non_idempotent = 1`（全部 `shell@3` 与外写 MCP）一律置 `OUTCOME_UNKNOWN` → `OutcomeUnknownBlocked`（二次重启幂等不重复告警、0 自动重放）；
  2. 人类提交 `ResolveOutcomeUnknownAction`（`MarkCompleted | Abandon | ReExecute`）或发生 `ReadmissionHold`/`StopExecution`/`CancelWork`/`HumanRevoked` 离场时，同事务写 WAL 闭合记录并补齐 `cpu_packets.tool_call_refs_json` 全部成对 `PortableToolResult`，确保 0 孤儿调用 HTTP 400；
  3. 孤儿 `IndependentVerifier` 清理旧 `verification-runs/<verId>` 目录并在重试上限内自动重排。

### 7.2 自动一致性备份与无损升级恢复
- 当启动检测到较低公开谱系版本（如 Schema 59 `v1.0.0` → Schema 60 `v3.0.0`）或执行 `arbor upgrade` 时：
  1. 在执行任何迁移 SQL 前，执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并完整复制 `arbor.db`、`.blobs/`、`workspace-memory/` 与项目目录登记至 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/`，写入逐文件 SHA-256 `backup.json` 并校验；
  2. 自动备份按 FIFO 保留**最近 5 份且不超过 30 天**（用户手动创建的备份永久保留不自动清理）；`adapters/blob-local` 仅在 `cpu_blob_pins` 计数为 0 且无规范表引用时回收物理文件；
  3. 若迁移或迁移后外键/完整性校验失败，立即中止且绝不覆盖原库，向 CLI 与 Web 诊断面返回结构化恢复指引。

---

## 8. 统一双面传输边界与 Web 工作台契约

### 8.1 为什么存在两类 HTTP 表面及其严格分工

客户端严禁自行推导领域状态或权限（`Client renders authoritative projections and submits typed intents`）。服务端 HTTP 表面按**语义性质**严格划分为两个互补平面（共享统一的 `Host`/`Origin`/`Sec-Fetch-Site` 防护与认证边界——默认生成 `0600` 的 `${ARBOR_DATA_DIR}/daemon.token`，由 CLI 以 `#token=` URL 片段引导浏览器并在 `SessionContext` 写入 React 内存后立即通过 `history.replaceState` 剥离，同时通过 `POST /auth/exchange` 在服务端签发同源 `HttpOnly; SameSite=Strict` 会话 Cookie `arbor_session=<256-bit sid>`（`POST /auth/logout` 销毁），使 F5 刷新、新标签页与进程重启后仍保持已认证且浏览器 JS 永不触碰 `document.cookie` / WebStorage；`/model-setup` 在本机回环或已显式配置认证器的远端监听上允许已认证 `user:local` 提交；仅显式设置 `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` 的测试环境允许免令牌回环）：

| 传输平面 | 路由前缀 | 承载职责与判定标准 |
|---|---|---|
| **领域命令与投影平面（Domain Plane）** | `POST /commands`<br>`POST /views/:view`<br>`WS /ws`（仅推送视图失效帧） | 凡改变**项目内业务领域状态机与审计事件流**的操作（创建项目/子工作区、派发/纠偏/停止/原位重试/验收/封存替代任务、切换工作区权限档位、审批裁决、`OutcomeUnknown` 裁决、重绑目录）统一走幂等回执管线 `/commands`；所有领域读模型统一走 `/views/:view` |
| **宿主配置与运维平面（Host & Ops Plane）** | `/api/v1/settings/*`<br>`/api/v1/environment/*`<br>`/api/v1/preview/*`<br>`/api/v1/works/:id/diff`<br>`/api/v1/workspaces/:id/diff`<br>`/api/v1/workspaces/:id/merge-to-parent`<br>`/api/v1/workspaces/:id/verify`<br>`/api/v1/maintenance/*` | 凡操作**进程级外部服务凭据文件、宿主 Linux 沙箱探针重检、本机端口预览代理映射、大体积实时 Git/文件树 Diff 流（含工作区级 `baseCommitSha` Diff）、工作区级变更集范围校验合入父工作区（Merge-to-Parent）、工作区级按需隔离临时副本验证（不建 `Open Work`）、数据库/Blob 备份恢复与手动版本检查**的宿主级运维动作，统一经 `/api/v1/*` 暴露；同时投影视图在 `HumanConversationTurn` 暴露 `senderKind` / `senderLabel` / `humanPrincipal` 并在 `TreeViewNode` 暴露 `isExecuting`（由 `activeMainExecution` 在 Attention 叠加前直接派生） |

> **收口约束**：`/api/v1/*` 中若提供涉及领域状态变更的便捷端点，其内部处理器**必须委托调用同一个 `CommandGateway`**，严禁绕过应用层直接裸写 SQLite 领域表。

### 8.2 Web 工作台前端契约（`apps/web`）
1. **命令幂等提交锁（`useCommandSubmission`）**：遇到明确不可重试错误（400/403/409）立即释放 `commandId` 允许修改重提；遇到网络超时或结果未确认错误进入 `retry-locked` 锁定全部表单输入，仅允许复用原 `commandId` 重试或经刷新确认后显式放弃重填，杜绝修改选项后误发旧载荷。
2. **双主题与双语无障碍设计系统**：支持 **浅色（纸感深林绿）/ 暗色（深林暗调）/ 跟随系统**（满足 WCAG 2.1 AA 对比度，等宽字体含 CJK 回退防豆腐块）；原生内置完整 `zh-CN` / `en` 类型安全字典（`Workspace` 中文统一译为 **“工作区”**，机器长 ID 收折，零裸枚举落入 DOM）。
3. **核心交互面**：首启三协议模型门禁；新建项目直达主工作台；对话区以清晰折叠卡片展示 Planner 微指令与 Executor 执行过程（大输出显示预览并支持查看完整 `.blobs` 原文）；工作区提供可折叠「**记忆**」面板（只读草稿本、查看/编辑/删除长期记忆与手动「立即整理」）；设置页提供 Dreaming 开关/四道护栏与 Planner/Executor/Dreaming 可选分模配置；树节点对 `SUSPENDED_WAIT_EXTERNAL` 显示无红点等待态；流内未脱敏透明审批卡与右侧 Diff 验收抽屉；断连最多 4 次指数退避重连且不清空当前页面只读上下文。

---

## 9. Arbor v3.1 分阶段落地路线图（`V3.1-S1` → `V3.1-S3`）

在完成 `v3.0`（`V3-S1`–`V3-S3` + 内部自动 Linux 沙箱自愈）与本 Stage 0（`v3.1` 规范基线升级）后，按 3 个独立可验证的工程阶段合入生产实现：

| 阶段 | 工程交付范围 | 目标源码位置 |
|---|---|---|
| **`V3.1-S1`** | **Schema 61 + Semantic-CPU 长时续航、瞬态容错与工具链硬化**：SQLite Schema 61（统一 `verifications`、`cpu_warm_sessions`、`conversation_response_jobs` 门禁列 + 自动备份迁移）；`ProviderRuntime` 指数退避与无副作用超时重试；`WorkReadmissionGate` 区分瞬态/终态 + 熔断自动重试；`WarmMain` 捕获 `EProvider`/`ContextLimitExceeded` 与持久化重启恢复；`read_blob` + `transform` Blob 解引用 + `dst`/`inputs`/`after` 寄存器打通；Seg 2/4 纳入预算 + `CpuIrqStore.markConsumed()` + `evaluateExternalWakeGuard`；`Dreaming` 跨 epoch 修复与异步化；Executor 联网/`assert` `cwd`/`ParallelReadOnly` 真并行与水位/`background_process` 实时日志流与 P2 IRQ | `packages/{domain,ports,model-context,agent-runtime,execution-runtime,provider-runtime,tool-runtime}`, `adapters/{persistence-sqlite,sandbox-*}`, `apps/single-workspace` |
| **`V3.1-S2`** | **外部独立验收 Agent × OS 交付关口 + 退场扁平 JSON + 长时续跑**：下线扁平 JSON `workspace-verify-agent` 与 `workspace-verify-report-store`；实现统一 `StartWorkspaceVerification`（`DeliveryGate | HumanManual`）、`changesetDigest` 内容寻址去重、Phase 0 确定性预检优先与外部隔离 `IndependentVerifier`（内核强注入原始需求 + 真实 Diff、仅客观可证伪项判 `Fail`）；实现 Root OS 交付关口自动触发与 `Fail` 自动打回返工循环（默认最多 2 轮）、不可伪造验证状态徽章、Root 超 96 轮检查点续跑与真 `wait_external` 挂起；前端对话区呈现交付验收状态与证据卡片，右侧栏统一展示权威 SQLite 验证审计记录 | `packages/{domain,ports,application,agent-runtime,projection-runtime,api-contracts}`, `adapters/persistence-sqlite`, `apps/{single-workspace,web}` |
| **`V3.1-S3`** | **多工作区自治闭环、`Ask` 权限对齐与 Prompt 清理**：对齐 `Ask` 模式至 §3.1（工作区内写文件与常规本地构建/测试直通、外发/高危保留审批，**严格保留 L0→L1 人类审批**）；子工作区默认走结构化 `Work` + 按模块可选 `requireVerification`（避免多层重复验证）+ `merge_child` 支持 `wref_` 与验证检查 + `AcceptWorkOutcome` git `baseCommitSha` 推进 + `InboxEpisode` 防吞消息 + 合并冲突引导；消除全部 Prompt-vs-Runtime 矛盾与幽灵工具 | `packages/{application,agent-runtime,model-context,tool-runtime}`, `apps/single-workspace` |
