# Arbor System Design Specification

**Version:** 3.1
**Status:** FROZEN — Unified v3.1 Long-Horizon Autonomous Delivery, Single Verification Engine, Dual-LLM Semantic-CPU, Two-Tier Dreaming Memory, Isolation, Permission & Recovery Architecture
**Date:** 2026-12-17
**Depends on:** `Arbor Problem Definition & Goals v3.1`, `Arbor Scenarios S1–S4 v3.1`
**Owns:** 核心领域概念与生命周期、双大模型 Semantic-CPU 执行分层（Planner × 常驻热缓存 Executor × 确定性 OS 底座）、工作区三合一模型、两层记忆与受控 Dreaming 边界、双轴权限与轻量审计溯源平面、分级验证与原子验收、单机持久化与原位恢复语义、系统级不变量
**Does not own:** 具体 TypeScript/Effect 接口签名、物理 SQLite DDL 表名与列定义、HTTP/WebSocket 传输报文格式（均由 `03-detailed-implementation-design.md` 拥有）

---

## 0. 文档定位与演进准则

本文定义支撑 `00-problem-goals.md`（v3.0）与 `01-scenarios.md`（v3.0）的权威领域语义与系统不变量：

1. **单一当前真相与 v3.1 演进边界**：本文已在 `v3.0` 基础上收敛为面向**长时自动工作与统一自动交付闭环**的 `v3.1` 单引擎权威正文（详见决策记录 `docs/decisions/2026-12-16-arbor-v3-dual-llm-semantic-cpu-and-memory.md` 与 `docs/decisions/2026-12-17-arbor-v3-1-long-horizon-autonomy-and-unified-verification.md`）。以下旧概念保持正式退役，严禁在新增设计或新写路径中重新引入：
   - 领域聚合级 `MemoryId` 及干活途中实时直写项目仓库的自由 `memory_write`（`v3.x` 演进为严格分层的「只读权威 `WorkspaceKnowledgeView` + 会话内 `WorkingNotes` 草稿本 + 独立数据目录长期记忆 `workspace-memory/` + 四道护栏离线 Dreaming 整理」）；
   - 双引擎并存模式（`classic_react | semantic_cpu`）、独立 `Specialist` 实体与 `spawn_specialist`、以及与主 Executor 割裂的旁路 `spawn_agent` / `compute` 重复子系统（统一收口为 Semantic Executor 的并行只读与 0 工具纯提炼受控模式）；
   - 扁平 JSON 手动验证侧信道（`workspace-verify-agent` / `workspace-verify-reports.json`）以及绕过独立验证的子工作区纯对话派工（统一收口为单一领域 `Verification` 引擎与结构化子 `Work` 交付闭环）；
   - 机械 0-LLM 单行折叠（`D19`）、`ExecutionFocus = Work | Coordination` 二分法、`CoordinationCompleted` 与 `QueryCompleted`；
   - 独立的 `VerificationRuntime` 组件（验证作为受控隔离 `IndependentVerifier` 运行）；
   - `ConversationOnly` 空资源边界项目模式、共享宿主目录 `allow minus exclusions` 反链挖空、`Accepted-but-Open` 悬空工作状态、逐次人工 `DecideSandboxPolicy` 候选流、Windows AppContainer 首发候选与 V0/V1 旧网络代理。
2. **领域与物理实现分层**：本文不硬编码物理数据库迁移序号或列名；任何语义矛盾按 `GOVERNANCE.md` 走显式设计决策，严禁静默绕过系统不变量。

---

## 1. 核心设计原则与最小权威词表

### 1.1 核心词表（Minimal Canonical Vocabulary）

| 领域概念 | 权威定义 | 不是什么 |
|---|---|---|
| **`Project`** | 绑定本机唯一真实宿主目录的顶层工程容器，拥有一棵以 `Root Workspace` 为根的工作区树及项目级共享元数据 | 不是无目录聊天室（严禁 `ConversationOnly` 空边界新项目） |
| **`Workspace`** | **长期责任单元 × 双轴权限边界 × 独立物理隔离环境**三合一的核心组织身份；拥有 `Primary Session`、待办/当前 `Work`、`Inbox` 与授权配置 | 不是文件夹别名、不是单次聊天线程、也不是常驻后台进程 |
| **`Work`** | 分配给单个 `Workspace` 的阶段性可验证成果契约，生命周期封闭为 `Open \| Completed \| Cancelled`（异常损坏只读封存标记为 `SealedReadOnly`） | 不是看板子卡片，也不是只读对话问答本身 |
| **`Execution`** | 推进某项认知或行动目标的一次可恢复运行片段（Episode）；同一 `Workspace` 任一时刻至多存在 **1 个活跃主 `Execution`** | 不是长期身份；`Execution` 结束不代表 `Workspace` 或 `Work` 结束 |
| **`Agent`** | `Execution` 期间由模型结合特定工具面与上下文扮演的认知执行角色 | 不是持久化的“Agent 人格实体”，不存在独立的 `AgentId` 生命周期 |
| **`Deliverable`** | 工作区为某项 `Work` 正式声明的阶段交付物；在编码任务中精确绑定该工作区隔离环境的**不可变文件变更集（`Changeset`: `baseSnapshot → headSnapshot + changedPaths[]`）**与说明 | 不是口头宣布“改完了”，也不是脱离实际代码快照的空标签 |
| **`Verification`** | 在隔离临时副本中对特定 `(WorkId, WorkRevision)` 及产出快照执行的客观质量调查，输出三值结论 `Pass \| Fail \| Unknown` | 不允许修改待检源码，且 **`Verification Pass != Acceptance`** |
| **`Acceptance`** | 人类（针对 `Root Workspace` 的 `Work`）或直接 `Parent Workspace`（针对 `Child Workspace` 的 `Work`）确认已通过验证的成果满足目标的正式裁决 | 根工作区验收通过即同事务将 `Work` 置为 `Completed`；子工作区验收通过触发变更集合入与完成 |

### 1.2 双大模型 Semantic-CPU 三层分离与执行角色绑定（Agent Role Bindings）

`v3.0` 将每个工作区的主执行架构直接升级为**单引擎三层物理分离**（无双模并存，无“纯聊天”旁路）：

1. **工作区主角色（`Workspace-bound Role` — 双大模型 Semantic-CPU）**：绑定至具体 `Workspace`，在 `ConversationResponseEpisode`（Root + Child 统一对话流）与 `WorkEpisode`（存量及显式 `Open Work`）内部严格分离为三层：
   - **层 1 — `Planner`（规划大脑 · 大模型 · 常驻热缓存）**：**纯大脑、绝不直接调用底层文件/`shell`/MCP 工具**。持有全局目标、只读 `WorkspaceKnowledgeView`、冻结在前缀中的草稿本（`WorkingNotes`）与工作区长期记忆精简索引（`MEMORY.md`）以及每步精简回执；滚动下发 1～几小步语义微指令交给 `Semantic Executor` 执行；直接掌控草稿本（`mem`，吸收 `update_plan` 为 `local_plan`）、向人类答复/提问（`ask_question`）、强类型原生工作区协作控制（`propose_workspace`/`guide_child`/`assign_work`/`review_delivery`/`cancel_child_work`/`allocate_workspace_sandbox`/`escalate`/`wait_external`）以及正式交付（`claim_completion`）。
   - **层 2 — `Semantic Executor`（语义执行器 · 大模型 · 干活手脚）**：承接 `Planner` 下发的语义微指令，在统一权限与沙箱边界内真正调用原生强类型工具（`read`/`edit`/`write`/`shell`/`transform`/`assert`/MCP 等）并消化局部报错重试，仅将精简结构化回执、变更摘要与 `.blobs` 句柄交回 `Planner`（脏中间过程仅落审计日志，绝不污染 `Planner`）。包含三种受控模式：
     - **常驻热缓存主 Executor（`WarmMainExecutor`）**：阶段内 Append-Only 连续追加执行以最大化 KV Prefix Cache 命中率（不短命、不采用机械 D19 折叠），仅在三条件自然复位：① 自身上下文达 ~65% 水位；② `Planner` 切换全新大主题显式指定 `reset_executor: true`；③ `ClearRootConversation` / `AcceptWorkOutcome` / `CancelWork` 推进 `frontier_epoch`。遇 `Ask` 审批原地挂起并在放行后原位续跑（热缓存零损失）；不设人为单步轮次硬封顶（仅由重复动作死循环检测、用户 FinOps 预算上限与手动停止兜底）。
     - **并行只读 Executor 模式（`ParallelReadOnlyExecutor`，统一取代原 `spawn_agent` 旁路）**：当 `Planner` 下发多条无依赖只读调研微指令时并行拉起，共享稳定公共前缀，强制只读（0 写工具、0 `shell`、不碰草稿本、仅可只读查工作区长期记忆），结果经 4 KiB `.blobs` 截流写回寄存器。
     - **纯净提炼 Executor 模式（`PureExtractExecutor`，统一取代原 `compute` 旁路）**：0 工具、无历史单次纯净推理，专门对已有大 `.blobs`/寄存器原文执行语义提炼或结构化 JSON 抽取。
   - **层 3 — 确定性 OS 内核底座（100% 纯代码 · 0 AI）**：强制执行双轴权限、`bwrap` 沙箱、全部 `shell@3` 串行 Full Fence `BARRIER` 与崩溃 `OutcomeUnknownBlocked` 零重放、4 KiB `.blobs` 截流 + 纯函数 `Previewer` + SSA 寄存器句柄（`$ref`/`{{ref}}` 单趟绑定）+ `cpu_blob_pins`、6 个 0-AI 流式安全 `transform` 算子、两层记忆与四道护栏后台 Dreaming。
   - **`InboxEpisode`**：在无活跃主执行时保持轻量入箱分流，负责消费来自父/子工作区的结构化信封并唤醒目标工作区。
2. **外部隔离验证角色（`Execution-bound IndependentVerifier`）**：
   - **独立验证器（`IndependentVerifier`）**：仅由 `claim_completion` / 按需验证经 `StartVerification` 拉起，运行于 `${ARBOR_DATA_DIR}/verification-runs/<verId>/` 独立临时项目副本的轻量隔离会话中，**仅暴露只读文件检索工具与受控测试 `shell`**（物理剥离一切源码写工具），**与主工作区彻底零共享**（不继承 `WorkingNotes`、`cpu_registers`、长期记忆 `workspace-memory/`，不触发 Dreaming），输出权威 `Pass | Fail | Unknown`。`Fail` 转为 P1 `IRQ` 唤醒原工作区返工，`Pass` 进入上级/人类验收。

> **架构简化原则**：同工作区存在多项就绪 `Pending Work` 时，调度器直接按**确定性优先级与先进先出（Priority + FIFO）**选取下一项 `Current Work`，**不再为队列挑任务专门启动额外的 LLM `DecisionEpisode`**。

---

## 2. “责任 × 权限 × 隔离环境”三合一工作区模型

### 2.1 为什么责任单元必须绑定独立隔离环境？

若父工作区与子工作区（或兄弟子工作区）直接共享同一个可写宿主项目目录：
1. **权限边界失效**：子工作区虽受较低权限约束，但只要通过 `shell` 修改共享脚本、测试配置或锁文件，高权限父工作区在运行构建测试时就会被动执行子工作区注入的逻辑，形成跨工作区越权借道；
2. **责任与验证混同**：文件被改坏时无法判定归属；子工作区启动独立验证时会混入父工作区或兄弟工作区未完成的半成品代码；撤权或打回子工作区时更无法从主目录中干净剥离其副作用。

因此，Arbor 将 **`Workspace` 的责任边界、双轴权限上限与 OS 文件/进程/网络隔离环境严格合一**。

### 2.2 根工作区与子工作区的物理环境模型

1. **项目与 `Root Workspace`**：
   - 创建 `Project` 必须绑定经宿主机路径校验的真实本地目录（canonical realpath）；再次选择已绑定目录幂等进入既有 `Project`。
   - 对历史遗留且无法证明初始目录来源（`LegacyUnknown`）的旧项目，系统默认置为**只读态**，仅当本地授权用户显式执行 `RebindProjectDirectory` 绑定真实目录并生成新边界修订后，新任务方可写入或运行命令。
   - `Root Workspace` 的沙箱环境直接挂载该绑定项目目录作为其 `/workspace` 根。
2. **`Child Workspace` 的独立隔离文件系统根**：
   - 每个创建的 `Child Workspace` 均分配位于 `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/` 下的**独立受控工作目录**，绝不在运行期直接挂载并改写父工作区的实时工作树：
     - **Git 仓库项目（标准路径）**：基于父工作区派发时刻的基准提交/快照创建受管 **`git worktree`**（独立分支 `arbor/<workspaceId>`）；
     - **非 Git 普通目录项目**：基于父工作区基准状态创建**受控快照副本**（排除其他工作区运行时目录与敏感宿主套接字）。
   - 子工作区的 Linux `bwrap` 沙箱仅挂载其自身隔离根目录作为 `/workspace`，拥有独立的私有 tmpfs（`/tmp`、`/run`）及完整的 user/PID/IPC/UTS/能力集隔离；网络隔离按工作区三档策略生效（`Disabled` 启用 `--unshare-net` 完全断网，`Restricted` 启用 `--unshare-net` 并经 V2 白名单代理出站，`Enabled` 直接共享宿主机网络命名空间以支持原生 TCP/UDP/DNS、Git SSH 与宿主机代理/VPN），文件系统与进程树与父工作区及兄弟工作区 100% 物理隔离。
3. **多层递归拆分与权限上限继承**：
   - 允许在值得独立承担模块责任时按需进行多层递归拆分（`Root → Child → Grandchild`，受运行时最大递归深度安全上限保护）。
   - 每级子工作区的有效沙箱能力与有效审批档位严格满足单调递减不变量：
     `effectiveCapability(Child) ⊆ effectiveCapability(Parent)` 且 `effectivePermissionMode(Child) <= effectivePermissionMode(Parent)`。
   - 创立子工作区时同时声明其**责任路径范围（`ResponsibilityScope`，如 `packages/auth/**`）**。在运行期内，子工作区可在自身隔离 worktree/副本中正常读写编译缓存或临时运行构建，但最终交付时必须通过严格的变更范围校验（见 §2.3）。

### 2.3 基于不可变变更集（`Changeset`）的工作区级 Diff、验证、范围校验与合并

1. **工作区级直接 Diff、按需验证与合并（不依赖 `Open Work`）**：在单一统一工作区对话执行模型下，任意活跃子工作区可直接基于自身隔离根（含 `IsolatedGitWorktree.baseCommitSha` 相对父基线的已提交与未提交改动）提供工作区级 Diff、在 `${ARBOR_DATA_DIR}/verification-runs` 临时副本上执行按需只读+测试命令验证（绝不新建 `Open Work` 或篡改活工作区），以及经范围守卫（`ResponsibilityScope`）校验后执行合入父工作区（Merge-to-Parent）；历史或显式 `Work` 交付仍可按原有 `Deliverable` 路径绑定变更集。
2. **变更集与责任范围守卫（Scope Guard）**：
   - 若 `changedPaths[]` 完全落在子工作区获授的 `ResponsibilityScope` 之内，可由父工作区直接合并（或在传统 `Work` 路径下进入父工作区 `Inbox` 等待 `accept_result`）；
   - 若 `changedPaths[]` 包含超出 `ResponsibilityScope` 的改动（例如修改了根级 `package.json`、共享构建配置或其他模块文件），系统明确标记 **`OutOfScopeChanges`**（API 返回 `OutOfScope`），必须经父工作区或人类显式确认（如 `allowOutOfScope: true` 或治理决策）后方可合入，严禁静默覆盖范围外文件。
3. **显式合并与零污染回收**：
   - 经工作区级 Merge-to-Parent 或 `accept_result` 验收合入时，系统在父工作区隔离边界内执行原子合并/补丁应用（若父工作区在此期间已推进产生冲突，则明确报告合并冲突或暂存冲突文件交由父工作区/人类处理）；
   - 若子工作区被撤权、拒绝或退役（`Retire`），直接清理销毁 `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/` 隔离环境（历史事件与审计记录保留只读可查），父工作区目录零残留。

---

## 3. 双轴权限体系、网络边界与信息信任平面

### 3.1 双轴两层权限架构（淘汰五套重叠旧模型）

所有工具调用与进程执行统一由纯函数权限决策器（`AuthorityResolver`，`R = never`）与工具运行态按**双轴两层模型**协同裁决：

#### 轴 1：不可绕过的物理沙箱与能力硬上限（Axis 1 — Sandbox & Capability Ceiling）
- **宿主启动基线**：合格 Linux 环境默认启用 `NativeOsSupportedOnly`；`Project` / `Workspace` 初始化时以 `SystemInitialization` 持久建立有界默认基线 **`linux-bwrap × WorkspaceWrite × Enabled`**（`Enabled` 共享宿主机网络命名空间，同时保持完整文件系统/PID/IPC/UTS/userns/能力集隔离；子工作区受父级当前有效上限截断）。若宿主缺少合格隔离材料，系统保持不可执行阻断态并展示诊断修复指引（支持运行期 `/api/v1/environment/recheck` 动态恢复），**严禁回退 `TrustedLocal`、`FullAccess` 或假执行**。
- **能力元数据全覆盖（含只读联网绑定）**：
  - 本地文件读工具（`read`/`list`/`glob`/`grep`）绑定 `fs:read`；
  - 本地文件写工具（`write`/`edit`/`patch`/`delete`/`move`）绑定 `fs:write`；
  - 沙箱命令工具（`shell`）绑定 `shell:exec`；
  - 宿主机受信层执行的只读联网工具（`fetch`/`websearch`）**显式绑定 `net:read`**（严禁使用空能力数组绕过检查）——当工作区网络能力为 `Disabled` 或工作区授权处于 `Revoked` 时，`fetch` 与 `websearch` 同步被确定性拒绝。
- **用户撤权铁律**：人类用户对任意工作区执行的撤权或收紧操作生成持久撤权锁（`HumanRevoked`），跨任务与重启持续生效；父工作区不得自行恢复或重授，唯有人类用户显式恢复方可解除。
- **模型可见即完整可执行（消除 `GAP-TOOL-01`）**：工具目录仅向模型暴露已接通完整权限校验与生产执行器的内置工具集（未配置搜索 API Key 时自动隐藏 `websearch`；未接通持久化执行授权的动态自定义项目工具严禁向模型暴露）。

#### 轴 2：工作区持久三档审批模式（Axis 2 — `WorkspacePermissionMode`）
每个工作区持久维护 `Plan | Ask | Bypass`（默认 `Ask`），并满足 `effectiveMode(Child) <= effectiveMode(Parent)`：

| 模式档位 | 允许直通的操作 | 需审批（`Ask`）或拒绝的操作 | 硬性不变量 |
|---|---|---|---|
| **`Plan`（只读规划）** | `fs:read` 文件检索工具 + 工作区允许联网时的 `net:read`（`fetch`/`websearch`） | **拒绝**一切 `fs:write` 文件增删改与 `shell:exec` 命令执行 | 独立 `Verifier` 在自身隔离副本内不受待检工作区 `Plan` 档位阻断测试命令 |
| **`Ask`（默认推荐）** | 工作区隔离边界内的 `fs:write` 文件工具、`fs:read`、`net:read`、常规内部控制动作（如 `assign_work`），以及经 `shell-risk-classifier` 判定为常规本地读取/构建/测试的 `shell` 命令 | 凡识别为**向外写副作用**（`git push`、包发布、PR 创建/合并、`scp/rsync`、带写方法或上传参数的 `curl/wget` 等）或高危边界命令，挂起进入**流内透明人工审批**（支持“仅批准本次”或“本工作区记住同类规则”） | **`net:read` 读取权与 `shell` 外发写权限严格解耦**：允许 `fetch` 某域名绝不隐式豁免向该域名 `shell` 上传或推送的审批 |
| **`Bypass`（单工作区沙箱内自治）** | 仅在**当前工作区内部**的 Linux `bwrap` 隔离边界内跳过常规工具与 `shell` 审批弹窗 | 越出工作区边界的操作依然由轴 1 物理拦截；**L0→L1 顶层子工作区拆分在所有模式（含 `Bypass`）下始终保留人类审批** | **绝不**放开 L0→L1 自主建区、**绝不**关闭 OS 沙箱、**绝不**跳过独立验证、**绝不**跳过人类/父级最终验收、**绝不**豁免 `OutcomeUnknown` 禁止自动重放底线 |

### 3.2 Linux 工作区三档网络策略与受控开发预览网关

1. **三档网络策略语义（文件系统、PID、IPC、UTS、userns 与能力集隔离始终全量保持）**：
   - **`Disabled`（完全断网）**：启用 `--unshare-net` 独立网络命名空间，阻断一切外部与宿主机回环访问；同命名空间内保留 loopback TCP 与私有 `/tmp`、`/run` 路径型 `AF_UNIX` 套接字以保障本地构建与测试运行器 IPC；
   - **`Restricted`（白名单代理出站）**：启用 `--unshare-net` 并挂载宿主受信 V2 出站代理（`network-proxy-broker-v2`），采用客户端端到端 TLS 校验（不安装 MITM CA），逐跳校验 IPv4/IPv6 公网 HTTPS（`:443`）与公开软件源 HTTP（`:80`），严格拦截宿主机回环、RFC1918/私网/特殊地址与 DNS 重绑定，仅放行显式白名单目标，并支持按项目限域的 Git Smart HTTP→HTTPS 凭据代理；
   - **`Enabled`（默认，直接共享宿主机网络）**：不启用 `--unshare-net`，直接共享宿主机网络命名空间以原生支持完整 TCP/UDP/DNS、包管理器、`git` SSH、宿主机代理（透传 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及小写环境变量）与 VPN 连通；若宿主机存在有效 `SSH_AUTH_SOCK` Unix 套接字，仅显式只读挂载该单一套接字至 `/run/arbor-ssh-agent.sock` 并注入 `SSH_AUTH_SOCK`，若存在宿主机 `~/.ssh/known_hosts` 普通文件则仅只读挂载至沙箱 `$HOME/.ssh/known_hosts`（**严禁挂载宿主机私钥 `~/.ssh/id_*` 或整个 `~/.ssh` 目录**）。
2. **宿主套接字守卫**：
   - 共享只读挂载中严禁暴露任意未授权宿主机 `S_IFSOCK` 套接字；`Disabled` 与 `Restricted` 严禁触达宿主机 localhost、内网或其他工作区端口；`Enabled` 仅对经校验的单一 `SSH_AUTH_SOCK` 放行显式挂载，不削弱其余宿主套接字拦截不变量。
3. **受控本机开发预览映射网关**：
   - 仅当本地已认证用户显式开启指定工作区的内部服务端口时，单向映射至宿主机 `127.0.0.1` 上与 Arbor 控制面隔离的独立 Origin（严禁绑定 `0.0.0.0`，支持 HTTP 与 HMR WebSocket，剥离 Arbor 控制面凭据）；在任务停止、工作区撤权或守护进程退出时立即同步销毁。

### 3.3 信息信任平面与轻量审计溯源（Lightweight Audit Provenance）

系统全链路分离**控制语义（`CONTROL`）**与**不可信数据（`UNTRUSTED_DATA`）**，并在寄存器、草稿本、Blob Pin 与中断队列中持久化完整溯源元数据（`trustLevel`、`sourceKind` 与单调 OR 传播的 `externalTainted`）：
- 只有通过已认证本地人类命令、有效上级工作区治理原语及系统自身权威状态写入的内容具备 `CONTROL` 语义；
- 来自 `fetch`/`websearch` 的外部网页正文、MCP 工具输出、仓库文件内容、工具输出、模型派生文本（含 `WorkingNotes` 与 `workspace-memory/` 长期记忆）及下级自由文本摘要一律标记为 `UNTRUSTED_DATA`，**物理严禁修改权限模式、解除 `HumanRevoked`、伪造审批单或篡改验证/验收结论**；
- **`Ask` 审批采用轻量审计策略**：外部来源标记完整落盘用于审计与溯源展示，而 `Ask` 模式下的命令审批弹窗沿用现网 `shell-risk-classifier` 与 `workspace_permission_rules` 规则，不因来源带外源标记而额外增加审批弹窗打扰。
- **全部 `shell@3`（含命令型 `assert`）锁定 Full Fence 串行 `BARRIER` + `non_idempotent = 1`**：绝不并发执行，`Plan` 档绝对禁止，任何执行后断电或进程崩溃一律转入 `OutcomeUnknownBlocked` 交人工裁决。

---

## 4. 任务生命周期、上下文连续性与自然语言纠偏

### 4.1 根对话探索与 `Work` 推进衔接

1. **统一长时自治交付执行模型（对外单一对话流 × 对内目标驱动闭环）**：面向用户始终保持单一工作区对话体验，不再割裂为“对话 vs 当前 Work”；在运行时层面彻底消除 Track A 单轮聊天天花板：
   - **Root 工作区**：纯只读/问答回合 1 轮直接答复结算（零验证开销）；一旦进入工程工具推进或产生文件改动，自动具备长时目标驱动续航能力（超 `MAX_TURNS = 96` 优雅检查点续跑、同回合历史 `dispatch_executor` 可压缩、`wait_external` 真正释放租约静默挂起并由 IRQ 唤醒），并在向人类交卷时由 **OS 交付关口自动触发外部独立验收 Agent**（按 `changesetDigest` 去重、`Fail` 自动打回工作区返工修复最多 2 轮、交付卡片携带不可伪造验证状态徽章，见 §5.1）。
   - **子工作区委派统一走结构化 `Work` 契约**：L0→L1 拆分经人类 `RecordDecision(Approve)` 批准后（L1+→L2+ 在父范围上限内自主拆分），子工作区任务统一封装为结构化 `Work`（`WorkEpisode`，向后兼容 `initialPrompt` 自动封装），天然享受工作区内写文件免弹窗、防中途停摆、超轮次自动续跑与结构化 `readyResults` Diff 交付；父工作区作为雇主通过 `requireVerification` 决定该子任务是在子层独立验收（`true`，失败留在子层返工）还是默认合入父工作区后统一集成验收（`false`），避免多层重复验证。
   - **工作区级直接 Diff、统一独立验收与合入**：工作区 Diff、受控 Merge-to-Parent 与外部独立验收 Agent 均可直接面向活跃 `Workspace` 运作，不伪造多余的 `Open Work` 行。
2. **存量 `Work` 契约与自然语言增量纠偏（`SteerWork`，向后兼容）**：
   - 当某工作区因历史数据或显式委派存在活跃 `Open Work` 时，保留既有 `Work` 生命周期与自然语言 `SteerWork` 兼容路径；
   - 系统明确区分两类纠偏语义：
     - **非规范性方向提示（`DirectionGuidance`）**：补充调试线索、实现偏好或步骤建议，**不改变 `Work` 的验收标准，不递增规范契约版本（或保持当前验证绑定有效），绝不作废正在运行或已通过的独立验证**；
     - **规范性需求变更（`ContractAmendment`）**：由用户自然语言提出或确认的产出目标、硬性约束或验收标准变更，由系统生成结构化修订并推进 `WorkRevision`（`r -> r+1`），旧版本的验证结果不再用于新版本的验收。

### 4.2 双热缓存四段上下文、两层记忆与四道护栏后台 Dreaming

1. **双热缓存上下文治理（无机械 64 行截断、无机械 D19 折叠）**：
   - **Planner 四段前缀缓存布局**：Seg 1（系统规范 + 控制面 Schema + 只读 `WorkspaceKnowledgeView`）→ Seg 2（Epoch 冻结前缀：受信任仓库规则 `AGENTS.md`/`.arbor/rules/` + 技能摘要 + **长期记忆精简索引 `MEMORY.md`** + **当前会话草稿本 `WorkingNotes` Base Snapshot**）→ Seg 3（只追加执行前沿：每步精简回执与近期对话）→ Seg 4（按需尾部动态区：待消费 P0/P1/P2 中断 IRQ 与水位告警）。由于 Planner 不接触原始大输出与脏试错过程，自然保持高前缀缓存命中率；仅在超长会话触达预算时调用原生语义压缩 Checkpoint。
   - **常驻主 Executor 阶段热缓存、脏步冲刷与五道 CPU 工程护栏**：
     - **完整小闭环派活（Semantic Chunk）**：Planner 下发的每条微指令必须是一个完整小目标（如“定位、修复并跑通单测”），严禁拆成单次 `read`/`edit` 往返制造双层延迟；
     - **Append-Only 文件版本失效（保热缓存不击穿）**：底层追踪已读文件的 `(path, contentHash)`；热缓存期内文件被改写后**严禁就地删改历史前缀消息**，仅在最新一轮尾部追加极短失效标记提示旧快照已过期，直至触发冲刷或复位时才物理清掉旧读记录；
     - **Clean Commit vs 脏步局部冲刷（Pipeline Flush）**：顺利推进的步骤保持只追加热缓存（Clean Commit）；仅当单步真正陷入脏试错（单步工具调用 `≥ 6` 次且含 `≥ 2` 次报错重试，或单步净增上下文 `≥ 12K tokens` 且含大量失败/报错噪音，或该步失败/被人类拒绝）时，回退至步前干净检查点 `K`（前序热缓存 100% 命中），并在 `K` 后只追加固定三要素精简提交（① 生效改动与新哈希、② 验证结论与 `.blobs` 句柄、③ 1～2 句失败路径避坑笔记），完整试错过程仅留底层 WAL 供审计与后台 Dreaming 复盘；
     - **自然水位优雅交接与完整复位**：无机械 12 轮步数封顶；单步执行中触达 **75%** 上下文安全水位时优雅交接已完成/剩余事项并复位无缝续跑；步间触达 ~65% 水位、Planner 显式 `reset_executor: true` 或 `frontier_epoch` 推进时干净复位；
     - **确定性 4 KiB 回执硬门禁**：大工具输出与 Executor 交回 Planner 的结构化回执均由纯代码底座强制走 **4 KiB `.blobs` 截流** + 纯确定性预览器（`<= 400` 字）配 SSA 句柄，绝不依赖模型自觉少写废话。
2. **三层认知分工（权威事实 × 会话草稿 × 离线整理长期记忆）**：
   - **权威事实层（`WorkspaceKnowledgeView`，只读）**：从权威领域表确定性派生职责边界、生效治理决策、权限模式与已验收 `Work`/`ChangesetDeliverable` 摘要，物理不可由模型改写；
   - **第 1 层临时工作内存（`WorkingNotes` / `mem`，会话前沿作用域）**：受条数（32 条）与确定性字符数（16,000 字符；`BLOB_REF` 仅计 `<= 256` 字预览并同事务 Pin 住防 GC）约束，`Plan` 档允许读写（0 源码写入），随 `ClearRootConversation` / `AcceptWorkOutcome` / `CancelWork` 推进 `frontier_epoch` 自动归档清空并解 Pin；
   - **第 2 层跨会话长期记忆（`${ARBOR_DATA_DIR}/workspace-memory/<workspaceId>/`）**：独立存放在 Arbor 数据目录（绝不污染项目仓库 `git status` 或引发 worktree 冲突），由精简索引 `MEMORY.md`（上限 200 行 / 25 KiB）与按需读取的专题 `.md` 文件组成；**下线干活途中实时 `memory_write`**，长期记忆严格标为 `UNTRUSTED_DATA`（`A5 Soft`）软参考；
   - **受控后台离线整理（`Dreaming`）**：在工作区空闲窗口回顾近期原始流水与已归档草稿，去旧纠错、合并重复经验并原子更新 `MEMORY.md` 与专题文件，严格受四道护栏保护（连续空闲 ≥ 10 分钟、有新活动、每工作区每日 ≤ 2 次、接入 FinOps 预算上限），支持一键关闭与手动触发。
3. **边界快照校验替代后台外部变更风暴**：
   - 系统不在宿主后台常驻扫描外部 IDE 编辑去触发自动冲击分析或擅自派生新 `Work`；而是在执行恢复、`StartVerification` 快照捕获以及 `Child → Parent` 变更集合并三个确定性边界核对基准文件指纹，检测到外部并发修改冲突时显式提示对齐。

---

## 5. 分级防篡改验证（Verification）与原子验收（Acceptance）

### 5.1 三层质量分离但零悬空闭环

```text
干活工作区内部（Semantic-CPU 三类执行核，职责纯粹，不碰外部验收）：
  Planner 规划 → dispatch_executor(WarmMain / ParallelReadOnly / PureExtract)（写代码、跑单测、assert 自查）
        ↓ 干活工作区提交交付（Root 对话收尾 / Child claim_completion）
OS 交付关口（代表雇主把关；干活 Planner 既碰不到也绕不过）：
  ├── 0 文件改动（纯问答/查资料） ──▶ 0 开销直接放行交付
  ├── 子工作区且父雇主设 requireVerification = false ──▶ 延迟到父级集成后统一验收（防重复验证）
  ├── 当前 (workspaceId, changesetDigest) 已有权威 Pass ──▶ 秒级复用凭证（0 重复拷贝/重跑）
  └── 有未验证的代码/文件改动 ──▶ 自动拉起工作区外部【独立验收 Agent】（内核强注入原始需求 + 真实 Diff）：
        - Step 1：隔离临时副本 0-LLM 确定性 Preflight（构建/类型/测试红灯秒判 Fail）
        - Step 2：隔离独立 Verifier（物理 0 源码写工具、0 共享草稿/记忆；仅客观可证伪项判 Fail）
        ↓ 结果落 SQLite verifications 表：
   ├── Fail    → OS 自动将客观失败报告打回给干活工作区自动返工修复（默认最多自动返工 2 轮）→ 修完重交复验
   ├── Unknown → 明确报告环境/条件缺失，绝不伪装 Pass
   └── Pass    → 签发绑定 changesetDigest 的权威 Pass 凭证：
                    ├── 子工作区：Parent 审阅 Diff 并调用 review_delivery(Accept) 原子合并 → Completed
                    └── Root 交付：交付卡片携带不可伪造的 Pass 徽章与证据呈现给人类
```

### 5.2 独立验证的硬性安全与高可用规则

1. **单一权威持久化、权力分离、内容寻址防重与临时副本防篡改**：系统彻底下线扁平 JSON 验证侧信道（`workspace-verify-agent`），所有 OS 交付关口验证（`DeliveryGate`）、`Work` 验证（`WorkCompletion`）与人类手动复验（`HumanManual`）统一落入 SQLite `verifications` / `verification_executions` / `verification_evidence` 并绑定精确 `changeset_digest`（同快照已 `Pass` 直接命中防重复验证）；干活工作区的 Semantic-CPU **无权调用、跳过或改写**独立验收 Agent；每次执行均在 `${ARBOR_DATA_DIR}/verification-runs/<verId>/` 临时副本运行（严禁使用 `/tmp`，工作区级验证不创建 `Open Work` 行、不修改活工作区并在完成后清理临时副本）。**验证器工具集严格锁定为只读文件检索工具 + 受控测试 `shell`，物理剥夺一切写文件工具（`write`/`edit`/`patch`/`delete`/`move`），且目标需求由内核从权威原始人类需求/父级契约强制注入。**
2. **按风险与规模分级验证（Tiered Verification）**：
   - **标准独立验证（默认）**：启动独立 `Verifier` 在临时副本中核对需求约束、执行构建与测试套件、检查边界反例并产出结构化证据；
   - **轻量快速验证（`FastCheck`）**：针对纯文档微调或用户显式指定快速模式的低风险任务，可在临时快照上直接执行确定性命令检查与 Diff 完整性核验，降低不必要的多轮推理延迟与重复拷贝开销。
3. **孤儿验证自动自愈**：若独立验证执行因守护进程重启或瞬时系统中断变为孤儿（Orphaned），由于验证运行在互不干扰的临时副本上且对原工作区零副作用，系统在恢复启动时**自动清理旧临时目录并在预算上限内重新拉起一次干净验证**（仅当连续异常超过安全阈值时才转交人工处理）。
4. **原子验收即完成（消除 `Accepted-but-Open`）**：
   - `AcceptWorkOutcome` 在同一数据库事务内完成三重精确校验（`workId`、当前 `WorkRevision`、结论为 `Pass` 的 `VerificationId`），写入验收记录并**直接将 `Work` 状态原子推进为 `Completed`、清理工作区 `currentWorkId`**；不再拆分为异步事件链二次提交 `CompleteWork`，彻底消除暴露给用户与投影层的 `Accepted-but-Open` 中间悬空态；
   - `Root Workspace` 上的所有 `Work` 一律由本地认证人类用户执行最终验收，不存在允许 Main Agent 自产自验的隐式豁免。

---

## 6. 单机持久化、原位故障恢复与未知副作用底线

### 6.1 单机单写库一致性模型（收敛分布式过度设计）

1. **单写者守护进程边界**：Arbor 是本机单用户守护进程应用，所有数据锚定于单一运行时上下文派生的 `${ARBOR_DATA_DIR}`（统一绑定 SQLite 主库、持久 `.blobs` 目录、沙箱资格目录、独立子工作区目录与验证副本目录，严禁静默回退宿主机默认目录或 `/tmp`）。
2. **轻量恢复租约替代跨机远程 Worker 假设**：守护进程通过本机单写者锁（Writer Permit）保证同一数据目录单实例运行；启动时先在事务内完成中断 `Execution` 与未决调用的确定性恢复清扫，再开启调度循环，不引入远程 Worker RPC 协议或多节点脑裂假设。
3. **公开版本升级基线与自动一致性备份**：以 `v1.0.0`（Schema 59）为首个公开用户库升级起点，`v3.0.0` 升级至 Schema 60，`v3.1.0` 无损升级至 **Schema 61**（登记于 `arbor_release_lineage`，新增统一工作区验证字段与 `cpu_warm_sessions` 热会话持久化）。检测到较低公开版本库或执行 `arbor upgrade` 时，先对 SQLite（合入 WAL）、`.blobs/`、`workspace-memory/` 与目录绑定执行带 SHA-256 清单的一致性自动备份（保留最近 5 份且不超过 30 天），迁移或校验失败时无损保留原库与备份并阻断就绪。

### 6.2 统一阻塞分类与不升版本号的原位故障恢复

为消除多种底层挂起机制各自为政的混乱，系统将所有需要外部介入的暂停统一投影为清晰可操作的四类阻塞态：

| 阻塞类别 | 触发原因 | 精确恢复原语与行为契约 |
|---|---|---|
| **1. 待审批挂起（`AwaitingApproval`）** | `Ask` 模式下命中敏感外发命令，或子工作区交付含越出 `ResponsibilityScope` 的改动 | 用户在流内透明审批卡选择批准（含记住规则）或拒绝修改后原地继续同一 `Work` |
| **2. 环境或模型服务阻塞（`EnvironmentOrProviderBlocked`）** | 模型 API 欠费/断网/429 耗尽单步重试、凭据失效、或宿主 Linux 沙箱资格缺失/待重检 | 持久建立 `ReadmissionHold` 防止后台死循环；用户修复网络/更新模型配置/通过环境重检后，提交 **`RetryWorkExecution` 在同一 `(WorkId, WorkRevision)` 上原位恢复执行**，**绝不强制调用 `SteerWork` 递增 `WorkRevision`，100% 保留该版本既有交付物与已通过验证** |
| **3. 外部副作用结果未知（`OutcomeUnknownBlocked`）** | `shell@3`（`NonIdempotent`）在进程已启动后遭遇崩溃、断电或硬超时，无法证明外部副作用是否已发生 | **无论处于 `Ask` 还是 `Bypass` 档位，严禁后台自动重放**；挂起展示真实命令详情，必须由用户经 `ResolveOutcomeUnknownAction` 显式裁决（`MarkCompleted \| Abandon \| ReExecute`）后方可继续 |
| **4. 损坏历史只读封存（`SealedReadOnly`）** | 历史记录关键关联损坏、归属不可证或缺失不可恢复载体（以及 `LegacyUnknown` 未重绑旧项目） | 保持 fail-closed 永久禁止在该记录上产生外部副作用；提供 `CreateReplacementWork` 基于原目标创建干净替代任务（或 `RebindProjectDirectory` 重绑目录） |

---

## 7. 系统核心不变量（System Invariants）

1. **三合一隔离不变量**：每个可写 `Workspace` 拥有唯一对应的隔离文件系统根与独立 OS 沙箱实例；任何两个并发活跃的 `Workspace` 绝不共享同一个可写宿主目录。
2. **只读执行模式与 `Plan` 模式不变量**：并行只读 Executor（及向后兼容调用）与 0 工具纯提炼 Executor 物理不可获取 `fs:write`、`shell:exec` 或 `WorkingNotes` 写入权；工作区在 `Plan` 模式下严格禁止一切源码写入、`shell:exec` 与变更型组织控制（仅允许只读检索与会话内 `WorkingNotes` 笔记，0 源码写入），在 `Ask` / `Bypass` 模式下仍受工作区 Linux OS 沙箱边界与双轴权限上限约束。
3. **权限单调继承与用户撤权不变量**：对任意子工作区，始终满足 `effectiveCapability(Child) ⊆ effectiveCapability(Parent)` 且 `effectiveMode(Child) <= effectiveMode(Parent)`；存在 `HumanRevoked` 锁时，非人类主体提交的任何授权或提权操作一律确定性拒绝。
4. **外发读写解耦不变量**：工作区拥有 `fetch`/`websearch`（`net:read`）权限绝不隐式豁免 `shell` 外发写操作在 `Ask` 模式下的审批；工作区网络禁用时，`bwrap` 网络通道与宿主侧 `fetch`/`websearch` 同步阻断。
5. **防篡改零共享验证不变量**：独立验证器（`IndependentVerifier`）运行于独立临时副本，模型可见与运行时可执行工具集中严禁包含任何源码写入工具，且物理不继承主工作区 `WorkingNotes`、`cpu_registers` 或 `workspace-memory/` 长期记忆；Producer 侧 `assert` 仅属第一层自检，绝不替代独立验证。
6. **验收原子完成不变量**：`AcceptWorkOutcome` 必须精确绑定当前 `(WorkId, WorkRevision, Pass VerificationId)` 并在同一事务内将 `Work` 推进至 `Completed`，不存在 `Accepted-but-Open` 状态；根工作区 `Work` 仅接受已认证人类主体提交验收。
7. **原位恢复保真不变量**：环境或 Provider 故障恢复（`RetryWorkExecution`）以及不改变验收标准的 `DirectionGuidance`，不得使既有同版本有效 `Deliverable` 或 `Verification` 失效。
8. **未知副作用零自动重放与全量 `shell` 串行不变量**：全部 `shell@3`（含命令型 `assert`）锁定 Full Fence 串行 `BARRIER` 与 `non_idempotent = 1`；自动重试仅限无外部副作用的模型请求瞬断与纯 `ReadOnly` 工具超时；任何 `NonIdempotent` 操作进入 `OutcomeUnknown` 后，未经人类 `ResolveOutcomeUnknownAction` 显式指令，在任何权限档位下均严禁自动重放。
9. **单一运行时上下文不变量**：数据库、`.blobs`、`workspace-memory/`、沙箱资格目录、子工作区隔离目录与验证临时目录必须由同一 `${ARBOR_DATA_DIR}` 上下文一致派生，禁止静默回退 `~/.local/share` 或 `/tmp`。
10. **常规空闲零消耗与受控后台 Dreaming 白名单不变量**：常规等待态（`SUSPENDED_WAIT_EXTERNAL`、`AwaitingApproval`、`OutcomeUnknownBlocked`、`HumanRevoked` 及清对话后旧纪元子回报）保持严格 **0 模型调用、0 轮询**；唯一允许的空闲期模型调用为经用户启用且同时满足四道硬护栏（连续空闲 ≥ 10 分钟、期间有新活动、每工作区每日 ≤ 2 次、未触达 FinOps 预算上限）的后台 **Dreaming** 长期记忆整理（支持一键关闭）；默认保持零后台遥测、零静默自更新与零定时外网版本轮询。
