# Arbor Detailed Implementation Design

**Version:** 2.0
**Status:** FROZEN — Unified v2.0 Executable Contracts, Package DAG, Persistence & Transport Specification
**Date:** 2026-12-01
**Depends on:** `Arbor System Design Specification v2.0`
**Owns:** 包拓扑与依赖矩阵、领域类型与状态机契约、应用命令与纯权限解析器签名、工具运行态与 5 类 TurnProfile、Linux 原生沙箱与网络 V2 协议、上下文编译与四大原生 Provider 接口、单机 SQLite 基线与备份恢复矩阵、双面 HTTP/WS 传输与 Web 工作台契约、代码收敛路线图
**Does not own:** 顶层产品使命（`00`）、用户可感知端到端场景（`01`）、高层领域哲学（`02`）

---

## 0. 文档定位与子契约索引

本文是 Arbor 的可执行实现总纲，消除了旧版（v1.4–v1.69）因四十余次首尾补丁堆叠造成的内部冲突与废弃模型残留。各子模块的细化实现规范按**领域职责**（而非历史开发阶段）组织于 `docs/design/implementation/domains/`：

| 领域子契约文档 | 归属范围 |
|---|---|
| [01-workspace-and-isolation.md](implementation/domains/01-workspace-and-isolation.md) | 项目真实目录绑定、子工作区 `git worktree`/快照副本隔离环境、变更集交付与范围校验合并 |
| [02-work-verification-acceptance.md](implementation/domains/02-work-verification-acceptance.md) | `Work` 生命周期、自然语言增量纠偏、原位故障恢复、分级防篡改验证与原子 `AcceptWorkOutcome` |
| [03-permissions-sandbox-network.md](implementation/domains/03-permissions-sandbox-network.md) | 双轴两层权限引擎、`Plan/Ask/Bypass` + 记住规则、`linux-bwrap`、Network V2 与本机预览网关 |
| [04-conversation-context-runtime.md](implementation/domains/04-conversation-context-runtime.md) | 全工作区（Root + Child）统一对话执行、5 类 `TurnProfile`、按 Token 预算保真压缩与确定性 `WorkspaceKnowledgeView` |
| [05-tools-and-providers.md](implementation/domains/05-tools-and-providers.md) | 12 内置工具精确 Schema 与副作用分类、`net:read` 绑定、四大原生 Provider 与热管理 |
| [06-persistence-recovery-ops.md](implementation/domains/06-persistence-recovery-ops.md) | 单写者 SQLite 基线（Schema 59+）、`OutcomeUnknown` 人工裁决、只读封存、自动备份升级与 CLI |
| [07-transport-and-web-surface.md](implementation/domains/07-transport-and-web-surface.md) | `/commands` + `/views/:view` + `/api/v1/*` 双面传输分工、幂等提交锁、双主题与中英双语工作台 |
| [08-inter-workspace-protocol.md](implementation/domains/08-inter-workspace-protocol.md) | 工作区严格树形 W2W v1 通信协议（4 下行 + 3 上行）、单一顺序化入箱唤醒管线与 2B 控制工具面 |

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
| `packages/agent-runtime` | `domain`, `ports`, `application`, `model-context` | 统一 Agent Loop 驱动、决策阶段编排、控制动作解码与分派 |
| `packages/execution-runtime` | `domain`, `ports`, `application`, `agent-runtime` | 工作区单活跃主 `Execution` 调度器、确定性等待唤醒与恢复编排 |
| `packages/provider-runtime` | `ports` | 模型流式调用、无副作用瞬断重试、结构化输出解码与错误归一 |
| `packages/tool-runtime` | `domain`, `ports` | 12 内置工具目录、双轴权限复核、风险分类、审批消费、沙箱调用与结算 |
| `packages/projection-runtime` | `domain`, `ports` | 只读视图投影、`Attention` 聚合、`WorkspaceKnowledgeView`（**严禁决定权限**） |
| `packages/api-contracts` | `domain` | 基于 `effect/Schema` 的前后端共享 DTO、命令载荷与双语结构化错误码目录 |
| `adapters/persistence-sqlite` | `domain`, `ports` | 单机 SQLite 仓储、事务、迁移与事件日志实现 |
| `adapters/blob-local` | `domain`, `ports` | `${ARBOR_DATA_DIR}/.blobs` 原子文件存储与 SHA-256 完整性校验 |
| `adapters/environment-resolver-local` | `domain`, `ports` | 本地项目目录、Git worktree 与快照指纹解析 |
| `adapters/sandbox-native-posix` | `domain`, `ports` | Linux `bubblewrap` + `systemd` 用户单元 + `libseccomp` 进程隔离执行器 |
| `adapters/sandbox-local` | `domain`, `ports` | 受控文件系统挂载边界校验、子工作区副本与独立验证临时副本拷贝/清理 |
| `adapters/provider-{openai,openai-responses,anthropic,gemini}` | `domain`, `ports` | 四大生产原生模型协议适配器 |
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

### 2.4 `Execution` 绑定模型（`ExecutionEpisodeBinding`）

```ts
export type ExecutionEpisodeBinding =
  | { readonly _tag: "ConversationResponseEpisode"; readonly workspaceId: WorkspaceId; readonly messageId: string }
  | { readonly _tag: "WorkEpisode"; readonly workspaceId: WorkspaceId; readonly workId: WorkId; readonly workRevision: WorkRevision }
  | { readonly _tag: "InboxEpisode"; readonly workspaceId: WorkspaceId; readonly upToInboxSeq: number }
  | {
      readonly _tag: "ExecutionBoundAgentBinding";
      readonly hostWorkspaceId: WorkspaceId;
      readonly role:
        | { readonly _tag: "ReadOnlySubagent"; readonly parentExecutionId: ExecutionId }
        | {
            readonly _tag: "IndependentVerifier";
            readonly verificationId: VerificationId;
            readonly workId: WorkId;
            readonly targetWorkRevision: WorkRevision;
            readonly profile: "Standard" | "FastCheck";
          };
    };
```

- **单活跃主执行约束**：同一 `Workspace` 任一时刻至多存在一个活跃的 `ConversationResponseEpisode | WorkEpisode | InboxEpisode`。`ReadOnlySubagent` 与 `IndependentVerifier` 运行于只读视图或独立验证副本上，不竞争主工作区写锁。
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
| `CompactSessionContext` / `ClearRootConversation` | 人类 | 人工触发上下文压缩（`reason: "UserRequested"` + 可选 `focusHint` 推进 `ContextEpochNumber + 1`）或在不删除历史审计记录的前提下开启全新根对话上下文纪元 |
| `AnswerClarificationQuestion` | 人类 | 回复由 `ask_question` 控制工具挂起的结构化单选/多选/自由补充澄清问答，原位恢复对应 `Execution` |
| `AssignWork` | 人类 / Agent | 在目标工作区创建 `Open Work`（常规内部调用免人类弹窗审批） |
| `CreateChildWorkspace` | 人类 / Parent | 建立子工作区记录、`ResponsibilityScope`、不超父级上限的初始权限，并在受控目录初始化 `IsolatedGitWorktree` 或 `IsolatedSnapshotCopy`；`FormationProposal` 优先通过 `initialPrompt` 直接投递子工作区统一对话流（同时保留 `initialWork` → `AssignWork` 向后兼容） |
| `SteerWork` | 人类 / Parent | 支持自然语言输入：`intent = "DirectionGuidance"` 追加引导记录且**不递增 `WorkRevision`、不作废已有验证**；`intent = "ContractAmendment"` 更新结构化要求并推进 `WorkRevision + 1`（`urgency = "Critical"` 同步触发当前执行安全停止） |
| `StopExecution` | 人类 / Parent | 标记 `stop_requested_at`，中断模型流、终止对应 systemd 沙箱进程组及预览映射 |
| `RetryWorkExecution` | 人类 / Parent | 在网络、Provider 凭据或沙箱环境修复后，清除当前 `(WorkId, WorkRevision)` 上的 `ReadmissionHold` 并准入新 `WorkEpisode`，**保持 `WorkRevision` 及既有交付物/验证不变** |
| `StartVerification` / `ConcludeVerification` | 系统 / Verifier | 捕获排除无关目录后的精确快照至 `${ARBOR_DATA_DIR}/verification-runs/<verId>/`，运行 `Standard` 或 `FastCheck` 验证并记录 `Pass \| Fail \| Unknown`（孤儿验证启动恢复时自动重跑，超阈值才转人工） |
| `ProduceChangesetDeliverable` | Child Agent | 在验证 `Pass` 后固化隔离环境的 `baseSnapshot → headSnapshot`、`changedPaths[]` 与 Unified Diff Blob 引用，校验是否越出 `ResponsibilityScope` |
| `AcceptWorkOutcome` | 人类（Root）/ Parent（Child） | 校验 `(workId, currentRevision, passVerificationId)` 三重精确匹配：对 **Root Work** 仅接受认证人类，写入 `Acceptance` 并**同事务原子将 `Work` 置为 `Completed`**；对 **Child Work**（若含 `OutOfScopeChanges` 须带治理批准）将变更集原子合入父工作区环境并同事务将子 `Work` 置为 `Completed`（冲突则返回类型化 `ChangesetMergeConflict`） |
| `RetireChildWorkspace` | 人类 / Parent | 在子工作区无活跃进程后将其置为 `Retired` 并安全删除 `${ARBOR_DATA_DIR}/workspaces/<wsId>/`，零污染父目录 |
| `SetWorkspacePermissionMode` / `RevokeWorkspacePermissionRule` | 人类 / Parent | 切换 `Plan \| Ask \| Bypass`（校验 `<= parentEffectiveCeiling` 且无 `HumanRevoked` 锁）或撤销已记住的命令规则 |
| `ResolveExecutableApproval` | 人类 | 对 `Ask` 审批单执行 `ApproveOnce \| ApproveAndRememberWorkspaceRule \| RejectWithFeedback` |
| `ResolveOutcomeUnknownAction` | 人类 | 对中断进入 `OutcomeUnknown` 的 `shell@3` 调用执行 `MarkCompleted \| Abandon \| ReExecute` |
| `CreateReplacementWork` | 人类 | 基于处于 `SealedReadOnly` 的损坏历史 `Work` 目标新建干净替代 `Work`（记录 `replacedSealedWorkId`，绝不继承未决副作用） |

---

## 4. 工具运行态、TurnProfile 与 12 内置工具契约（`packages/tool-runtime` & `model-context`）

### 4.1 五类执行画像（`TurnProfile`）精确工具暴露矩阵

| `TurnProfile` 用途 | 允许的可执行工具（`executableTools`） | 允许的控制工具（`controlTools`） |
|---|---|---|
| **`RootConversation`** | 全部当前工作区可见的内置工具（与 `WorkspaceWork` 同源；联网工具按 `networkEnabled` 过滤，并受 `Plan/Ask/Bypass` 与沙箱上限约束：`Plan` 严格只读，`Ask` 支持流内 `ExecutableApproval`，`Bypass` 沙箱内直通） | `assign_work`（兼容显式 `Work` 委派）, `guide_child`（无 `Open Work` 时直投子对话流）, `review_delivery`, `cancel_child_work`, `propose_workspace`（优先 `initialPrompt`）, `list_workspaces`, `read_workspace`, `allocate_workspace_sandbox`, `spawn_agent`, `ask_question`, `escalate`（仅子工作区可见，Root 过滤） |
| **`WorkspaceWork`** | 全部当前工作区可见的 **13 内置工具**（受 `Plan/Ask/Bypass` 与沙箱上限约束） | `claim_completion`, `update_plan`, `spawn_agent`, `assign_work`, `guide_child`, `review_delivery`, `cancel_child_work`, `escalate`, `propose_workspace`, `allocate_workspace_sandbox`, `list_workspaces`, `read_workspace`, `wait`, `ask_question` |
| **`ReadOnlySubagent`** | **严格只读子集**：`read@2`, `list@2`, `glob@1`, `grep@1`, `load_skill@1`, `fetch@1`, `websearch@1`（**物理屏蔽一切写工具与 `shell`**；支持 `.arbor/agents/*.md` 角色画像） | 仅返回调查结果控制出口 |
| **`Verifier`** | **防篡改验证子集**：`read@2`, `list@2`, `glob@1`, `grep@1` + 临时副本内的 `shell@3`（**严禁暴露 `write`/`edit`/`patch`/`delete`/`move`**） | `record_verification_evidence`, `conclude_verification` |
| **`WorkspaceInput`** | 只读文件查看：`read@2`, `list@2` | `assign_work`, `guide_child`, `review_delivery`, `cancel_child_work`, `escalate`, `list_workspaces`, `read_workspace`, `allocate_workspace_sandbox` |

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

## 6. 按预算保真上下文编译与四大原生 Provider

### 6.1 Token 预算窗口与摘要检查点（取代 64 行机械截断）
- 上下文编译器按当前绑定模型的有效输入窗口（预留安全输出余量）计算可用历史预算 `B_history`：
  - 当自上次有效 Checkpoint 以来的交互条目累计 Token `<= B_history` 时，**按序全量纳入全部有效回合与有界工具观察**（不再执行“首检前最多 64 行且过滤不回填”的截断）；
  - 当超出 `B_history` 时，触发摘要压缩生成新 Checkpoint（固化已完成步骤、关键文件与约束，保留尾部活跃工作前沿）。
- 跨任务进入工作区时，注入确定性组装的 `WorkspaceKnowledgeView`（职责边界、生效决策、近期已完成 `Work` 与变更集摘要）。

### 6.2 四大原生模型适配器与热切换
- 生产构建仅包含：`@arbor/provider-openai`（Chat Completions SSE 兼容族）、`@arbor/provider-openai-responses`、`@arbor/provider-anthropic`、`@arbor/provider-gemini`。
- 凭据以 `0600` 原子写入私有文件（先写临时文件 + `fsync` + `rename` + 目录 `fsync`，响应永不回显明文 Key）；配置修改经进程内配置快照刷新对后续新发起回合直接热生效。
- 模型部署与 `qualified-models.manifest.json` 比对：精确命中候选发布资格指纹返回 `qualificationStatus: "Verified"`，其余连通性通过模型返回 `"Experimental"`。

---

## 7. 单机 SQLite 持久化基线、对账与备份升级矩阵

### 7.1 Schema 基线与单写者事务
- 当前运行时基线为 **Schema 59**（并在 `arbor_release_lineage` 表记录 `v1.0.0` 公开版本谱系作为首个公开用户库升级起点；此前未公开的开发期 Schema 1–58 仅保留历史参考，不作普通用户自动迁移承诺）。
- 守护进程启动获取 `${ARBOR_DATA_DIR}` 独占单写者锁（校验 PID 与 Linux `/proc` 启动时钟防复用），在同一启动恢复事务中：
  1. 清扫上次异常退出的孤儿 `Execution`：对尚未产生外部副作用的模型请求与只读工具安全恢复，对已启动但未结算的 `shell@3` 标记 `OutcomeUnknown` 并生成人工待决 `Attention`；
  2. 对孤儿 `IndependentVerifier` 清理旧 `verification-runs/<verId>` 目录并在重试上限内重新排入验证队列。

### 7.2 自动一致性备份与无损升级恢复
- 当启动检测到较低公开谱系版本（`v1.0.0+`）或执行 `arbor upgrade` 时：
  1. 在执行任何迁移 SQL 前，执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并完整复制 `arbor.db`、`.blobs/` 与项目目录登记至 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/`，写入逐文件 SHA-256 `backup.json` 并校验；
  2. 自动备份按 FIFO 保留**最近 5 份且不超过 30 天**（用户手动创建的备份永久保留不自动清理）；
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
3. **核心交互面**：首启四协议模型门禁；新建项目直达主工作台；对话（GFM Markdown + 代码高亮）与运行记录（增量分页结构化动作轨迹）职责分离；流内未脱敏透明审批卡；右侧抽屉承载纠偏/多文件语法高亮 Diff 验收面板；断连最多 4 次指数退避重连且不清空当前页面只读上下文。

---

## 9. 当前 `v1.0.0` 源码向 `v2.0` 设计收敛的工程待办（Implementation Convergence Backlog）

根据 `GOVERNANCE.md`“严禁将已接受设计等同于已落地代码”的原则，以下列出当前 `origin/master@3fb3213f` 源码相对本 `v2.0` 契约尚需跟进对齐的精确工程切片：

| 切片编号 | 待对齐的源码与设计差异 | 目标源码位置 |
|---|---|---|
| **`CONV-01`** | 在 `RootConversation` 启用统一工作区执行工具面（按 `networkEnabled` 与 `Plan/Ask/Bypass` 过滤），并从 `Verifier` 的 `executableTools` 中剥离 `write`/`edit`/`patch`/`delete`/`move` 写工具 | `packages/model-context/src/turn-profile.ts` |
| **`CONV-02`** | 为 `fetch@1`、`websearch@1` 补齐 `capabilityMetadata: ["net:read"]` 并在 `Plan` 模式与工作区沙箱网络检查中放行/联动阻断；在 `ToolCatalogPortLive` 中移除未接通授权的 `...registered` 动态工具暴露（彻底闭环 `GAP-TOOL-01`）；对齐 `SHELL_RESULT_SCHEMA` 与 `shell.ts` 输出结构；彻底移除 `CreateProject` 残留的 `ConversationOnly` 分支 | `packages/tool-runtime/src/catalog.ts`, `packages/tool-runtime/src/tools/shell.ts`, `packages/application/src/authority-resolver-workspace-modes.ts`, `packages/application/src/commands/create-project.ts` |
| **`CONV-03`** | 将子工作区（`Child Workspace`）执行根切换为独立 `IsolatedGitWorktree` / `IsolatedSnapshotCopy` + 变更集 `ResponsibilityScope` 校验合并，退役共享目录 `ownership.ts` 反链挖空写锁；固定 `spawn_agent` 为 `ReadOnlySubagent` | `adapters/environment-resolver-local`, `adapters/sandbox-local`, `packages/application/src/commands/{create-child-workspace,accept-complete}.ts` |
| **`CONV-04`** | 新增不递增 `WorkRevision` 的 `RetryWorkExecution` 原位恢复命令；升级 `SteerWork` 支持自然语言输入并使 `DirectionGuidance` 不递增 `WorkRevision` / 不作废验证；将 `AcceptWorkOutcome` 与 `CompleteWork` 合并为单事务原子完成；增加孤儿 Verifier 启动自动重跑 | `packages/application/src/commands/{steer-work,accept-complete,retry-verification}.ts`, `packages/execution-runtime` |
| **`CONV-05`** | 移除首次压缩前“64 行硬截断且过滤不回填”逻辑，改为按实际模型 Token 预算窗口保留近期历史；将同工作区待办 `Pending Work` 改为确定性优先级/FIFO 调度（移除挑任务专用的 LLM `DecisionEpisode`） | `packages/agent-runtime/src/decision/context/session.ts`, `packages/execution-runtime` |
| **`CONV-06`** | 清理历史死代码与跨平台残留：归档/剥离 `adapters/sandbox-windows`（8,333 行）、V0/V1 旧网络代理（`network-socket-broker.ts` / `pref64-discovery.ts` / `network-tls-authority.ts`）、未接线的 `remote-worker-mediation.ts` / `storage-assessment.ts` / 旧 `worktree-lifecycle.ts`，并收口 `/api/v1/*` 写操作统一委托 `CommandGateway` | `adapters/sandbox-windows`, `apps/single-workspace/src/transport/*`, `packages/application/src/*` |
