# Arbor Detailed Implementation Design

**Version:** 4.0
**Status:** FROZEN — Unified v4.0 Executable Contracts（受控默认网络 × 控制面隔离 × 统一扩展治理 × 规划执行分离 × 统一验证 × Schema 61 基线）
**Date:** 2026-12-20
**Depends on:** `Arbor System Design Specification v4.0`
**Owns:** 包拓扑与依赖矩阵、领域类型与状态机契约、应用命令与权限解析器、规划者与执行者工具面、Linux 原生沙箱与受控网络协议、上下文编译与模型适配、持久化基线与恢复/备份矩阵、双面传输与 Web 工作台契约、扩展实现契约索引、**参数表**、v4.0 落地路线图
**Does not own:** 产品使命（`00`）、用户可感知场景（`01`）、领域语义与不变量（`02`）
**Change record:** `docs/decisions/2026-12-20-arbor-v4-0-docs-reorganization-network-and-extensions.md`

---

## 0. 文档定位与子契约索引

本文是 Arbor 的可执行实现总纲。细化规范按**领域职责**组织于 `docs/design/implementation/`：

| 文档 | 归属范围 |
|---|---|
| [00-naming-conventions.md](implementation/00-naming-conventions.md) | 命名规则、平实术语与代码标识符对照表、退役名称 |
| [domains/01-workspace-and-isolation.md](implementation/domains/01-workspace-and-isolation.md) | 项目目录绑定、子工作区隔离根、变更集交付、范围校验与合入、受保护路径挂载 |
| [domains/02-work-verification-acceptance.md](implementation/domains/02-work-verification-acceptance.md) | `Work` 生命周期、自然语言纠偏、原位恢复、交付关口与分级验证、原子验收 |
| [domains/03-permissions-sandbox-network.md](implementation/domains/03-permissions-sandbox-network.md) | 双轴权限、统一审批与记住规则、`linux-bwrap`、受控网络与域名名单、网络放宽、本机预览网关 |
| [domains/04-conversation-context-runtime.md](implementation/domains/04-conversation-context-runtime.md) | 规划者 × 执行者运行时、上下文编译与缓存、外置输出与句柄、事件收件箱、会话代次、记忆与离线整理 |
| [domains/05-tools-and-providers.md](implementation/domains/05-tools-and-providers.md) | 各角色工具面、内置工具契约、命令分类、模型协议适配与角色分模 |
| [domains/06-persistence-recovery-ops.md](implementation/domains/06-persistence-recovery-ops.md) | 单写者 SQLite、两阶段崩溃恢复、备份与升级、后台活动调度 |
| [domains/07-transport-and-web-surface.md](implementation/domains/07-transport-and-web-surface.md) | 控制面认证、`/commands` + `/views` + `/api/v1/*` 双面传输、Web 工作台、终端界面与无头命令行 |
| [domains/08-inter-workspace-protocol.md](implementation/domains/08-inter-workspace-protocol.md) | 工作区树形协作协议、静默等待、防乒乓与会话代次 |
| [domains/09-extensions.md](implementation/domains/09-extensions.md) | 扩展来源与信任、Skills 与项目指令、MCP、钩子、插件、定时任务、通知、外部集成 |

本文与领域契约冲突时以本文为准；二者与 `02` 冲突时以 `02` 为准，并按 `GOVERNANCE.md` 登记设计缺口。

---

## 1. 包架构与单向依赖图

### 1.1 允许的内部直接依赖（`ALLOWED_EDGES`）

全仓采用严格有向无环图，由 `tests/architecture/**` 静态分析强制执行：

| 包路径 | 允许直接依赖 | 职责与硬约束 |
|---|---|---|
| `packages/domain` | 无 | 纯领域值对象、ADT、状态转移与不变量（`R = never`，零基础设施导入） |
| `packages/ports` | `domain` | 仓储、沙箱、工具、模型、投影、时钟/事务端口接口 |
| `packages/application` | `domain`, `ports` | 应用命令处理器、`CommandGateway`、纯权限决策器 `AuthorityResolver`（`R = never`） |
| `packages/model-context` | `domain`, `ports` | 回合画像解析、按预算组装上下文、压缩检查点选择（不得依赖 `tool-runtime`） |
| `packages/agent-runtime` | `domain`, `ports`, `application`, `model-context` | 规划者控制循环、主执行者 / 只读调研 / 无工具提炼、确定性数据算子、自检、原位审批恢复与崩溃恢复 |
| `packages/execution-runtime` | `domain`, `ports`, `application`, `agent-runtime` | 单活跃主 `Execution` 调度、静默等待与唤醒、后台活动调度、启动恢复编排 |
| `packages/provider-runtime` | `ports` | 模型流式调用、缓存断点/结构化输出/工具选择透传、无副作用瞬断重试与错误归一 |
| `packages/tool-runtime` | `domain`, `ports` | 内置工具目录、双轴权限复核、审批消费、输出外置、沙箱调用、MCP 客户端、钩子执行 |
| `packages/projection-runtime` | `domain`, `ports` | 只读视图投影、待处理事项聚合、工作区知识视图、草稿本/长期记忆/静默等待态投影（**严禁决定权限**） |
| `packages/api-contracts` | `domain` | `effect/Schema` 前后端共享 DTO、命令载荷与双语结构化错误码 |
| `adapters/persistence-sqlite` | `domain`, `ports` | SQLite 仓储、事务、迁移与事件日志 |
| `adapters/blob-local` | `domain`, `ports` | 外置输出内容库（原子写、引用钉住防回收、SHA-256 校验） |
| `adapters/environment-resolver-local` | `domain`, `ports` | 项目目录、Git worktree、快照指纹与数据目录路径解析 |
| `adapters/sandbox-native-posix` | `domain`, `ports` | Linux `bubblewrap` + `systemd` 用户单元 + `libseccomp` 进程隔离执行器 |
| `adapters/sandbox-local` | `domain`, `ports` | 挂载边界校验、子工作区副本与验证临时副本的拷贝/清理 |
| `adapters/provider-{openai-responses,anthropic,gemini}` | `domain`, `ports` | 三大原生模型协议适配器 |
| `adapters/secret-{file,env}` | `domain`, `ports` | `0600` 本机私有凭据文件与受控环境变量读取 |
| `adapters/worker-local` | `domain`, `ports` | 本机进程内执行工作器 |
| `apps/single-workspace` | 生产所需内部包与生产适配器 | 守护进程组合根、传输层、出站代理、预览网关、后台活动运行器（**严禁依赖 `provider-fake`、`provider-testecho` 或测试裸跑端口**） |
| `apps/web` | `api-contracts`, `domain` | React 19 + TanStack Query + Tailwind v4 + Radix UI 本地工作台 |
| `packages/testkit`、`adapters/provider-{fake,testecho}` | 测试专用 | 仅限测试引用，严禁进入生产构建闭包 |

> **工程红线**：禁止跨包深层路径导入（只经 `index.ts` 导出）；禁止全局 Service Locator 或宽泛 catch-all 错误；源码与测试单文件行数上限见 §10（`pnpm check:source-lines`）。

---

## 2. 核心领域类型与状态机契约（`packages/domain`）

### 2.1 权威标识符

- **核心领域标识**：`ProjectId`（`prj_`）、`WorkspaceId`（`ws_`）、`WorkId`（`wrk_`）、`ExecutionId`（`exe_`）、`SessionId`（`ses_`）、`DeliverableId`（`del_`）、`DependencyId`（`dep_`）、`VerificationId`（`ver_`）、`AcceptanceId`（`acc_`）、`CommandId`（`cmd_`）、`ApprovalId`（`apr_`）、`RuleId`（`rul_`）。
- **内部事件与证据标识**：`MessageId`（`msg_`）、`ProviderTurnId`（`ptn_`）、`ToolInvocationId`（`tin_`）、`EventId`（`evt_`）、`EvidenceId`（`evd_`）、`ArtifactId`（`art_`）、`DecisionId`（`dec_`）、`PermissionGrantId`（`pgr_`）。
- **明确不存在**：`AgentId`、`MemoryId`、`SpecialistId`。

### 2.2 `Workspace`、隔离根与网络授权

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
  /** 允许交付修改的相对路径 glob（如 ["packages/auth/**"]）；["**"] 表示全仓 */
  readonly allowedWriteGlobs: ReadonlyArray<string>;
}

export type WorkspacePermissionMode = "Plan" | "Ask" | "Bypass";
export type WorkspaceNetworkMode = "Disabled" | "Restricted" | "Enabled";

/**
 * v4.0 单一工作区沙箱与网络授权账本（Issue #411 R1）：
 * 扩展既有 WorkspaceSandboxAuthorization，不另建并行 WorkspaceNetworkGrant 实体。
 */
export interface WorkspaceSandboxAuthorizationPolicyV2 {
  readonly profile: "ReadOnly" | "WorkspaceWrite";
  readonly networkPolicy: {
    readonly version: 1;
    readonly mode: WorkspaceNetworkMode; // 默认 Restricted；Enabled 即共享宿主网络放宽
    readonly destinations: ReadonlyArray<string>; // 账本显式允许的 HTTPS origin
  };
  readonly sshAgentForwarding: boolean; // 默认 false；SSH agent 转发放宽开关
  readonly expiresAt: string | null;
  readonly origin:
    | { readonly kind: "SystemInitialization" }
    | { readonly kind: "Human"; readonly principal: string }
    | {
        readonly kind: "Parent";
        readonly parentWorkspaceId: WorkspaceId;
        readonly parentAuthorizationRevision: number;
        readonly parentExecutionId: ExecutionId;
      };
}

/** v4.0 统一工作区记住规则（Issue #411 R2/R3），承接审批记住与设置页限时/永久规则。 */
export interface WorkspacePermissionRuleV2 {
  readonly ruleId: string;
  readonly workspaceId: WorkspaceId;
  readonly ruleKind: "Command" | "Domain" | "Tool";
  readonly matchMode: "Exact" | "Prefix"; // Command 支持 Exact|Prefix；Domain/Tool 固定 Exact
  readonly targetPattern: string; // 命令模式 / 主机名 / mcp__<server>__<tool>
  readonly expiresAt: string | null; // 可选限时（如 1h/8h/24h）或 null 永久
}
```

- `Root Workspace` 使用 `ProjectRootDirect`；子工作区使用 `IsolatedGitWorktree`（父目录为有效 Git 仓库）或 `IsolatedSnapshotCopy`，绝不共享父工作区的可写宿主路径。
- **单一权威与单调继承**：文件能力、网络模式、账本显式 `destinations` 与 `sshAgentForwarding` 全部由 `WorkspaceSandboxAuthorization` 统一承载。人类对某工作区完全撤权（`state = "Revoked"`）或部分收紧（`origin.kind = "Human"`）后，父工作区不得覆盖撤权锁或在任何维度上放宽超过人类设定的上限；父工作区自身失效或收紧时，经其下放的子工作区授权同步失效并终止相关运行中进程组。
- **有效域名名单**：`Restricted` 下放行 `预置名单 ∪ authorization.networkPolicy.destinations ∪ 未过期的本工作区记住域名`；人类完全撤权（`RevokeWorkspaceSandboxAuthorization`）时同步清空本工作区记住域名。

### 2.3 `Work` 生命周期、修订与封存

```ts
export type WorkLifecycle = "Open" | "Completed" | "Cancelled";

export interface SealedWorkMetadata {
  readonly sealedAt: string;
  readonly reasonCode: "CorruptRecord" | "UnprovableLineage" | "MissingCriticalBlob";
  readonly replacedByWorkId: WorkId | null;
}
```

- `WorkRevision` 从 `1` 单调递增，**仅在 `ContractAmendment` 时 `r → r+1`**；`DirectionGuidance` 与 `RetryWorkExecution` 保持不变，不作废当前修订上的 `Deliverable` 与 `Verification`。
- `sealedMetadata != null`（`SealedReadOnly`）时，一切推进执行或产生外部副作用的命令返回 `work/sealed-read-only`。

### 2.4 `Execution` 绑定与执行架构契约（`packages/domain/src/semantic-cpu/`，`R = never`）

```ts
export type ExecutionEpisodeBinding =
  | { readonly _tag: "ConversationResponseEpisode"; readonly workspaceId: WorkspaceId; readonly messageId: string }
  | { readonly _tag: "WorkEpisode"; readonly workspaceId: WorkspaceId; readonly workId: WorkId; readonly workRevision: WorkRevision }
  | { readonly _tag: "InboxEpisode"; readonly workspaceId: WorkspaceId; readonly upToInboxSeq: number }
  | {
      readonly _tag: "ExecutionBoundAgentBinding";
      readonly hostWorkspaceId: WorkspaceId;
      readonly role:
        | { readonly _tag: "ReadOnlySubagent"; readonly parentExecutionId: ExecutionId } // 只读解码兼容；新写路径由只读调研形态承接
        | {
            readonly _tag: "IndependentVerifier";
            readonly verificationId: VerificationId;
            readonly workId: WorkId | null;
            readonly targetWorkRevision: WorkRevision | null;
            readonly profile: "Standard" | "FastCheck";
          };
    };

/** 执行者形态（02 §1.2）。 */
export type ExecutorDispatchMode =
  | "WarmMain"          // 主执行者：读/写/shell/数据算子/自检，shell 串行
  | "ParallelReadOnly"  // 只读调研：无写、无 shell、不写草稿本
  | "PureExtract";      // 无工具提炼：无工具、无历史

export type EffectClass = "READ_ONLY" | "IDEMPOTENT" | "SIDE_EFFECT";
export type TrustLevel = "CONTROL" | "UNTRUSTED_DATA";
/** 外置输出句柄（02 §4.3 "句柄引用"）的规范化引用形式。 */
export type CanonicalRegRef = `t${number}_p${number}.${string}` | `t${number}_irq${number}.${string}`;

export interface RegisterAuditMeta {
  readonly kind: string;
  readonly sizeBytes: number;
  readonly trustLevel: TrustLevel;
  readonly sourceKind: string;
  readonly externalTainted: boolean; // 单调 OR 传播，用于审计与防权限篡改
  readonly originTag?: string;
}
```

- 同一 `Workspace` 任一时刻至多一个活跃主 `Execution`（`ConversationResponseEpisode | WorkEpisode | InboxEpisode`）；对话与 `Work` 回合统一由规划者 × 执行者驱动；`IndependentVerifier` 运行于独立临时副本，与主工作区零状态共享。
- 无活跃主执行且有多个可运行 `Open Work` 时，按 `(priority DESC, createdAt ASC, workId ASC)` 选取，不启动模型。

---

## 3. 应用命令契约（`packages/application`）

所有领域状态变更经 `CommandGateway` 在单一 SQLite `BEGIN IMMEDIATE` 事务内完成幂等回执登记、纯权限校验、状态转换与领域事件追加。`/api/v1/*` 上涉及领域状态的便捷端点必须委托同一 `CommandGateway`。

| 命令 | 调用主体 | 语义与事务不变量 |
|---|---|---|
| `CreateProject` | 人类 | 绑定经宿主校验的真实目录创建 `Project` 与根工作区；沙箱合格时同事务写入 `SystemInitialization`（**`WorkspaceWrite × Restricted`**，无网络放宽）与默认 `Ask`。拒绝空目录与 `ConversationOnly` |
| `RenameProject` / `CloseProject` | 人类 | 校验 `expectedRevision` 重命名活跃 `Project`；或凭 `confirmed: true` 同事务关闭 `Project`、请求停止全部未结算 `Execution`、取消待决可执行审批与非运行中对话响应任务 |
| `RebindProjectDirectory` | 人类 | 为 `LegacyUnknown` 只读旧项目绑定真实目录，生成新 `ResourceBoundary` 修订 |
| `SubmitHumanMessage` / `ResumeConversationResponse` / `CancelConversationResponse` | 人类；定时任务以人类主体提交；直接父工作区（内部，经 `guide_child`） | 向任一活跃工作区提交对话消息，或校验 `expectedJobRevision` 恢复（`NeedsAttention → Queued`）/ 取消非运行中对话响应任务（运行中响应须经 `StopExecution` 停止）；外部 HTTP/WS 仅限人类；父工作区写入时携带 `senderKind: "ParentWorkspace"`；定时任务写入时携带 `senderKind: "Schedule"` 与计划 ID，并把本回合有效档位截断为 `min(workspaceMode, Ask)`；支持可选 `pinnedSkillIds` 与 `contextMentions` |
| `CompactSessionContext` / `ClearRootConversation` | 人类 | 人工触发规划者语义压缩（推进上下文压缩代次），或推进会话代次（`workspaces.current_frontier_epoch + 1`）：同事务归档清空草稿本与外置输出引用、释放钉住、复位主执行者，迟到的旧代次事件只归档 |
| `TriggerWorkspaceDream` / `UpdateWorkspaceLongTermMemory` | 人类 / 后台活动调度器 | 手动或经护栏自动执行离线记忆整理（写 `workspace_dream_runs` 与 `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/`）；或由人类在记忆面板编辑/删除长期记忆 |
| `AnswerClarificationQuestion` | 人类 | 回复 `ask_question` 挂起的结构化提问，原位恢复对应 `Execution` |
| `AssignWork` | 人类 / 父工作区 | 在目标工作区创建 `Open Work`；父工作区可设 `requireVerification`（默认 `false`：合入父层后统一验证） |
| `CreateChildWorkspace` | 人类 / 父工作区 | 建立子工作区记录、`ResponsibilityScope`、不超父级上限的初始权限与网络授权，初始化隔离根，并**同事务创建首个结构化 `Work`**（不再接受 `initialPrompt`）；根工作区的首次拆分需附人类批准决策 |
| `RecordDecision` | 人类 | 现行实现中对待决子工作区拆分提案（`FormationProposal`）执行 `Approve \| Reject \| Modify`（校验 `expectedProposalRevision`）并写入履行意向；`V4-S4` 收敛时需确认是因 `Modify` 能力保留，还是并入 `ResolveApproval(Formation)` |
| `SteerWork` | 人类 / 父工作区 | `DirectionGuidance` 追加引导、不递增修订；`ContractAmendment` 更新结构化要求并推进 `WorkRevision`（`urgency = "Critical"` 同步安全停止） |
| `CancelWork` | 人类 / 父工作区 | 校验 `expectedWorkRevision` 将 `Open Work` 置为 `Cancelled`；若为当前 `Work`，同事务清除 `currentWorkId`、清理等待与阻塞并推进工作区前沿代次 |
| `StopExecution` | 人类 / 父工作区 | 中断模型流、终止 systemd 沙箱进程组、预览映射与该工作区的待决网络审批 |
| `RetryWorkExecution` | 人类 / 父工作区 | 环境修复后清除当前 `(WorkId, WorkRevision)` 的再入场保持并准入新 `WorkEpisode`，修订与既有交付/验证不变 |
| `StartVerification` / `StartWorkspaceVerification` / `ConcludeVerification` / `RetryVerification` | 交付关口 / 系统 / 人类 / 验证者 | 统一验证引擎：绑定 `Work`（`WorkCompletion`）或面向活跃工作区（`DeliveryGate` / `HumanManual`）；按 `(workspaceId, changesetDigest)` 去重；系统注入原始需求与真实 Diff；临时副本中先确定性预检再独立验证；`DeliveryGate` 失败自动打回返工（轮次上限见 §10）；孤儿验证经 `RetryVerification` 单事务结案为 `Unknown(Orphaned)` 并在同版本启动后继独立验证 |
| `ProduceChangesetDeliverable` | 子工作区 Agent | 固化 `baseSnapshot → headSnapshot`、`changedPaths[]` 与 Diff 引用，标记是否越出 `ResponsibilityScope` |
| `AcceptWorkOutcome` | 人类（根）/ 父工作区（子，经 `review_delivery(Accept)`） | 校验 `(workId, currentRevision, passVerificationId 或雇主集成验证豁免)`：根 `Work` 仅接受人类，同事务置 `Completed`；子 `Work`（含 `OutOfScopeChanges` 须附范围批准）原子合入父环境、推进子工作区 `baseCommitSha` 并同事务置 `Completed`（冲突返回 `ChangesetMergeConflict`）。**这是模型侧唯一的合入入口** |
| `RequestWorkRework` | 父工作区（经 `review_delivery(Rework)`） | 附意见打回同一 `Work`，唤醒子工作区 |
| `MergeWorkspaceToParent` | 人类 | 人类在界面对活跃子工作区执行工作区级合入；与 `AcceptWorkOutcome` 共用范围守卫、冲突处理与审计；不需要 `Open Work` |
| `RetireChildWorkspace` | 人类 / 父工作区 | 无活跃进程后置 `Retired` 并删除 `${ARBOR_DATA_DIR}/workspaces/<wsId>/` |
| `SetWorkspacePermissionMode` | 人类 / 父工作区 | 切换 `Plan \| Ask \| Bypass`（校验 `<= parentEffectiveCeiling` 且无人类收紧/撤权锁） |
| `AuthorizeWorkspaceSandbox` | 人类 / 父工作区（经 `allocate_workspace_sandbox`） | **单一工作区沙箱与网络授权写入入口**（R1）：授予或调整 `profile`（`ReadOnly \| WorkspaceWrite`）、`networkPolicy`（`Disabled \| Restricted \| Enabled` + 显式 `destinations`）、`sshAgentForwarding` 与可选 `expiresAt`。共享宿主网络（`Enabled`）与 `sshAgentForwarding` 仅允许人类首次授予，父工作区只能在自身有效上限内下放，且不得覆盖人类撤权锁或放宽人类已收紧的任一维度 |
| `RevokeWorkspaceSandboxAuthorization` | 人类 | 写入 `HumanRevoked` 耐久撤权锁，立即终止该工作区正在运行的沙箱进程组与预览映射，并**同步清空本工作区已记住的域名规则**；父工作区无法自行恢复，唯有人类重新提交 `AuthorizeWorkspaceSandbox` 方可解除 |
| `ResolveApproval` | 人类 | **统一处理 02 §3.2 全部 5 类审批**（`Command \| Domain \| Tool \| Scope \| Formation`，R2）：`ApproveOnce \| ApproveAndRemember \| RejectWithFeedback`。携带 `expectedRevision` 乐观并发校验；记住粒度按审批种类保留（`Command`: `Exact \| Prefix`，`Domain`: 精确主机名，`Tool`: `mcp__<server>__<tool>`，`Scope`/`Formation`: 不可记住）；批准时原子消费审批并原位恢复挂起执行；拒绝时中止当前步并把反馈交回规划者 |
| `AddWorkspacePermissionRule` / `RevokeWorkspacePermissionRule` | 人类 | 在设置页为当前工作区新增或撤销记住规则（`Command \| Domain \| Tool`），支持可选 `expiresAt`（如 `1 / 8 / 24` 小时或永久），不向子工作区继承（R3） |
| `ResolveOutcomeUnknownAction` | 人类 | 对结果未知的非幂等调用执行 `MarkCompleted \| Abandon \| ReExecute`；同事务写 WAL 闭合并合成配对工具结果（`ReExecute` 递增 `attempt`，使用 `:a${attempt}` 新 `ToolInvocationId`） |
| `CreateReplacementWork` | 人类 | 基于 `SealedReadOnly` 历史 `Work` 新建干净替代 `Work`（记录 `replacedSealedWorkId`，不继承未决副作用） |
| `SetProjectExtensionTrust` | 人类 | 把项目目录标记为受信任/取消信任，并记录当时仓库级可执行扩展的内容指纹；指纹变化后需重新确认（见 `domains/09`） |

> **授权与审批既有命令对账结论（Issue #411 R1–R3）**：
> - **保留并扩展**：`AuthorizeWorkspaceSandbox`、`RevokeWorkspaceSandboxAuthorization`（作为唯一工作区沙箱与网络授权命令，取消独立的 `SetWorkspaceNetworkMode` / `GrantNetworkRelaxation` / `RevokeNetworkRelaxation`）。
> - **由 `ResolveApproval` 取代（仅保留只读解码与历史回放兼容，严禁新写入）**：`ResolveExecutableApproval`、`ResolveControlApproval`；升级瞬间仍挂起的旧审批须可直接经 `ResolveApproval` 裁决或显式失效提示，严禁卡死。
> - **由 `ResolveApproval(ApproveAndRemember)` + `AddWorkspacePermissionRule` / `RevokeWorkspacePermissionRule` 取代（仅保留只读兼容）**：`GrantPermission`、`RevokePermission`（升级迁移时自动把当前有效、主体为 `WorkspaceAgent` 的 `PermissionGrant` 迁入 `workspace_permission_rules`，保留限时 `expires_at`；未使用的 `HumanPrincipal` / `Execution` 旧记录仅只读归档）。
> - **正式退役（仅保留只读解码兼容）**：`DecideSandboxPolicy`（同步移除前端 `DecideSandboxPolicyForm`）。

---

## 4. 工具面、内置工具与确定性算子（`packages/tool-runtime` & `model-context`）

### 4.1 各角色工具暴露矩阵

各角色工具使用独立严格 JSON Schema，内部统一映射到少量操作码。

| 角色 | 模型可见工具 | 边界 |
|---|---|---|
| **规划者** | 执行调度 `dispatch_executor`（`WarmMain \| ParallelReadOnly \| PureExtract`，可选 `reset_executor`，`dst`/`inputs`/`after` 句柄绑定）；草稿本 `mem`（`LOAD`/`STORE`/`INVALIDATE`，保留键 `local_plan`）；`workspace_memory_read`；协作原语 `propose_workspace`、`assign_work`、`guide_child`、`review_delivery`、`cancel_child_work`、`list_workspaces`、`read_workspace`、`allocate_workspace_sandbox`、`wait_external`、`escalate`（仅子工作区可见）；`ask_question`；`claim_completion` | 不暴露任何文件、`shell`、MCP 工具或验证控制；**不暴露 `merge_child`**（已退役） |
| **主执行者** | 全部工作区可见工具（§4.2，含已授权 MCP 工具），外加确定性数据算子 `transform` 与自检 `assert`；均支持 `$ref` / `{{ref}}` 单趟绑定 | 受轴 1 与轴 2 约束（`Plan` 剥离写与 `shell`）；会话热态与挂起审批持久化于 `cpu_warm_sessions`；全部 `shell` 串行且 `non_idempotent = 1` |
| **只读调研** | `read`、`list`、`glob`、`grep`、`load_skill`、`read_artifact`、`read_blob`、`code_intelligence`、`transform`、`workspace_memory_read`、`memory_read`，及工作区允许联网时的 `fetch`、`websearch` | 物理屏蔽写工具、`shell`、MCP、草稿本写入与组织控制 |
| **无工具提炼** | 无工具（只有解引用后的输入、提炼指令与可选结构化输出 Schema） | 无历史、无副作用；单操作数大小保护见 §10 |
| **独立验证者** | `read`、`list`、`glob`、`grep` + 临时副本内 `shell` + `record_verification_evidence` / `conclude_verification` | 无源码写工具；不继承草稿本、外置输出引用与长期记忆 |
| **轻量分流（`WorkspaceInput`）** | `read`、`list` + 组织协作原语 | 仅在无活跃主执行时运行；活跃执行经事件收件箱在步骤边界吸收事件 |

### 4.2 生产内置工具契约

工具目录**只暴露具备完整权限绑定与生产执行器的工具**。

| 工具 | `capabilityMetadata` | `sideEffectSemantics` | 行为与边界 |
|---|---|---|---|
| `read@2` / `list@2` / `glob@1` / `grep@1` | `fs:read` | `ReadOnly` | 工作区挂载内读取、列目录、glob 检索、文本/正则搜索（受深度、数量与文件大小上限） |
| `write@1` / `edit@1` / `multi_edit@1` / `patch@2` | `fs:write` | `Idempotent` | 边界内原子写入、精确替换、批量替换、unified diff 补丁（校验 realpath，拒绝符号链接逃逸，拒绝受保护路径） |
| `delete@1` / `move@1` | `fs:write` | `Idempotent` | 边界内删除/移动；严禁删除工作区根目录、`.git` 与受保护路径 |
| `shell@3` | `shell:exec` | **`NonIdempotent`** | 在 `SandboxProcessPort` 中运行 `bash -lc`；短输出内联、长输出外置；中断进入 `OutcomeUnknown`，严禁自动重放 |
| `background_process@1` | `shell:exec` | `NonIdempotent` | 启动/查看/停止受管后台进程（如开发服务器），日志流式外置；随工作区停止、撤权或退出终止 |
| `fetch@1` | `net:read` | `ReadOnly` | 守护进程侧无登录态 HTTP/HTTPS 只读抓取；逐跳重验 DNS/IP，拦截本机/私网/元数据/`file://`；**与沙箱代理共用域名名单与档位规则**；结果标记外部不可信；大小与超时上限见 §10 |
| `websearch@1` | `net:read` | `ReadOnly` | 查询用户配置的搜索服务（未配置时隐藏）；结果 URL 被抓取时仍按 `fetch` 规则校验 |
| `browser@1` | `shell:exec`, `net:read` | `NonIdempotent` | 在工作区沙箱内驱动全新配置的无头浏览器（无宿主 Cookie 与凭据）；出网经同一代理与域名名单；`Plan` 档不可用 |
| `code_intelligence@1` | `fs:read` | `ReadOnly` | 定义跳转、引用、诊断、仓库地图 |
| `load_skill@1` | `fs:read` | `ReadOnly` | 按需加载技能全文，结果为不可信软参考 |
| `memory_read@1` | `fs:read` | `ReadOnly` | 查询仓库项目指令条目（`.arbor/memory.json`）；名称为历史遗留，语义是项目指令而非 Agent 记忆 |
| `read_artifact@1` / `read_blob@1` | `fs:read` | `ReadOnly` | 读取附件与外置输出原文（可分段） |
| `inspect_peer_workspace@1` | `fs:read` | `ReadOnly` | 只读查看同项目内父、兄弟或子工作区的当前目标、改动路径与有界 Diff |
| MCP 工具（`mcp__<server>__<tool>`） | `mcp:write` | 默认 `NonIdempotent`（服务器声明幂等时为 `Idempotent`） | 见 `domains/09`；服务器自报 `readOnlyHint` 不改变审批 |

`memory_write` 保留实现代码但**永不进入发布工具目录**；v4.0 路线图中删除（§9）。

### 4.3 `Ask` 档命令分类与审批投影

1. **命令分类器（体验层）**：解析复合管道与子命令；本地只读、编译、类型检查、单测（如 `npm/pnpm/yarn test|build|lint|typecheck`、`cargo check|test`、`pytest`、`git status|diff|log`）判 `Allow`；外发写（`git push`、`* publish`、`gh pr create|merge`、`scp`/`rsync`/`ssh`、带写方法或上传参数的 `curl`/`wget`、容器或系统级修改）、多行脚本与其余无法判定的命令判 `RequireApproval`（命中本工作区记住模式除外）；`Plan` 档一律 `Deny`。分类器**不是安全边界**。
2. **代理层外发写识别**：受控 Git Smart HTTP 通道上的 `git-receive-pack`（推送）在 `Ask` 档无论分类器结论如何都生成命令审批；`Bypass` 档放行并审计。
3. **审批投影 `ApprovalInspectionDto`**：向已认证人类返回受长度保护的真实命令、`cwd`、目标路径/URL/域名、发起工具与风险标签；只精确掩码已知密钥字面量；参数不可解析时 `inspectable: false` 并禁用批准。

---

## 5. Linux 原生沙箱、受控网络与本机预览网关

### 5.1 单一运行时上下文（`RuntimeContext`）

启动器与组合根必须从同一 `${ARBOR_DATA_DIR}` 派生并一致校验：

| 路径 | 内容 |
|---|---|
| `${ARBOR_DATA_DIR}/arbor.db` | 数据库 |
| `${ARBOR_DATA_DIR}/.blobs` | 外置输出内容库 |
| `${ARBOR_DATA_DIR}/sandbox-authority` | 沙箱资格目录 |
| `${ARBOR_DATA_DIR}/trusted-workspaces.json` | 受信任项目目录与扩展指纹（`0600`） |
| `${ARBOR_DATA_DIR}/daemon.token` | 每次启动随机生成的控制面访问凭据（`0600`，干净退出时清理） |
| `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/` | 工作区长期记忆（索引 + 专题，只由离线记忆整理与人类编辑写入） |
| `${ARBOR_DATA_DIR}/workspaces/<wsId>/` | 子工作区隔离根 |
| `${ARBOR_DATA_DIR}/verification-runs/<verId>/` | 验证临时副本 |
| `${ARBOR_DATA_DIR}/backups/` | 自动与手动备份 |
| 宿主配置目录（`hostConfigDir`） | 模型与搜索凭据、MCP/钩子/插件/通知/定时任务/路由设置（均 `0600`） |

**严禁在显式上下文存在时静默回退 `~/.local/share`、`./arbor.config.json` 或 `/tmp`。** `${ARBOR_DATA_DIR}` 与宿主配置目录被列入项目目录拒绝清单，永不作为工作区根或被挂载进任何沙箱。

### 5.2 `linux-bwrap` 隔离执行

- `systemd-run --user --scope`（限制内存、禁止交换、OOM 即杀、CPU 配额、整组信号回收）包裹 `bwrap`（`--unshare-user`、`--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--disable-userns`、`--cap-drop ALL`、`--die-with-parent`、只读 `/proc`）。
- **网络**：有效模式为 `Disabled` 或 `Restricted` 时追加 `--unshare-net`；`Restricted` 下挂载到出站代理的受控 Unix socket 桥并注入代理环境变量。只有当前有效 `WorkspaceSandboxAuthorization` 授予 `networkPolicy.mode = "Enabled"` 时才不传 `--unshare-net`，只读挂载 `/etc/resolv.conf`、`/etc/nsswitch.conf` 并透传宿主代理环境变量。
- **SSH agent**：只有当前有效 `WorkspaceSandboxAuthorization` 满足 `sshAgentForwarding = true` 时，才把经校验的单一宿主 `SSH_AUTH_SOCK` 只读挂载到 `/run/arbor-ssh-agent.sock` 并注入 `SSH_AUTH_SOCK`，宿主 `~/.ssh/known_hosts` 普通文件只读挂载到沙箱 `$HOME/.ssh/known_hosts`；严禁挂载 `~/.ssh/id_*` 或整个 `~/.ssh`。未授予时即使宿主存在 `SSH_AUTH_SOCK` 也不挂载。
- **受保护路径**：在可写工作区根之上以只读绑定覆盖 `domains/01` 列出的 Git 控制文件与 `.arbor/`（路径不存在时以只读空占位防止创建）。
- **环境变量**：沙箱环境只含白名单变量（`HOME`、`LANG`、`LC_ALL`、`PATH`、`TMPDIR`、`TZ` 及上述代理/SSH 变量）；守护进程自身的 `ARBOR_*` 变量（含 `ARBOR_DAEMON_TOKEN`、数据目录与认证配置）永不进入沙箱；运行时为命令型钩子显式设置的事件变量 `ARBOR_HOOK_EVENT`、`ARBOR_WORKSPACE_ID`、`ARBOR_TOOL_NAME` 除外（只含事件信息）。
- 挂载校验拦截共享只读目录中的任何宿主 `S_IFSOCK`；`libseccomp` 禁止嵌套命名空间逃逸；在独立网络命名空间下放行沙箱私有 tmpfs 内的路径型 `AF_UNIX` 与同命名空间 loopback。共享宿主网络时，seccomp 额外禁止连接抽象命名空间 `AF_UNIX` 套接字（否则可触达宿主桌面会话等服务）。
- `StopExecution` 或 fiber 取消必须等待整个 systemd 单元进程组与关联代理句柄完全退出后再结算。

### 5.3 出站代理与本机预览网关

- **出站代理（`network-proxy-broker-v2`，`Restricted` 模式）**：每个工作区执行经受控 Unix socket 桥接宿主代理。支持：客户端端到端 TLS 下的公网 `:443` CONNECT（**拒绝明文 HTTP `:80`**，见决策附录 B R5）；宿主侧接入上游代理（凭据不进沙箱）；按项目限域的非 MITM Git Smart HTTP→HTTPS 通道（`git-proxy.sock`，沙箱内经 `127.0.0.1:3129` 与 `url.insteadOf` 透明改写，只放行标准 Git Smart HTTP 路由，凭据在宿主侧注入且永不进沙箱，区分 `upload-pack` 与 `receive-pack`）。始终阻断回环、RFC1918、链路本地、元数据地址与 DNS 重绑定。
- **域名名单**：代理对每个 CONNECT（`:443`）目标按 `domains/03` 规定的有效直通名单（`预置名单 ∪ 授权账本显式 destinations ∪ 本工作区未过期记住域名`）判定；名单外新域名在 `Plan`/`Ask` 档挂起连接并生成域名审批，`Bypass` 档放行并审计；审批超时或拒绝时向客户端返回 HTTP 403 及可读原因。同一域名的并发待决连接合并为一个审批。
- 退役旧 V0 `network-socket-broker`、V1 `pref64-discovery` / `network-tls-authority`、旧 `git-cred.sock` / `git-credential-helper.mjs`。
- **本机开发预览网关**：只转发人类显式开启的当前工作区内部端口到宿主 `127.0.0.1:<ephemeralPort>`（独立 Origin，严禁 `0.0.0.0`），支持 HTTP 与 HMR WebSocket，剥离控制面 Cookie 与 Authorization，随停止/撤权/退出关闭。

---

## 6. 上下文编译与模型适配

### 6.1 规划者上下文布局与执行者缓存（02 §4.3 的实现）

- **规划者四段前缀**：段 1（系统规则 + 控制面 Schema + 只读工作区知识视图）→ 段 2（按会话代次冻结，附 `cacheBreakpoint: true`：项目指令 + 技能摘要 + 长期记忆索引 + 草稿本基线快照）→ 段 3（只追加执行前沿：每步回执与对话）→ 段 4（按需尾部动态区：待消费事件与水位告警）。超长时调用原生语义压缩检查点（保留活跃草稿本与钉住的外置输出）。
- **主执行者**：
  - **完整小步骤**：规划者按完整小闭环下发步骤；
  - **文件版本失效**：运行时追踪已读 `(path, contentHash)`，文件改写后不改历史前缀，只在末尾追加失效标记；回滚或复位时清除旧观测；
  - **失败步骤回滚**：一步内工具调用与报错重试次数、或净增上下文超过 §10 阈值且含报错噪音、或该步失败/被拒绝时，回退到步前检查点并追加三项精简结论（生效改动、验证结果与句柄、避坑说明）；
  - **边界复位**：步中达到高水位时交接后复位续跑；步间达到常规水位、规划者 `reset_executor: true` 或会话代次推进时复位；无机械步数封顶；
  - **输出外置**：工具输出与执行者回执超过阈值即写入 `.blobs` 并生成确定性预览（`shell_output` / `json` / `diff` / `code_text` / `binary_media` 五类预览器）。
- **句柄单趟绑定**：`"$name"` 整值直替与 `"{{name}}"` 单趟非递归插值（防二次模板注入）；`mem(STORE, { val: "$reg" })` 遇外置引用零拷贝透传并同事务写 `cpu_blob_pins`。
- **事件收件箱**：`cpu_irq_queue` 按优先级（`0` 最高，同级按到达先后）在步骤边界注入，只消费当前会话代次的事件；`CpuIrqStore.markConsumed()` 保证恰好一次消费；静默等待态由事件唤醒且受唤醒守卫约束。

### 6.2 模型协议适配与角色分模

- 生产构建锚定三大原生协议族：`@arbor/provider-openai-responses`（`prompt_cache_key`，`text.format` 映射结构化输出）、`@arbor/provider-anthropic`（集中分配不超过 §10 上限个 `cache_control: { type: "ephemeral" }` 断点：`tools[last]`、`system[0]`、段 2、`messages[last]`）、`@arbor/provider-gemini`（稳定前缀缓存 + `generationConfig.responseSchema`）。另支持自动发现的本机模型服务（Ollama）与自定义兼容端点（标为 Experimental）。旧 `provider-openai` Chat Completions 不得复活。
- `PortableModelRequestV2` 增量字段：`cacheBreakpoint?: true`、`responseSchemaJson?: string`、`toolChoice?: "auto" | "none"`。
- **角色分模**：可分别为 `Planner`、`Executor`、`Dreaming`、`Compaction`、`IndependentVerifier` 指定部署；未指定时复用默认部署。
- 凭据以 `0600` 原子写入（临时文件 + `fsync` + `rename` + 目录 `fsync`，永不回显明文）；配置修改对后续新回合热生效。
- 与 `qualified-models.manifest.json` 比对：命中资格指纹为 `Verified`，其余通过连通性检查的为 `Experimental`。

---

## 7. 持久化基线、崩溃恢复与备份升级

### 7.1 Schema 61 基线

- 公开升级谱系：**Schema 59（`v1.0.0`）→ Schema 60（`v3.0.0`）→ Schema 61（`v3.1.0`）**，均登记于 `arbor_release_lineage`，迁移前自动一致性备份。
  - **Schema 60**：`workspaces.current_frontier_epoch`、`action_approvals` 审计列，及 `cpu_runs`、`cpu_packets`、`cpu_instruction_intents`、`cpu_registers`、`cpu_working_notes`、`cpu_blob_pins`、`cpu_irq_queue`、`workspace_dream_runs`；
  - **Schema 61**：`verifications` 重构（`work_id` 可空、`trigger_kind`、`verification_tier`、`source_execution_id`、`changeset_digest`，双部分唯一索引与 `(owner_workspace_id, changeset_digest)` 查重索引）；新增 `cpu_warm_sessions`（按 `(workspace_id, frontier_epoch)` 持久化主执行者前沿、文件版本表、`warm_epoch`、`estimated_tokens`、`paused_approval_json`、`next_inner_tool_seq`）；`conversation_response_jobs` 增加 `verification_id`、`verification_verdict`、`baseline_changeset_digest`、`verification_rework_count`。
- **v4.0 新增持久状态**（以下一个 Schema 版本引入，版本号由实现时确定并回填本节）：扩展既有 `workspace_sandbox_authorizations` 账本以承载 `sshAgentForwarding` 与人类收紧上限锁（不另建并行 `WorkspaceNetworkGrant` 表）；扩展 `workspace_permission_rules` 以承载 `rule_kind`（`Command | Domain | Tool`）、`match_mode`（`Exact | Prefix`）、`target_pattern` 与可选 `expires_at`（并在迁移时把当前有效、主体为 `WorkspaceAgent` 的 `PermissionGrant` 迁入该表）；`action_approvals` 增加审批种类字段并明确升级期挂起审批处置；项目扩展信任与内容指纹、定时任务运行记录与通知投递记录（目前在宿主配置 JSON 中，迁入数据库以纳入备份与审计）。

### 7.2 两阶段崩溃恢复

守护进程启动获取 `${ARBOR_DATA_DIR}` 独占单写者锁，在同一恢复事务中：
1. `AWAITING_APPROVAL` 保持挂起；`INTENT_PENDING`（未启动进程）复核权限后继续；`INTENT_DISPATCHED` 且 `non_idempotent = 1`（全部 `shell`、`background_process`、`browser` 与非幂等 MCP）一律置 `OUTCOME_UNKNOWN` → `OutcomeUnknownBlocked`（重复重启幂等、零自动重放）；
2. 人类提交 `ResolveOutcomeUnknownAction`，或发生再入场保持/停止/取消/撤权离场时，同事务写 WAL 闭合并补齐 `cpu_packets.tool_call_refs_json` 的成对工具结果，确保零孤儿调用；
3. 孤儿验证清理旧 `verification-runs/<verId>` 并在重试上限内重排；
4. 未决的域名审批在重启后作废（对应连接已断开），由命令自身的网络错误或结果未知流程处理。

### 7.3 备份与无损升级

- 检测到较低公开谱系版本或执行 `arbor upgrade` 时：迁移 SQL 前执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并完整复制 `arbor.db`、`.blobs/`、`workspace-memory/` 与项目目录登记到 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/`，写入逐文件 SHA-256 `backup.json` 并校验；迁移或完整性校验失败时立即中止、不覆盖原库，并返回结构化恢复指引。
- 周期自动备份按 §10 的周期运行（可关闭），失败按退避重试；自动备份按数量与时间上限轮换；手动备份永不自动清理。
- `adapters/blob-local` 只在 `cpu_blob_pins` 计数为 0 且无规范表引用时回收物理文件。

---

## 8. 传输边界与客户端契约

### 8.1 控制面认证与两类 HTTP 表面

- **认证**：守护进程默认每次启动生成随机凭据写入 `${ARBOR_DATA_DIR}/daemon.token`（`0600`）；CLI 以 `#token=` URL 片段引导浏览器，前端写入内存后立即 `history.replaceState` 剥离，并经 `POST /auth/exchange` 换取同源 `HttpOnly; SameSite=Strict` 会话 Cookie（`POST /auth/logout` 销毁）；TUI、无头命令行与 IDE 桥接从令牌文件读取凭据。显式配置 `ARBOR_SERVER_PASSWORD` / `ARBOR_AUTH_TOKENS` 时使用对应认证器。`ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` 只允许在测试环境使用，生产发行包启动时拒绝该变量。Host、Origin、`Sec-Fetch-Site` 校验作为附加防线。
- 客户端只渲染权威投影并提交类型化意图，严禁自行推导领域状态或权限。

| 平面 | 路由 | 职责 |
|---|---|---|
| **领域命令与投影** | `POST /commands`、`POST /views/:view`、`WS /ws`（仅推送失效帧） | 一切改变领域状态机与审计事件流的操作（§3 全部命令）与全部领域读模型 |
| **宿主配置与运维** | `/api/v1/settings/*`、`/api/v1/environment/*`、`/api/v1/preview/*`、`/api/v1/works/:id/diff`、`/api/v1/workspaces/:id/{diff,merge-to-parent,verify,terminal,checkpoints,git-pr}`、`/api/v1/global-search`、`/api/v1/maintenance/*` | 凭据与设置文件、沙箱重检、预览映射、大体积 Diff 流、人类工作区级合入与验证、Web 终端、检查点、创建 PR、全局搜索、备份恢复与手动版本检查；扩展设置路由见 `domains/09` |

> 收口约束：`/api/v1/*` 中涉及领域状态的端点必须委托 `CommandGateway`。v4.0 起移除旧 `/host-workspace/{arena,evals}` 与提示词清单查看端点。

### 8.2 Web 工作台（`apps/web`）

1. **命令幂等提交锁（`useCommandSubmission`）**：不可重试错误（400/403/409）立即释放 `commandId`；网络超时或结果未确认进入 `retry-locked`，只允许复用原 `commandId` 重试或刷新确认后显式放弃。
2. **设计系统**：浅色 / 暗色 / 跟随系统（WCAG 2.1 AA，等宽字体含 CJK 回退）；内置 `zh-CN` / `en` 类型安全字典（`Workspace` 译"工作区"，`.arbor/MEMORY.md` 编辑器标为"项目指令"，长 ID 收折，零裸枚举进入 DOM）。
3. **核心交互面**：首启模型门禁；新建项目直达主工作台；规划步骤与执行卡片折叠呈现（大输出预览 + 原文查看）；记忆面板；统一审批卡（命令/域名/工具/范围/拆分）；工作区权限面板（档位、网络模式、网络放宽与记住规则）；扩展与信任设置页；后台活动运行记录；静默等待态无红点；右侧 Diff 验收抽屉；断连指数退避重连（次数见 §10）且不清空当前只读上下文。

### 8.3 终端界面与无头命令行

`scripts/cli`（`arbor` 命令）提供守护进程管理、模型配置、沙箱重检、升级、TUI 与 `arbor run` 无头执行；后两者是控制面客户端，经 `/commands` 与 `/views` 工作，与 Web 工作台共用审批流；无头模式遇到待审批或待处理事项时以 `attention_required` 状态结束并列出待办，永不自动批准。

---

## 9. v4.0 分阶段落地路线图

v3.1 路线图（`V3.1-S1`–`S3`）已完成，见 git 历史。v4.0 按以下独立可验证阶段合入；未完成项在 `docs/CURRENT_STATE.md` 中逐项登记：

| 阶段 | 范围 | 主要位置 |
|---|---|---|
| **`V4-S1` 受控默认网络** | 默认基线改为 `Restricted`（仅放行 HTTPS `:443`，拒绝明文 HTTP `:80`）；域名名单（`预置 ∪ 账本显式 destinations ∪ 记住域名`）与按档位审批；`fetch` 共用名单；扩展既有 `WorkspaceSandboxAuthorization` 账本支持 `sshAgentForwarding` 与**人类部分收紧上限锁**（补齐代码现有缺口）；完全撤权同步清空记住域名；SSH agent 仅在授权时挂载；共享宿主网络下禁止抽象套接字；Git `receive-pack` 代理层审批；引入 `ResolveApproval`（含 `Domain` 审批）与扩展 `workspace_permission_rules`（`rule_kind` / `match_mode` / `target_pattern` / `expires_at`）及对应数据库迁移 | `packages/{domain,application,tool-runtime}`, `adapters/sandbox-native-posix`, `apps/single-workspace/src/transport/network-*` |
| **`V4-S2` 受保护路径与控制面加固** | 沙箱内 Git 控制文件（含 `core.hooksPath`）与 `.arbor/` 只读且工具返回 `workspace/protected-path`；宿主侧 Git 强制 `core.hooksPath=/dev/null`；`ARBOR_*` 环境变量与令牌永不入沙箱/验证副本/扩展进程的回归测试；生产包拒绝 `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK` 与非回环监听；补齐独立验证者运行时写工具纵深拒绝（移除 `isVerifier` 旁路） | `adapters/sandbox-native-posix`, `packages/tool-runtime`, `apps/single-workspace/src/{main,runtime}` |
| **`V4-S3` 扩展治理** | 仓库级可执行扩展的信任与内容指纹确认；全部仓库级扩展（插件、钩子、MCP、Skills）不可覆盖用户级并提示冲突；插件 `agents` 字段忽略并提示不支持；项目指令与仓库 Skills 无论信任与否均作为不可信文本加载；用户级全局指令 `16 KiB` 与迁移器不覆盖既有文件；MCP/钩子/插件/Skills 执行路径统一可追溯审计（`domains/09 §2.5`）；`browser` 重分类为 `shell:exec` / `NonIdempotent` 并在 `Plan` 禁用；定时任务档位截断为 `Ask`、时区支持、FinOps 预算约束与一键停用；Dreaming 默认开关对齐显式开启约束；外发目的地按来源校验（`DestinationOrigin = ModelControlled \| UserSetting \| RepoConfig`，统一取代各处不一致的地址校验）；信任表、定时任务与投递记录迁入数据库 | `apps/single-workspace/src/{settings,runtime,transport}`, `packages/{domain,tool-runtime}` |
| **`V4-S4` 收敛与清理** | 退役 `merge_child`、`initialPrompt`、`spawn_agent`（更新提示词、调用旧名显式报错引导至 `dispatch_executor(ParallelReadOnly)`、保留历史回放、补并行只读调研功能测试）及旧控制工具（`wait@3` / `update_plan@1` / `select_current_work@1`）；补齐 `inspect_peer_workspace` / `workspace_memory_read` / `assert` / `memory_read` 角色暴露对齐；新增 `RequestWorkRework` / `MergeWorkspaceToParent` / `AddWorkspacePermissionRule` 与 `CommandGateway` 旁路端点收口（含 Web 终端逐条命令审计、`/api/v1/workspaces/:id/ide-bridge`、雇主集成验证豁免）；退役 `ResolveExecutableApproval` / `ResolveControlApproval` / `GrantPermission` / `RevokePermission` / `DecideSandboxPolicy`（迁移有效 `WorkspaceAgent` 授权、保留限时选项、切换前端审批卡/设置页表单并移除 `DecideSandboxPolicyForm`；确认 `RecordDecision` 去留）；删除 `memory_write` 实现；移除 `/host-workspace/{arena,evals}` 与提示词清单查看器；按 `00-naming-conventions` 的对照表逐步采用平实命名（不强制重命名既有表名） | 全仓 |

---

## 10. 参数表

`00`–`02` 只描述语义；以下数值是 v4.0 的规范默认值。修改数值只需修订本表与对应领域契约，并在变更记录中说明理由。

| 参数 | 默认值 | 语义来源 |
|---|---|---|
| 工作区最大递归深度 | 4 | 02 §2.2 |
| 外置输出阈值 | 4 KiB | 02 §4.3 |
| 确定性预览长度上限 | 400 字符 | 02 §4.3 |
| 草稿本容量 | 32 条 / 16,000 字符；外置引用只计 256 字符预览 | 02 §4.2 |
| 长期记忆索引上限 | 200 行 / 25 KiB | 02 §4.2 |
| 用户级全局指令文件读取上限 | 16 KiB | 02 §4.2 |
| 仓库项目指令单文件读取上限 | 32 KiB（超限截断并提示） | 02 §4.2 |
| 技能正文上限 | 64 KiB | 02 §7.5 |
| 失败步骤回滚阈值 | 一步内工具调用 ≥ 6 且报错重试 ≥ 2；或净增上下文 ≥ 12K tokens 且含报错噪音；或该步失败/被拒绝 | 02 §4.3 |
| 主执行者复位水位 | 步间约 65%；步中 75%（先交接再复位） | 02 §4.3 |
| 单回合轮次上限（达到后检查点续跑） | 96 | 02 §4.1 |
| 无工具提炼单操作数保护 | 64 KiB（`allow_large: true` 放行至硬顶） | 02 §1.2 |
| 离线记忆整理护栏 | 连续空闲 ≥ 10 分钟；期间有新活动；每工作区每日 ≤ 2 次；未触达预算上限 | 02 §4.5 |
| 定时任务检查周期 | 30 秒；同一计划同一分钟只触发一次 | 02 §4.5 |
| 定时任务有效档位上限 | `Ask` | 02 §4.5 |
| 交付关口自动返工轮次 | 2 | 02 §5.1 |
| 孤儿验证自动重排 | 在验证重试上限内（见 `domains/02`） | 02 §5.2 |
| `fetch` 上限 | 2 MiB / 30 秒 | 02 §3.3 |
| 域名审批等待超时 | 300 秒（超时返回 HTTP 403） | 02 §3.2 |
| 通知投递重试 | 每事件 ≤ 3 次 | 02 §7.6 |
| 命令型/Webhook 钩子默认超时 | 15 秒（可按规则配置） | 02 §7.4 |
| Anthropic 缓存断点 | ≤ 4 | §6.2 |
| 升级前自动备份保留 | 最近 5 份且不超过 30 天 | 02 §6.1 |
| 周期自动备份 | 每 24 小时；失败 15 分钟后重试；与升级备份共用保留规则 | 02 §6.1 |
| 前端断连重连 | 最多 4 次指数退避 | §8.2 |
| 源码与测试单文件行数上限 | 800 行 | §1 |

---

## 11. 设计追溯矩阵（不变量与场景）

本节建立从 `02 §8` 14 条系统核心不变量与 `01-scenarios.md` 25 个场景小节到契约条款与守护测试的显式追溯骨架，由 `scripts/governance/check-design-traceability.mjs` 在 CI 中持续校验（确保每条不变量具备契约出处、每个引用的文件与测试路径真实存在、缺失守护均绑定追踪 Issue）。

### 11.1 系统核心不变量追溯表（`02 §8`，`INV-01`–`INV-14`）

| 编号 | 不变量（`02 §8`） | 契约出处（文件 + §） | 守护状态 | 守护测试路径 / 追踪 Issue |
|---|---|---|---|---|
| `INV-01` | 三合一隔离 | `03 §2.2`、`03 §3`、`03 §5.2`；`domains/01-workspace-and-isolation.md §1`–`§3`；`domains/03-permissions-sandbox-network.md §1`、`§4` | 有守护 | `tests/unit/application/create-project-resource-admission.test.ts`、`packages/application/test/create-child-workspace-isolation.test.ts`、`apps/single-workspace/test/workspace-isolation-materializer.test.ts`、`adapters/persistence-sqlite/test/ownership/isolated-child-delegation.test.ts`、`adapters/sandbox-native-posix/test/native-posix-policy/bwrap-plan.test.ts`、`tests/architecture/sandbox-process-boundary.test.ts`、`tests/functional/process/workspace-sandbox-lifecycle.functional.test.ts` |
| `INV-02` | 只读执行形态与 `Plan` 模式 | `03 §2.4`、`03 §4.1`–`§4.2`；`domains/03-permissions-sandbox-network.md §1`；`domains/04-conversation-context-runtime.md §1`、`§3`；`domains/05-tools-and-providers.md §1` | 部分守护 | `packages/tool-runtime/test/runtime-permission-modes.test.ts`、`packages/application/test/workspace-permission-commands.test.ts`、`apps/single-workspace/test/wave2b-subagent-and-plan-mode.test.ts`、`packages/agent-runtime/test/semantic-cpu-warm-executor-v3-d11.test.ts`、`apps/single-workspace/test/wave3a-mcp-and-hooks-runtime.test.ts`；缺 `ParallelReadOnly` 剥离与硬拒守护见 `#419`（`browser` `Plan` 禁用属 `#414` `V4-S3`） |
| `INV-03` | 权限单调继承与用户撤权 | `03 §2.2`、`03 §3`；`domains/03-permissions-sandbox-network.md §1`、`§3`；`domains/08-inter-workspace-protocol.md §1` | 部分守护 | `packages/domain/test/workspace-sandbox-authorization.test.ts`、`packages/domain/test/workspace-permission-mode.test.ts`、`tests/sandbox-authorization/workspace-sandbox-authorization.test.ts`、`packages/application/test/workspace-permission-commands.test.ts`、`tests/functional/process/workspace-sandbox-lifecycle.functional.test.ts`；v4.0 人类部分收紧锁与 `sshAgentForwarding` 单调继承属 `#414` `V4-S1` |
| `INV-04` | 外发读写解耦与统一域名名单 | `03 §3`、`03 §4.2`–`§4.3`、`03 §5.3`；`domains/03-permissions-sandbox-network.md §1`–`§3`；`domains/05-tools-and-providers.md §1`–`§2` | 部分守护 | `packages/tool-runtime/test/shell-risk-classifier.test.ts`、`packages/application/test/network-read-authorization.test.ts`、`packages/tool-runtime/test/network-and-validation-hardening.test.ts`、`apps/single-workspace/test/network-egress.test.ts`、`tests/functional/process/pillar2-sandbox-ssrf.functional.test.ts`；`fetch` 共用域名名单与 Git `receive-pack` 审批属 `#414` `V4-S1` |
| `INV-05` | 防篡改零共享验证 | `03 §2.4`、`03 §3`、`03 §4.1`、`03 §5.1`；`domains/02-work-verification-acceptance.md §4`；`domains/05-tools-and-providers.md §1` | 部分守护 | `adapters/sandbox-local/test/verification-input-copy.test.ts`、`apps/single-workspace/test/verification-command-environment.test.ts`、`apps/single-workspace/test/executable-tool-handler-verification.test.ts`、`packages/model-context/test/turn-profile.test.ts`、`packages/agent-runtime/test/verifier-inbox-isolation.test.ts`、`apps/single-workspace/test/delivery-gate-and-preflight.test.ts`；运行时 `isVerifier` 写守卫旁路与认知零共享守护见 `#416` |
| `INV-06` | 验收原子完成 | `03 §2.3`、`03 §3`；`domains/01-workspace-and-isolation.md §3`；`domains/02-work-verification-acceptance.md §1`、`§5`；`domains/08-inter-workspace-protocol.md §3` | 部分守护 | `tests/unit/application/acceptance-commands.test.ts`、`tests/scenarios/scenario-8/story-a.test.ts`、`packages/application/test/accept-work-outcome-order.test.ts`、`apps/single-workspace/test/parent-accept-result.test.ts`、`apps/single-workspace/test/v31-stage3-autonomy-merge-and-inbox.test.ts`；根 `Work` 仅人类鉴权守护见 `#419`（雇主集成验证豁免属 `#414` `V4-S4`） |
| `INV-07` | 原位恢复保真 | `03 §2.3`、`03 §3`；`domains/02-work-verification-acceptance.md §2`–`§3` | 部分守护 | `packages/domain/test/work.test.ts`、`packages/application/test/retry-work-execution-and-steer.test.ts`、`apps/single-workspace/test/attention-closure-routes.test.ts`；保留既有同版本 `Deliverable` 与 `Pass Verification` 端到端保真守护见 `#419` |
| `INV-08` | 未知副作用零自动重放与 `shell` 串行 | `03 §3`、`03 §4.1`–`§4.2`、`03 §7.2`；`domains/02-work-verification-acceptance.md §3`；`domains/03-permissions-sandbox-network.md §1`；`domains/05-tools-and-providers.md §1`；`domains/06-persistence-recovery-ops.md §2` | 有守护 | `packages/agent-runtime/test/semantic-cpu-kernel-and-warm-executor.test.ts`、`packages/agent-runtime/test/wave5b-parallel-actions.test.ts`、`packages/agent-runtime/test/outcome-unknown-non-replay.test.ts`、`packages/execution-runtime/test/outcome-unknown-non-replay.test.ts`、`adapters/persistence-sqlite/test/work-readmission-gate/outcome-unknown-action-granularity.test.ts`、`tests/unit/tools/tool-outcome-unknown.test.ts`、`tests/functional/process/acceptance-7/non-idempotent-boundary.functional.test.ts` |
| `INV-09` | 单一运行时上下文 | `03 §5.1`；`domains/01-workspace-and-isolation.md §2`；`domains/02-work-verification-acceptance.md §4`；`domains/04-conversation-context-runtime.md §3`；`domains/06-persistence-recovery-ops.md §1` | 有守护 | `apps/single-workspace/test/runtime-context.test.ts`、`scripts/cli/user-runtime.test.mjs`、`apps/single-workspace/test/executable-tool-handler-verification.test.ts`、`apps/single-workspace/test/network-proxy-broker-v2.test.ts`、`tests/unit/runtime/production-composition.test.ts`、`apps/single-workspace/test/v3-stage2-memory-and-dreaming.test.ts` |
| `INV-10` | 后台活动白名单 | `03 §3`、`03 §7.3`、`03 §10`；`domains/03-permissions-sandbox-network.md §1`；`domains/04-conversation-context-runtime.md §4`；`domains/06-persistence-recovery-ops.md §3`；`domains/08-inter-workspace-protocol.md §5`；`domains/09-extensions.md §6`–`§7` | 部分守护 | `apps/single-workspace/test/delivery-gate-and-preflight.test.ts`、`apps/single-workspace/test/v3-stage2-memory-and-dreaming.test.ts`、`packages/agent-runtime/test/semantic-cpu-kernel-and-warm-executor.test.ts`、`apps/single-workspace/test/dreaming-recovery-and-concurrency.test.ts`、`apps/single-workspace/test/cron-schedule-daemon-runner.test.ts`、`apps/single-workspace/test/upgrade-backup-maintenance.test.ts`、`tests/architecture/observability-boundaries.test.ts`；Dreaming 默认开启偏差见 `#418`，Cron 档位封顶 `Ask` 与全局开关属 `#414` `V4-S3` |
| `INV-11` | 控制面隔离 | `03 §5.2`、`03 §8.1`；`domains/03-permissions-sandbox-network.md §4`–`§5`；`domains/07-transport-and-web-surface.md §1`–`§2` | 部分守护 | `apps/single-workspace/test/drp2-daemon-token.test.ts`、`apps/single-workspace/test/session-cookie-auth.test.ts`、`apps/single-workspace/test/local-browser-boundary.test.ts`、`apps/single-workspace/test/v1-routes.test.ts`、`apps/single-workspace/test/workspace-preview-gateway.test.ts`、`tests/functional/process/pillar2-sandbox-ssrf.functional.test.ts`；凭据不入子进程回归、生产拒绝无认证旁路与禁非回环绑定属 `#414` `V4-S2` |
| `INV-12` | 网络放宽人授 | `03 §2.2`、`03 §3`、`03 §5.2`–`§5.3`；`domains/03-permissions-sandbox-network.md §1`、`§3`–`§4`；`domains/08-inter-workspace-protocol.md §1` | 部分守护 | `apps/single-workspace/test/network-egress.test.ts`、`apps/single-workspace/test/network-proxy-broker-v2.test.ts`、`apps/single-workspace/test/public-fetch-dns-client.test.ts`、`adapters/sandbox-native-posix/test/native-posix-policy/bwrap-plan.test.ts`、`tests/sandbox-authorization/workspace-sandbox-authorization.test.ts`；默认基线改 `Restricted`、人授 `sshAgentForwarding` 与抽象 `AF_UNIX` 阻断属 `#414` `V4-S1` |
| `INV-13` | 受保护路径只读 | `03 §4.2`、`03 §5.2`；`domains/01-workspace-and-isolation.md §5`；`domains/03-permissions-sandbox-network.md §1`、`§4`；`domains/04-conversation-context-runtime.md §2`–`§3`；`domains/05-tools-and-providers.md §1`；`domains/09-extensions.md §3` | 部分守护 | `packages/tool-runtime/test/m1b-hardening-shell-and-fs.test.ts`、`apps/single-workspace/test/v3-stage2-memory-and-dreaming.test.ts`、`packages/tool-runtime/test/catalog.test.ts`；`bwrap` 只读覆盖、`.arbor/` 与 `core.hooksPath` 拒绝及 `workspace/protected-path` 错误码属 `#414` `V4-S2` |
| `INV-14` | 扩展同边界 | `03 §3`、`03 §4.2`、`03 §5.2`；`domains/03-permissions-sandbox-network.md §1`–`§2`；`domains/05-tools-and-providers.md §1`；`domains/09-extensions.md §1`–`§9` | 部分守护 | `apps/single-workspace/test/mcp-stdio-sandbox-and-scope.test.ts`、`apps/single-workspace/test/wave3a-mcp-and-hooks-runtime.test.ts`、`packages/tool-runtime/test/m1b-hardening-mcp-and-network.test.ts`、`apps/single-workspace/test/settings-extensions-overhaul.test.ts`、`apps/single-workspace/test/pillar2-sandbox-and-ssrf.test.ts`、`packages/model-context/test/project-instructions.test.ts`；命令钩子生产沙箱接线与 MCP 不可信标记守护见 `#419`，内容指纹/用户优先/统一 `DestinationOrigin`/外发审计属 `#414` `V4-S3` |

### 11.2 用户场景追溯表（`01-scenarios.md`，`S0.1`–`S5.7`）

| 场景 | 标题（`01-scenarios.md`） | 覆盖状态 | 验收 / 功能 / 集成测试套件 | 缺失与追踪 Issue |
|---|---|---|---|---|
| `S0.1` | 安装与环境初始化 | 部分覆盖 | `tests/functional/package/clean-checkout.functional.test.ts`、`tests/functional/process/workspace-sandbox-lifecycle.functional.test.ts`、`tests/functional/process/native-sandbox-first-release-disabled.functional.test.ts`、`scripts/release/build-linux-release.test.mjs`、`scripts/cli/cli-spec.test.mjs` | 干净宿主发行包端到端安装→自检→启动见 `#79` |
| `S0.2` | 启动入口与本机控制面访问 | 部分覆盖 | `apps/single-workspace/test/drp2-daemon-token.test.ts`、`apps/single-workspace/test/session-cookie-auth.test.ts`、`apps/single-workspace/test/local-browser-boundary.test.ts`、`scripts/cli/run-tui.test.mjs` | 真守护进程 CLI/TUI 验收见 `#420`；控制面防泄漏回归属 `#414` `V4-S2` |
| `S0.3` | 真实模型配置与常态化热切换 | 部分覆盖 | `apps/single-workspace/test/model-setup.test.ts`、`apps/single-workspace/test/external-service-settings.test.ts`、`apps/single-workspace/test/multi-deployment-hot-reload.test.ts`、`apps/single-workspace/test/multi-deployment-role-routing.test.ts`、`apps/web/test/model-setup.test.tsx` | 缺守护进程/Playwright E2E 见 `#420`；三协议族 L3 矩阵见 `#85` |
| `S0.4` | 选择本机真实项目目录并建立默认工作区基线 | 部分覆盖 | `tests/functional/ui/f21-project-resource.spec.ts`、`tests/functional/process/resource-admission.functional.test.ts`、`tests/functional/process/f21/exclusive-profile-ownership.functional.test.ts`、`adapters/persistence-sqlite/test/workspace-sandbox-authorization-initialization.test.ts` | 默认基线改 `Restricted` 属 `#414` `V4-S1`；扩展指纹信任提示属 `#414` `V4-S3` |
| `S1.1` | 主流程概览 | 部分覆盖 | `tests/capability/black-box/s1-s4-public-api.test.ts`、`tests/functional/ui/f21-project-resource.spec.ts`、`tests/functional/ui/approval-completion.spec.ts`、`tests/functional/ui/completed-work-visibility.spec.ts`、`tests/functional/process/w2w-v1-tree-protocol.functional.test.ts` | 同发行包真实验收见 `#76`、`#89` |
| `S1.2` | 关键可观察行为 | 部分覆盖 | `tests/functional/ui/studio-wave7-integration.spec.ts`、`tests/functional/process/conclusion-criteria-snapshot.functional.test.ts`、`tests/functional/process/pillar2-sandbox-ssrf.functional.test.ts`、`apps/single-workspace/test/v3-stage2-executor-bridge-e2e.test.ts`、`apps/single-workspace/test/delivery-gate-and-preflight.test.ts`、`apps/single-workspace/test/workspace-preview-gateway.test.ts` | 终端/撤销/预览/自动返工守护进程 E2E 见 `#421`；并行只读调研与旧工具退役属 `#414` `V4-S4` |
| `S2.1` | 全局态势观察与逐层下钻 | 部分覆盖 | `tests/functional/ui/studio-wave7-integration.spec.ts`、`tests/functional/ui/project-route-session.spec.ts`、`tests/functional/process/attention-materialization.functional.test.ts`、`apps/web/test/tree-readonly.test.ts`、`apps/web/test/v3-stage3-workbench.test.tsx` | 只读下钻不中断子工作区 + 记忆面板 + 后台活动 Playwright E2E 见 `#421` |
| `S2.2` | 双轴权限：工作区三档模式切换与流内透明审批 | 部分覆盖 | `tests/functional/ui/executable-approval-browser.spec.ts`、`tests/functional/process/scenario-38/approve-resume.functional.test.ts`、`packages/application/test/workspace-permission-commands.test.ts`、`apps/web/test/permission-mode-and-inline-approval.test.tsx` | 模式切换与流内三按钮审批 Playwright E2E 见 `#421`；统一 `ResolveApproval` 属 `#414` `V4-S1`/`V4-S4` |
| `S2.3` | 按档位处理的网络访问 | 缺失 | `tests/functional/process/network-proxy-streaming.functional.test.ts`、`apps/single-workspace/test/network-proxy-broker-v2.test.ts`（仅底层传输机制） | 核心 v4.0 域名名单、交互式 `Domain` 审批卡与 `Bypass` 放行尚未实现，属 `#414` `V4-S1` |
| `S2.4` | 网络放宽的授予与下放 | 部分覆盖 | `tests/functional/process/workspace-sandbox-lifecycle.functional.test.ts`、`tests/sandbox-authorization/workspace-sandbox-authorization.test.ts`、`apps/single-workspace/test/allocate-workspace-sandbox.test.ts`、`apps/web/test/workspace-sandbox-authorization.test.tsx` | `Restricted` 默认基线、独立 `sshAgentForwarding` 与人类部分收紧锁属 `#414` `V4-S1` |
| `S2.5` | 自然语言增量纠偏与紧急停止 | 已覆盖 | `tests/functional/process/s2-steer-work-revision.functional.test.ts`、`tests/functional/process/human-steer.functional.test.ts`、`tests/functional/process/stop-held-provider.functional.test.ts`、`tests/functional/process/scenario-38/stop-interrupt.functional.test.ts`、`adapters/sandbox-native-posix/test/native-posix-policy/stop-unit.test.ts` | 双并行工作区停止隔离扩展见 `#89` |
| `S3.1` | 物理环境隔离杜绝跨工作区串扰与越权借道 | 部分覆盖 | `tests/functional/process/workspace-sandbox-lifecycle.functional.test.ts`、`apps/single-workspace/test/workspace-isolation-materializer.test.ts`、`adapters/persistence-sqlite/test/ownership/isolated-child-delegation.test.ts`、`adapters/sandbox-native-posix/test/native-posix-policy/bwrap-plan.test.ts` | 并发双兄弟 `bwrap` 隔离功能测试见 `#421`；受保护路径只读属 `#414` `V4-S2` |
| `S3.2` | 权限上限继承与用户撤权铁律 | 部分覆盖 | `tests/functional/process/workspace-sandbox-lifecycle.functional.test.ts`、`tests/sandbox-authorization/workspace-sandbox-authorization.test.ts`、`packages/application/test/workspace-permission-commands.test.ts`、`apps/single-workspace/test/v3-1-stage1-runtime-endurance.test.ts` | 人类部分收紧锁、`sshAgentForwarding` 上限与撤权清记住域名属 `#414` `V4-S1` |
| `S3.3` | 依赖等待、逐级求助与零污染废弃回收 | 部分覆盖 | `tests/functional/process/w2w-v1-tree-protocol.functional.test.ts`、`tests/functional/process/organization.functional.test.ts`、`apps/single-workspace/test/v3-stage2-memory-and-dreaming.test.ts`、`packages/application/test/m2a-audit-transaction-order.test.ts` | 静默等待防跨代次复活、二级升级与零污染回收守护进程 E2E 见 `#421` |
| `S4.1` | 长期连续性、两层记忆与受控的离线记忆整理 | 部分覆盖 | `tests/capability/black-box/s1-s4-public-api.test.ts`、`tests/functional/process/acceptance-19/ordinary-work-compaction.functional.test.ts`、`apps/single-workspace/test/v3-stage2-memory-and-dreaming.test.ts`、`apps/single-workspace/test/dreaming-recovery-and-concurrency.test.ts` | Dreaming 零污染 `git status` 与外部 IDE 边界指纹检测守护进程验收见 `#421`；默认开启偏差见 `#418` |
| `S4.2` | 环境与模型故障后的“原位恢复”（不毁既有成果） | 部分覆盖 | `tests/functional/process/rai-terminal-provider-crash-matrix.functional.test.ts`、`tests/functional/process/provider-failure-recovery.functional.test.ts`、`packages/application/test/retry-work-execution-and-steer.test.ts`、`apps/single-workspace/test/attention-closure-routes.test.ts` | 故障→修复→`RetryWorkExecution` 保留既有交付与验证闭环见 `#92`、`#421` |
| `S4.3` | 外部副作用结果未知（`OutcomeUnknown`）的人工裁决底线 | 部分覆盖 | `tests/functional/process/acceptance-7/non-idempotent-boundary.functional.test.ts`、`tests/functional/process/acceptance-7/sigkill-recovery.functional.test.ts`、`packages/execution-runtime/test/outcome-unknown-non-replay.test.ts`、`packages/application/test/resolve-outcome-unknown.test.ts` | `Bypass` 档 `OutcomeUnknown` 零重放与三裁决端到端验收见 `#421` |
| `S4.4` | 损坏历史封存、旧项目重绑、周期备份与跨版本升级 | 部分覆盖 | `tests/functional/process/acceptance-18/fail-closed-corruption.functional.test.ts`、`packages/application/test/sealing-and-rebind.test.ts`、`apps/single-workspace/test/scheduled-auto-backup.test.ts`、`apps/single-workspace/test/upgrade-backup-maintenance.test.ts`、`adapters/persistence-sqlite/test/cumulative-history-upgrade.test.ts` | 发行包 `v1.0.0` 留存库升级演练见 `#78` |
| `S5.1` | 扩展来源与信任 | 缺失 | `apps/single-workspace/test/drp1-trusted-directories.test.ts`、`apps/single-workspace/test/m3a-settings-and-trust.test.ts`（仅旧 v3.2 信任语义） | v4.0 内容指纹重确认、用户级优先、指令始终加载与迁入 DB 尚未实现，属 `#414` `V4-S3` |
| `S5.2` | Skills 与项目指令 | 部分覆盖 | `tests/functional/ui/studio-wave7-integration.spec.ts`、`packages/model-context/test/skills.test.ts`、`packages/tool-runtime/test/load-skill.test.ts`、`apps/single-workspace/test/batch4-platform-ops.test.ts` | `.arbor/` 沙箱只读属 `#414` `V4-S2`；仓库 Skills 免信任加载属 `#414` `V4-S3` |
| `S5.3` | MCP 服务器与插件 | 部分覆盖 | `apps/single-workspace/test/mcp-stdio-sandbox-and-scope.test.ts`、`apps/single-workspace/test/wave3a-mcp-and-hooks-runtime.test.ts`、`packages/tool-runtime/test/m1b-hardening-mcp-and-network.test.ts`、`apps/web/test/wave6b-verification-and-mcp-approval.test.tsx` | 缺真守护进程级验收见 `#420`；插件 `agents` 提示与统一地址规则属 `#414` `V4-S3` |
| `S5.4` | 生命周期钩子（Hooks） | 部分覆盖 | `apps/single-workspace/test/wave3a-mcp-and-hooks-runtime.test.ts`、`apps/single-workspace/test/settings-extensions-overhaul.test.ts`、`packages/tool-runtime/test/batch3-mcp-hooks-codeintel-multiedit.test.ts` | 缺真守护进程级验收见 `#420`；命令钩子生产沙箱接线见 `#419` |
| `S5.5` | 定时任务与通知 | 部分覆盖 | `apps/single-workspace/test/cron-schedule-daemon-runner.test.ts`、`apps/single-workspace/test/pillar1-webhook-rewind-git-pr.test.ts` | 缺真守护进程级验收见 `#420`；`Ask` 档位封顶、时区、全局停用与入库属 `#414` `V4-S3` |
| `S5.6` | 外部集成（PR / 浏览器自动化 / IDE 桥接） | 部分覆盖 | `tests/functional/process/pillar2-sandbox-ssrf.functional.test.ts`、`apps/single-workspace/test/pillar1-webhook-rewind-git-pr.test.ts`、`apps/single-workspace/test/batch4-platform-ops.test.ts` | IDE 桥接 0 HTTP/认证测试及创建 PR 守护进程验收见 `#420`；`browser` 重分类属 `#414` `V4-S3` |
| `S5.7` | 外发目的地的地址规则 | 缺失 | `tests/functional/process/pillar2-sandbox-ssrf.functional.test.ts`、`apps/single-workspace/test/m3b-transport-hardening.test.ts`、`apps/single-workspace/test/rest-api-standards.test.ts`（仅分散的旧 SSRF 校验） | v4.0 统一三来源矩阵（`ModelControlled` / `UserSetting` / `RepoConfig`）尚未实现，属 `#414` `V4-S3` |
