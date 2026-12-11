# Arbor System Design Specification

**Version:** 2.0
**Status:** FROZEN — Unified v2.0 Domain, Isolation, Permission & Recovery Architecture
**Date:** 2026-12-01
**Depends on:** `Arbor Problem Definition & Goals v2.0`, `Arbor Scenarios S1–S4 v2.0`
**Owns:** 核心领域概念与生命周期、工作区三合一（责任 × 权限 × 隔离环境）模型、执行角色与上下文边界、双轴权限与信任平面、分级验证与原子验收、单机持久化与原位恢复语义、系统级不变量
**Does not own:** 具体 TypeScript/Effect 接口签名、物理 SQLite DDL 表名与列定义、HTTP/WebSocket 传输报文格式（均由 `03-detailed-implementation-design.md` 拥有）

---

## 0. 文档定位与演进准则

本文定义支撑 `00-problem-goals.md`（v2.0）与 `01-scenarios.md`（v2.0）的权威领域语义与系统不变量：

1. **单一当前真相**：本文已将早期阶段补丁归并为统一自洽的规范正文。以下旧概念已正式从领域模型退役，严禁在新增设计或新写路径中重新引入：
   - 自由晋升与后台改写的 `Memory` 聚合及 `MemoryId`（统一由确定性只读投影 `WorkspaceKnowledgeView` 替代）；
   - 独立 `Specialist` 实体与 `spawn_specialist`（统一由强制只读的临时 `spawn_agent` 替代）；
   - `ExecutionFocus = Work | Coordination` 二分法、`CoordinationCompleted` 与 `QueryCompleted`；
   - 独立的 `VerificationRuntime` 组件（验证作为受控 `ExecutionBoundAgent` 在标准执行与工具运行态上运行）；
   - `ConversationOnly` 空资源边界项目模式；
   - 父子共用同一宿主目录的 `OwnershipRegion = allow minus exclusions` 前缀反链挖空模型；
   - `Accepted-but-Open` 悬空工作状态与未定义的 `Project milestone` 根工作区自审豁免；
   - 逐次执行强制人类手动点选的 `DecideSandboxPolicy` 候选决策流、Windows AppContainer 首发候选与 V0/V1 旧网络代理模型。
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

### 1.2 两种执行角色绑定（Agent Role Bindings）

系统复用同一套底层 Agent Loop 与工具管线，仅区分两类执行绑定：

1. **工作区主角色（`Workspace-bound Role`）**：绑定至具体 `Workspace`，读写该工作区的长期 `Primary Session` 与隔离环境。其运行片段封闭为三类主 Episode：
   - **`ConversationResponseEpisode`**：**Root 与 Child 工作区统一采用单一对话执行模型**（面向用户不再拆分“对话”与“当前 Work / `SteerWork`”两套体验）。响应人类用户或直接父工作区（通过 `initialPrompt` / `guide_child`，保留 `ParentWorkspace` 发送方溯源）在任意活跃 `Workspace` 发起的消息，直接获得该工作区沙箱上限与当前 `permissionMode`（`Plan` / `Ask` / `Bypass`）准入的全部工具能力——`Plan` 模式严格只读（仅 `ReadOnly` 工具，过滤一切写工具与变更控制）、`Ask` 模式（默认）直接开放读写/命令/联网（启用时）/MCP 工具并在需要确认时于同一对话流内挂起 `ExecutableApproval` 批准后原位继续、`Bypass` 模式在工作区沙箱上限内直通执行；子工作区在对话回合内还可调用 `escalate` 向直接父工作区求助，并在父级派发回合结算后自动向父工作区回报结果。工作区级 Diff、合入父工作区（Merge-to-Parent）与按需临时副本验证直接在 `Workspace` 作用域运行，无需先创建 `Open Work`；传统 `Work` / `AssignWork` / `SteerWork` 路径仅为存量与显式 `Open Work` 契约保留向后兼容；
   - **`WorkEpisode`**：围绕当前选中的 `Open Work` 执行规划（`LocalPlan`）、文件读写、沙箱命令执行、自检、调用只读临时子代理（`spawn_agent`）及声明完成（`claim_completion`）；
   - **`InboxEpisode`**：在无活跃 `WorkEpisode` 或安全边界上，集中消费来自父/子工作区的消息、阻塞求助与待验收交付结果（`accept_result`）。
2. **执行期绑定临时角色（`Execution-bound Role`）**：不拥有长期 `Workspace` 身份与独立持久授权，生命周期随父/宿主流程收敛：
   - **临时只读调查子代理（`Subagent` via `spawn_agent`）**：由活跃 `WorkEpisode` 按需派生，用于并行代码检索、架构梳理或方案核查。**强制只读**：仅可访问当前工作区只读挂载与只读联网工具，严禁暴露任何写文件工具或 `shell`，彻底消除同工作区并发写竞态与权限混淆；
   - **独立验证器（`Verifier`）**：由 `StartVerification` 启动，运行于受控数据目录下的**独立临时项目副本**中，**仅暴露只读文件/检索工具与受控测试 `shell`**（严禁暴露 `write`/`edit`/`patch`/`delete`/`move` 篡改待检代码），最终输出带证据绑定的 `Pass | Fail | Unknown`。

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
| **`Bypass`（沙箱内自治）** | 在当前工作区的 Linux `bwrap` 隔离边界内跳过常规工具与 `shell` 审批弹窗 | 越出工作区边界的操作依然由轴 1 物理拦截 | **绝不**关闭 OS 沙箱、**绝不**跳过独立验证、**绝不**跳过人类/父级最终验收、**绝不**豁免 `OutcomeUnknown` 禁止自动重放底线 |

### 3.2 Linux 工作区三档网络策略与受控开发预览网关

1. **三档网络策略语义（文件系统、PID、IPC、UTS、userns 与能力集隔离始终全量保持）**：
   - **`Disabled`（完全断网）**：启用 `--unshare-net` 独立网络命名空间，阻断一切外部与宿主机回环访问；同命名空间内保留 loopback TCP 与私有 `/tmp`、`/run` 路径型 `AF_UNIX` 套接字以保障本地构建与测试运行器 IPC；
   - **`Restricted`（白名单代理出站）**：启用 `--unshare-net` 并挂载宿主受信 V2 出站代理（`network-proxy-broker-v2`），采用客户端端到端 TLS 校验（不安装 MITM CA），逐跳校验 IPv4/IPv6 公网 HTTPS（`:443`）与公开软件源 HTTP（`:80`），严格拦截宿主机回环、RFC1918/私网/特殊地址与 DNS 重绑定，仅放行显式白名单目标，并支持按项目限域的 Git Smart HTTP→HTTPS 凭据代理；
   - **`Enabled`（默认，直接共享宿主机网络）**：不启用 `--unshare-net`，直接共享宿主机网络命名空间以原生支持完整 TCP/UDP/DNS、包管理器、`git` SSH、宿主机代理（透传 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及小写环境变量）与 VPN 连通；若宿主机存在有效 `SSH_AUTH_SOCK` Unix 套接字，仅显式只读挂载该单一套接字至 `/run/arbor-ssh-agent.sock` 并注入 `SSH_AUTH_SOCK`，若存在宿主机 `~/.ssh/known_hosts` 普通文件则仅只读挂载至沙箱 `$HOME/.ssh/known_hosts`（**严禁挂载宿主机私钥 `~/.ssh/id_*` 或整个 `~/.ssh` 目录**）。
2. **宿主套接字守卫**：
   - 共享只读挂载中严禁暴露任意未授权宿主机 `S_IFSOCK` 套接字；`Disabled` 与 `Restricted` 严禁触达宿主机 localhost、内网或其他工作区端口；`Enabled` 仅对经校验的单一 `SSH_AUTH_SOCK` 放行显式挂载，不削弱其余宿主套接字拦截不变量。
3. **受控本机开发预览映射网关**：
   - 仅当本地已认证用户显式开启指定工作区的内部服务端口时，单向映射至宿主机 `127.0.0.1` 上与 Arbor 控制面隔离的独立 Origin（严禁绑定 `0.0.0.0`，支持 HTTP 与 HMR WebSocket，剥离 Arbor 控制面凭据）；在任务停止、工作区撤权或守护进程退出时立即同步销毁。

### 3.3 信息信任平面（Information Trust Plane）

系统严格分离**控制指令**与**不可信数据**：
- 只有通过已认证本地人类命令、有效上级工作区治理原语及系统自身权威状态写入的内容具备控制语义；
- 来自 `fetch` / `websearch` 的外部网页正文、仓库内文件内容、工具标准输出及下级文本摘要一律标记为不可信外部数据（`UntrustedData`），不能修改权限模式、不能豁免审批、也不能伪造验证或验收结论。

---

## 4. 任务生命周期、上下文连续性与自然语言纠偏

### 4.1 根对话探索与 `Work` 推进衔接

1. **全工作区统一对话执行模型（Root + Child `RootConversation` 工具面）**：Root 与所有 Child 工作区统一通过对话回合（`ConversationResponseEpisode`）执行探索、编码、命令运行、子工作区委派与验证，面向用户彻底消除“对话”与“当前 Work / `SteerWork`”的双轨割裂：
   - 任意活跃工作区在对话回合中直接获得该工作区沙箱上限与当前 `permissionMode` 准入的全部工具（本地文件读写、`shell@3`、工作区允许联网时的 `fetch@1` 与已配置时的 `websearch@1` 及已接通 MCP 工具）与控制工具（`assign_work`、`propose_workspace`、`guide_child`、`review_delivery`、`cancel_child_work`、`list_workspaces`、`read_workspace`、`allocate_workspace_sandbox`、`spawn_agent`、`ask_question`，以及**仅限子工作区暴露的 `escalate`**）：`Plan` 模式严格只读；`Ask` 模式（默认）直接执行并在命中需审批操作时于同一对话流内挂起 `ExecutableApproval`，批准后原位恢复；`Bypass` 模式在工作区沙箱上限内直通执行。
   - **Parent → Child 直接对话委派与溯源**：父工作区创建子工作区时优先通过 `FormationProposal.initialPrompt` 发起初始指令，后续通过 `guide_child` 下达指导；当子工作区无活跃 `Open Work` 时，两者直接路由至子工作区统一对话流（`SubmitHumanMessage`，`principal = "workspace:<parentWorkspaceId>"`），并在投影中显式标注 `senderKind: "ParentWorkspace"` 与父工作区名称，Root 与多个子工作区并行推进互不阻塞；子工作区完成或进入待关注时幂等向直接父工作区回报（`Report`）。
   - **工作区级直接 Diff、合入与按需验证**：工作区 Diff、Merge-to-Parent 与按需临时副本验证直接面向 `Workspace` 生效，不再要求先建立 `Open Work`。
2. **存量 `Work` 契约与自然语言增量纠偏（`SteerWork`，向后兼容）**：
   - 当某工作区因历史数据或显式委派存在活跃 `Open Work` 时，保留既有 `Work` 生命周期与自然语言 `SteerWork` 兼容路径；
   - 系统明确区分两类纠偏语义：
     - **非规范性方向提示（`DirectionGuidance`）**：补充调试线索、实现偏好或步骤建议，**不改变 `Work` 的验收标准，不递增规范契约版本（或保持当前验证绑定有效），绝不作废正在运行或已通过的独立验证**；
     - **规范性需求变更（`ContractAmendment`）**：由用户自然语言提出或确认的产出目标、硬性约束或验收标准变更，由系统生成结构化修订并推进 `WorkRevision`（`r -> r+1`），旧版本的验证结果不再用于新版本的验收。

### 4.2 按 Token 预算保真的上下文编译与确定性知识视图

1. **按实际 Token 预算保留近期历史（废除 64 行硬截断）**：
   - 工作区 `Primary Session` 与根对话在未达到模型上下文 Token 压缩水位前，**完整保留自上次摘要检查点（Checkpoint）以来的全部有效交互与有界工具观察**，严禁按固定少量行数（如 64 行）机械截断导致早期调研结论丢失。
   - 当上下文接近模型窗口预算阈值时，生成带精确因果边界引用的结构化摘要检查点，保留未决约束、关键文件坐标与已完成事实。
2. **确定性长期知识视图（`WorkspaceKnowledgeView`）**：
   - 跨任务认知连续性由从权威事件与状态确定性派生的 `WorkspaceKnowledgeView` 提供（聚合该工作区职责定义、有效架构决策、历史已完成 `Work` 与已验收 `Deliverable` 摘要、当前生效权限规则），不依赖黑盒后台自由改写的 `Memory` 表。
3. **边界快照校验替代后台外部变更风暴**：
   - 系统不在宿主后台常驻扫描外部 IDE 编辑去触发自动冲击分析或擅自派生新 `Work`；而是在 `WorkEpisode` 恢复执行、`StartVerification` 快照捕获以及 `Child → Parent` 变更集合并三个确定性边界核对基准文件指纹，检测到外部并发修改冲突时显式提示对齐。

---

## 5. 分级防篡改验证（Verification）与原子验收（Acceptance）

### 5.1 三层质量分离但零悬空闭环

```text
Producer 自检（WorkEpisode 内编译/测试自查）
        ↓ claim_completion
独立 Verification（隔离临时副本，只读工具 + 受控测试 shell，严禁改源码）
   ├── Fail    → 携带失败证据唤醒原 WorkEpisode 返工
   ├── Unknown → 挂起并生成待上级/人类裁决的 Attention（不伪装为 Pass）
   └── Pass    → 进入 Acceptance 待验收态
                    ├── Child Work：Parent 校验变更范围并调用 accept_result 合并 → Work 原子 Completed
                    └── Root Work ：人类审阅高亮 Diff 与验证日志提交 AcceptWorkOutcome → Work 原子 Completed
```

### 5.2 独立验证的硬性安全与高可用规则

1. **临时副本防篡改（支持 `Work` 验证与工作区级按需验证）**：独立验证（无论绑定 `Work` 还是直接面向活跃 `Workspace` 触发按需验证）均在 `${ARBOR_DATA_DIR}/verification-runs/<runId>/` 下基于当前工作区精确输入快照运行（严禁使用 `/tmp`，严禁静默吞没准备异常，工作区级按需验证不创建 `Open Work` 行、不修改活工作区并在完成后清理临时副本）。**验证器的工具集严格锁定为只读文件检索工具 + 受控测试 `shell`，物理剥夺一切写文件工具（`write`/`edit`/`patch`/`delete`/`move`）**，防止验证器修改待检代码或篡改断言制造假 `Pass`。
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
3. **公开版本升级基线与自动一致性备份**：以 `v1.0.0`（含 `arbor_release_lineage` 谱系表）作为公开用户数据库的升级起点。后续版本检测到较低公开版本库或执行 `arbor upgrade` 时，先对 SQLite（合入 WAL）与 `.blobs` 执行带 SHA-256 清单的一致性自动备份（保留最近 5 份且不超过 30 天），迁移或校验失败时无损保留原库与备份并阻断就绪。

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
2. **只读子代理与 `Plan` 模式不变量**：`spawn_agent` 临时子代理始终强制只读，仅可调用 `ReadOnly` 工具（`fs:read` / `net:read`），物理不可获取 `fs:write` 或 `shell:exec` 执行权；工作区对话回合（`ConversationResponseEpisode`）在 `Plan` 模式下同样严格只读，在 `Ask` / `Bypass` 模式下仍受工作区 Linux OS 沙箱边界与双轴权限上限约束。
3. **权限单调继承与用户撤权不变量**：对任意子工作区，始终满足 `effectiveCapability(Child) ⊆ effectiveCapability(Parent)` 且 `effectiveMode(Child) <= effectiveMode(Parent)`；存在 `HumanRevoked` 锁时，非人类主体提交的任何授权或提权操作一律确定性拒绝。
4. **外发读写解耦不变量**：工作区拥有 `fetch`/`websearch`（`net:read`）权限绝不隐式豁免 `shell` 外发写操作在 `Ask` 模式下的审批；工作区网络禁用时，`bwrap` 网络通道与宿主侧 `fetch`/`websearch` 同步阻断。
5. **防篡改验证不变量**：独立验证器（`Verifier`）运行于独立临时副本，且其模型可见与运行时可执行工具集中严禁包含任何源码写入工具。
6. **验收原子完成不变量**：`AcceptWorkOutcome` 必须精确绑定当前 `(WorkId, WorkRevision, Pass VerificationId)` 并在同一事务内将 `Work` 推进至 `Completed`，不存在 `Accepted-but-Open` 状态；根工作区 `Work` 仅接受已认证人类主体提交验收。
7. **原位恢复保真不变量**：环境或 Provider 故障恢复（`RetryWorkExecution`）以及不改变验收标准的 `DirectionGuidance`，不得使既有同版本有效 `Deliverable` 或 `Verification` 失效。
8. **未知副作用零自动重放不变量**：自动重试仅限无外部副作用的模型请求瞬断与纯 `ReadOnly` 工具超时；任何 `NonIdempotent` 操作（含 `shell@3`）进入 `OutcomeUnknown` 后，未经人类 `ResolveOutcomeUnknownAction` 显式指令，在任何权限档位下均严禁自动重放。
9. **单一运行时上下文不变量**：数据库、`.blobs`、沙箱资格目录、子工作区隔离目录与验证临时目录必须由同一 `${ARBOR_DATA_DIR}` 上下文一致派生，禁止静默回退 `~/.local/share` 或 `/tmp`。
10. **空闲零消耗与零静默外联不变量**：无可执行任务时系统保持 **0 模型调用**；默认保持零后台遥测、零静默自更新与零定时外网版本轮询。
