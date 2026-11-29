# Arbor v1.0.0 后端设计与契约对齐提案（B1–B6）

日期：2026-11-29
状态：PREPARED_NOT_ACCEPTED（经项目负责人审阅并校验精确 SHA-256 后落地 `docs/design/**`）
范围：Arbor `v1.0.0` 后端、存储、沙箱/网络、工具、原生 Provider、运维与发布契约（`docs/design/01`–`03` 及 `docs/design/implementation/{P1,P4,P5,P10,P12,P16-provider-extension}/`；不触及 `P13/**`、`P14/**` 或 `apps/web/**`）
上位决策依据：`docs/decisions/2026-11-29-v1-backend-product-decisions.md`（配套前端定案：`docs/decisions/2026-11-29-v1-frontend-product-decisions.md`；未决问题归档：`docs/OPEN_QUESTIONS.md`）

## 1. 提案目的、版本基线与严格职责边界

本提案将项目负责人最终确认的 `v1.0.0` 后端产品决策 `B1`–`B6`（闭合 `Q-001`–`Q-003`、`Q-005`、`Q-009`–`Q-015` 及 `KP-000`、`KP-002`、`KP-003`、`KP-005`、`KP-013`、`KP-014`、`KP-017`、`KP-018`、`KP-019`、`GAP-TOOL-01`），按 `GOVERNANCE.md` 精确落地到冻结设计链（`01-scenarios.md` v1.13、`02-system-design.md` v1.28、`03-detailed-implementation-design.md` v1.69）及其所属实现子合同。

本提案严格遵守以下边界：
- **前后端并行解耦**：不修改 `P13/**`、`P14/**` 与 `apps/web/**` 组件实现；`@arbor/api-contracts` 在保持既有前端类型与测试锚点兼容的前提下，以 `effect/Schema` 增量导出后端新契约。
- **不直接宣称实现或资格完成**：本提案仅授权并固定 `v1.0.0` 后端目标合同；实际代码实现、单元测试、架构检查与同 commit Linux 发布资格仍须逐项通过门禁验证。
- **历史提案与设计链对齐**：同步将 `docs/proposals/2026-11-15-linux-workspace-network-v2/manifest.json` 的治理状态从历史遗留的 `PREPARED_NOT_ACCEPTED` 对账为 `ACCEPTED_AND_APPLIED`（保留原 `9801a907...` 提案文件与全部历史 SHA-256 记录不变），消除设计文档引用与提案清单之间的状态矛盾。

## 2. 场景补充：v1.0.0 后端可感知行为契约（归属 01-scenarios.md）

在 `S1–S4` 原有场景框架下，补充并对齐以下 `v1.0.0` 用户可感知后端行为契约：

1. **版本基线、自动备份升级与异常历史处置（B1）**：
   - 首个公开发行版为 `v1.0.0`，以其最终 SQLite Schema 作为公开用户数据库升级起点；后续版本在启动检测到较低公开版本数据库或执行 `arbor upgrade` 前，自动对 SQLite 主库与 `.blobs` 创建一致性备份（默认保留最近 5 份且不超过 30 天，手动备份不自动清理）。迁移失败时保留原库与备份、阻断进入就绪态并展示明确恢复指引。
   - 损坏或归属不可证明的历史 Work 保持 fail-closed，呈现为只读封存态（`SealedReadOnly`），完整保留原始记录与审计链路，允许用户基于原目标新建替代 Work（`CreateReplacementWork`），严禁在损坏记录上恢复任何外部副作用。
   - 无法证明初始资源来源的旧 Project 默认设为只读态，不自动恢复旧目录权限；允许用户重新选择宿主机真实目录建立新绑定（`RebindProjectDirectory`），旧历史保持只读可审计。
2. **Linux 沙箱网络 V2 与受控开发预览（B2）**：
   - 正式签批 Linux Workspace Network V2：同沙箱内放行 loopback TCP 及当前沙箱受控私有目录内的路径型 `AF_UNIX` socket（支持本地构建与测试运行器 IPC），继续严禁触达宿主机共享挂载 `S_IFSOCK` 与其他 Workspace。
   - 出站网络支持公网 HTTPS（IPv4 与 IPv6、标准 `:443` 及合法重定向）、公开软件源 HTTP `:80`、宿主受信层接入上游 HTTP/HTTPS 代理（凭据不透传入沙箱），以及按项目配置的受控 HTTPS Git 凭据注入（绝不透传宿主 `$HOME`、`~/.ssh` 或全局凭据库）。原始 Git SSH（`:22`）与宿主机/公司内网白名单穿透延后至 `v1.1`。
   - 受控本机开发预览映射网关：仅当用户显式开启当前 Workspace 的内部服务端口时，单向映射至宿主机 `127.0.0.1` 独立隔离 Origin（支持 HTTP 与 HMR WebSocket，绝不绑定 `0.0.0.0`），并在停止、撤权或守护进程退出时同步销毁。
3. **首发 12 内置工具与扩展边界（B3）**：
   - 正式交付核心 10 个本地工具（`read`、`write`、`edit`、`patch`、`delete`、`move`、`list`、`glob`、`grep`、`shell`）与 2 个内置联网只读工具（公开无登录态 `fetch`、用户自配 API Key 的 `websearch`；未配置搜索密钥时向模型隐藏 `websearch`）。
   - 关闭未接通执行期授权存储的动态自定义项目工具向模型的暴露（闭环 `GAP-TOOL-01`）；Agent 自动化外部浏览器与本机/远程 MCP 统一延后至 `v1.1+`。
4. **四大原生 Provider 矩阵与模型管理（B4）**：
   - 完整交付 `provider-openai`（Chat Completions 兼容族）、`provider-openai-responses`、`provider-anthropic` 与 `provider-gemini`，从生产构建闭包与默认配置中剥离 `provider-fake`、`provider-testecho` 与 `TrustedLocalProcessPortLive`（闭环 `KP-019`）。
   - 解除首次配置后锁定不可更改模型的限制，支持多模型部署管理、密钥轮换与连通性探测；命中候选发布 commit 官方 L3 资格指纹的部署标记为 `Verified`，仅通过实时连通性检查的自定义或新模型标记为 `Experimental`。
5. **双轴权限分级、审批透视与中断恢复底线（B5）**：
   - 轴 1：合格 Linux 环境生产默认启用 `NativeOsSupportedOnly` 与 Workspace `WorkspaceWrite × Enabled` 基线，绑定单一运行时上下文（`ARBOR_DB`、`XDG_DATA_HOME`、`ARBOR_CONFIG`、`ARBOR_DATA_DIR`），取消配置文件对 `"Disabled"` 的永久锁死并支持环境复检恢复；独立验证器运行于用户数据目录下的沙箱临时副本（排除活跃 Child 子目录，禁止异常吞没，闭环 `KP-017`）。
   - 轴 2：每个 Workspace 持久化 `Plan / Ask（默认）/ Bypass` 3 档权限模式（Child 上限不高于 Parent，用户撤权后 Parent 不得自行恢复）。`Plan` 仅放行只读文件与只读联网工具；`Ask` 自动放行工作区内部常规文件操作、只读联网与常规本地构建/测试命令，并对向外写副作用（如 `git push`、包发布、远程部署、外部上传）或越界高危操作呈现可读审批卡（保留真实 `command`、`cwd` 与目标，仅掩码内联密钥，闭环 `KP-018`，并支持“记住本工作区规则”）；`Bypass` 仅跳过沙箱内工具审批弹窗，绝不绕过 OS 沙箱、独立验证或人工/Parent 成果验收。
   - `fetch`/`websearch` 读取权限与 `shell` 外发权限严格解耦；自动退避重试仅限模型瞬断/429（无外部副作用前）与纯只读联网工具超时；任何 `shell` 或可能含外部写副作用的动作进入 `OutcomeUnknown` 时（含 `Bypass` 档）严禁后台静默重放，必须生成待人工对账 Attention。
6. **Linux 发行形态与更新边界（B6）**：
   - 交付 Linux `x64` 与 `arm64` 自包含 `tar.gz` 发行包（捆绑固定 Node 24 运行时，零测试桩/源码泄露）+ 官方 `install.sh`（串联 `arbor install-environment`）。
   - 不提供守护进程后台静默自更新与默认后台遥测；提供双语 `arbor upgrade` CLI 与手动触发的版本检查接口。`.deb`/`.rpm`/界面热替换自更新延后至 `v1.1`。

## 3. 系统语义与不变量增补（归属 02-system-design.md）

对系统领域语义、工具/权限流水线、运行边界与系统不变量作如下增量修订（本条对 Linux `v1.0.0` 作用域内的冲突旧条款构成精确增补，Windows 与历史证据保持原义）：

1. **Project 与 Work 的只读封存及替代/重绑语义（B1）**：
   - 新增 Work 封存标记 `SealedReadOnly`：当历史 Work 记录损坏、绑定关系不可证或缺失不可恢复关键载体时，领域层保持 fail-closed，禁止继续推进执行或产生外部副作用；仅允许发起 `CreateReplacementWork` 基于原目标与审计引用创建新 Work。
   - 无法证明初始资源来源（`LegacyUnknown`）的历史 Project 默认处于只读态，禁止自动恢复宿主机目录读写授权；仅当本地授权用户显式执行 `RebindProjectDirectory` 选择真实宿主机目录并生成新的资源绑定与审计修订后，后续新任务方可在新边界内运行，旧 Work 历史保持只读可审计。
   - 生产环境禁止使用 `/tmp/arbor-blobs` 或任何 `/tmp` 路径作为持久 Blob 或独立验证临时目录；所有持久状态与受控验证工作目录均锚定至单一上下文派生的 `${ARBOR_DATA_DIR}`。
2. **Linux Workspace Network V2 与预览网关语义（B2）**：
   - 正式签批 `2026-11-15` Network V2 原则并补充 `v1.0.0` 完整范围：同沙箱内允许 loopback TCP 与沙箱受控私有目录（私有 tmpfs `/tmp`、`/run` 等）内的路径型 `AF_UNIX` socket；共享只读挂载内的宿主机 `S_IFSOCK` 节点与外部抽象/路径 socket 继续被严格阻断。
   - 公网出站通道扩展支持 IPv4 与 IPv6（对 A/AAAA 全部答案执行特殊/私网地址 deny-set 校验后按已验证数值 IP 拨号）、公开软件源 HTTP `:80`、宿主受信 broker 接入上游 HTTP/HTTPS 代理，以及按 Project 显式配置的受控 HTTPS Git 凭据注入（限定域名与用途，不透传宿主机 `$HOME` 或 `~/.ssh`）。
   - 受控本机预览网关仅服务用户显式开启的当前 Workspace 内部端口，单向绑定至宿主机 `127.0.0.1` 上与 Arbor 控制面隔离的独立 Origin（严禁 `0.0.0.0`），转发 HTTP 与 HMR WebSocket 流量，不转发 Arbor 控制面认证凭据，并在任务停止、Workspace 撤权或守护进程退出时立即销毁。
   - 原始 Git SSH（`:22`）及按项目白名单访问宿主机/内网服务明确延后至 `v1.1`。
3. **双轴权限引擎、外发解耦与 `OutcomeUnknown` 不可变不变量（B5）**：
   - **轴 1（不可绕过的物理沙箱硬边界）**：合格 Linux 宿主默认 `NativeOsSupportedOnly` 与 Workspace 初始化 `WorkspaceWrite × Enabled`；`Disabled` 仅用于显式停用/回滚或环境不合格。单一运行时上下文（`ARBOR_DB`、`XDG_DATA_HOME`、`ARBOR_CONFIG`、`ARBOR_DATA_DIR`）缺失或冲突时 fail-closed，禁止静默回退 `~/.local/share`；独立验证器在 `${ARBOR_DATA_DIR}/verification-runs` 执行带活跃 Child 排除项的分段快照拷贝且禁止吞没准备异常。
   - **轴 2（Workspace 3 档持久权限模式 `PermissionMode`）**：每个 Workspace 持久维护 `Plan | Ask | Bypass`（默认 `Ask`）。不变量：
     - `effectivePermissionMode <= parentEffectiveCeiling`；
     - 用户显式撤权锁持续生效，Parent 不得自行解除或重授；
     - `Ask` 模式下放行边界内文件增删改、只读联网与常规本地构建/测试命令，拦截向外写副作用命令进入人工审批并支持“本 Workspace 记住规则”；
     - `Bypass` 仅跳过沙箱内工具审批弹窗，**绝不**关闭 OS 沙箱、**绝不**跳过独立验证（Independent Verification）、**绝不**跳过 `AcceptWorkOutcome`；
     - `fetch`/`websearch` 读取权限与 `shell` 外发权限严格独立，禁止由域名读取自动推导 `shell` 外发免审。
   - **`OutcomeUnknown` 恢复底线**：自动退避重试仅限（a）模型 API 首包/流式瞬时网络错误或 `429`（未发生外部工具副作用前），以及（b）纯只读内置工具 `fetch`/`websearch` 超时。任何 `shell` 或非纯只读动作进入 `OutcomeUnknown` 时，无论处于 `Ask` 还是 `Bypass`，引擎**严禁**后台自动重放，必须持久化阻塞事实、发射 Attention 并等待人工经 `ResolveOutcomeUnknownAction` 显式处置。
4. **内置工具矩阵、原生 Provider 与发行边界（B3, B4, B6）**：
   - `v1.0.0` 工具面锁定为核心 10 本地工具 + `fetch` + `websearch`（未配置搜索 Key 时向模型隐藏），关闭未接通授权存储的动态自定义项目工具暴露，外部浏览器与 MCP 延后至 `v1.1`。
   - 生产构建闭包仅包含 4 个原生 Provider 适配器（`provider-openai`、`provider-openai-responses`、`provider-anthropic`、`provider-gemini`），严禁将 `provider-fake`、`provider-testecho`、`TrustedLocalProcessPortLive` 或 `"model-fake"` 编入生产装配；对外展示按 candidate commit 资格清单严格区分 `Verified` 与 `Experimental`。
   - 公开发行版本以 `v1.0.0` 为升级起点（不兼容未公开开发期旧库），后续版本自动执行一致性备份 + 迁移 + 失败无损回滚，默认零后台遥测与零后台自更新。

## 4. 详细设计总纲与包依赖矩阵修订（归属 03-detailed-implementation-design.md）

在 DID `v1.69` 中固定以下可执行边界与包依赖增补：

1. **持久化 Schema 与升级起点（DID §9）**：
   - 将 `v1.0.0` 发布时的最终 SQLite Schema（在 Schema 57 基础上按 `P1/04` 追加 `v1.0.0` 基线扩展）确立为公开用户数据库升级起点，写入 `arbor_release_lineage` 元数据表标识公开版本谱系；未公开发布的开发期测试数据库（如一次性夹具 `36–38`、`44–56`）继续不纳入公开自动升级支持。
   - 持久化模型新增：Work 级 `SealedReadOnly` 封存元数据、Workspace 级 `permission_mode`（`'Plan' | 'Ask' | 'Bypass'`，默认 `'Ask'`）与 `workspace_permission_rules` 记住规则表，以及 `OutcomeUnknown` 人工处置状态追踪。
2. **包依赖矩阵修订（DID §10.4.1 `ALLOWED_EDGES`）**：
   - 新增 3 个生产 Provider 适配器包，保持严格 `adapters/* -> ["domain", "ports"]` 约束：`provider-openai-responses`、`provider-openai`、`provider-anthropic`、`provider-gemini`。
   - 移除全仓零生产引用的 3 个孤立适配器包：`environment-local`、`sandbox-worktree`、`worker-transport`。
   - `@arbor/api-contracts` 在保持 `["domain"]` 内部依赖的前提下使用仓库已锁定的 `effect`（`effect/Schema` + `StandardSchemaV1`）导出前后端共享运行时校验 Schema、4 协议族配置契约、3 档权限模式、`ExecutableApprovalInspectionDto`、`SealedRecordInfo` 及双语 `zh-CN`/`en` 结构化错误码目录（替换 `F18VerificationSignalReconciliation` 裸暴露并在反序列化边界保留只读历史兼容）。
   - 生产组合根 `apps/single-workspace` 彻底移除 `@arbor/provider-fake`、`@arbor/provider-testecho` 与 `TrustedLocalProcessPortLive` 生产依赖（闭环 `KP-019`）。
3. **跨模块技术合同索引（DID §11 / §14 / Appendix C）**：
   - 新增核心命令与服务边界：`SetWorkspacePermissionMode`、`ResolveOutcomeUnknownAction`、`CreateReplacementWork`、`RebindProjectDirectory`、`shell-risk-classifier`、`work-diff-service`、`workspace-preview-gateway`、`network-proxy-broker-v2`（IPv4/IPv6/`:80`/上游代理/Git HTTPS 凭据）、`external-service-settings`、`user-db-migrator` 与 `backup-manager`。
   - 各详细字段、DDL、HTTP 路由、沙箱 seccomp 规则及 L1/L2/L3 资格判据分别由 `P1`、`P4`、`P5`、`P10`、`P12` 与 `P16-provider-extension` 子合同精确拥有。

## 5. P1 领域命令、端口、SQLite Schema 与恢复矩阵（归属 P1/*）

### 5.0 P1 合同索引增补（归属 P1/00）

本补充将 `v1.0.0` 后端对齐包（`B1`、`B5`）索引至 P1 子合同：
- `P1/01-command-contracts.md`：增补 `CreateReplacementWork`、`RebindProjectDirectory`、`SetWorkspacePermissionMode`、`ResolveOutcomeUnknownAction` 及 `SealedReadOnly` / 未重绑只读旧 Project 拒止规则；
- `P1/02-port-contracts.md`：增补封存态、目录重绑、Workspace 权限模式与记住规则、`arbor_release_lineage` 存储端口语义；
- `P1/04-sqlite-schema.md`：确定 `v1.0.0` 最终公开 Schema 基线、`arbor_release_lineage`、Work 封存字段、Workspace `permission_mode` 与记住规则表；
- `P1/06-recovery-matrix.md`：补充 `v1.0.0+` 升级前一致性备份、SHA-256 校验与迁移失败无损中止矩阵。

### 5.1 P1 命令契约增补（归属 P1/01）

1. **新增领域/应用命令**：
   - **`CreateReplacementWork`**：当既有 Work 处于 `SealedReadOnly` 时，允许授权用户基于原 Work 目标描述创建全新替代 Work；新 Work 获得独立身份与干净执行起点，记录只读来源引用 `replacedSealedWorkId`，**严禁**继承原损坏 Work 的未结算动作、租约或外部副作用状态。
   - **`RebindProjectDirectory`**：当既有 Project 的资源来源为 `LegacyUnknown`（处于默认只读态）时，允许本地授权用户选定经过宿主机路径校验的真实目录，为该 Project 及其根 Workspace 生成新的 `ResourceBoundary` 修订与审计记录；历史 Work 与既有审计保持只读可查，新绑定生效前不自动放开写入或命令执行。
   - **`SetWorkspacePermissionMode`**：显式切换 Workspace 的持久化审批模式 `permissionMode: "Plan" | "Ask" | "Bypass"`；命令执行时必须验证新模式不超过其 Parent Workspace 当前有效权限上限（`effectiveMode <= parentEffectiveCeiling`），且若存在用户显式撤权锁，Parent 不得代为提升或恢复。
   - **`ResolveOutcomeUnknownAction`**：对处于 `OutcomeUnknown` 挂起态的 `shell` 或非纯只读工具动作执行人工显式裁决（`disposition: "MarkCompleted" | "Abandon" | "ReExecute"`），记录操作者、原因与时间戳，解除阻塞前严禁自动重放。
2. **拒止与连续性护栏（`DomainError` / `CommandRejection`）**：
   - 对 `SealedReadOnly` 状态的 Work 发起执行、继续、工具调用或恢复外部副作用命令时，应用层必须 fail-closed 拒绝（`work/sealed-read-only`）。
   - 对未完成有效目录绑定的 `LegacyUnknown` Project 发起写入或命令执行类任务时，必须 fail-closed 拒绝（`project/directory-rebind-required`）。
   - `SetWorkspacePermissionMode` 与 Workspace 记住规则仅调控 Axis 2 审批策略，始终从属于既有 `DecideSandboxPolicy` 与 OS 沙箱边界。

### 5.2 P1 端口契约增补（归属 P1/02）

1. **Repository / Store 端口增补**：
   - `WorkRepository` 支持持久化读取与写入 `sealedReadOnly` 封存元数据及 `replacedSealedWorkId` 溯源引用，并在写入/派发路径强制校验非封存态不变量。
   - `ProjectRepository` / `WorkspaceRepository` 支持 `RebindProjectDirectory` 事务性追加新资源边界修订（保留历史只读记录不变）以及读取当前有效绑定状态。
   - `WorkspaceAuthorityStore` / `PermissionRuleStore` 支持持久化读写 Workspace `permissionMode`（默认 `Ask`）、Parent 上限校验所需快照以及 Workspace 级记住命令规则（支持单条撤销与清空）。
   - `ReleaseLineageStore` 提供读取与初始化 `arbor_release_lineage`（记录公开基线版本与最终 Schema 编号）的只读/迁移门禁接口。

### 5.3 P1 SQLite Schema 与升级基线修订（归属 P1/04）

1. **`v1.0.0` 唯一公开升级起点与 `arbor_release_lineage`**：
   - 明确修订原“runtime stays schema56 / preserved user databases remain outside supported upgrade claim”临时约束：在 `v1.0.0` 正式版落地其最终公开基线 Schema（基于 Schema 57 追加本节所需的稳定列/表，并在同一发布 commit 锁定迁移序号、签名、测试夹具与离线升级器），并写入 `arbor_release_lineage` 元数据表标明该库属于 `v1.0.0+` 公开用户谱系。
   - 对于此前从未公开发布的内部开发期 Schema（如一次性测试库 `36–38`、`44–56` 且缺乏有效公开谱系），继续拒绝自动迁移并输出清晰诊断错误；对于具备有效 `v1.0.0+` 谱系的公开用户库，支持后续版本自动备份后前向迁移。
2. **核心增量 DDL 契约**：
   - `works` 表（或关联 1:1 不可变封存表）新增 `sealed_reason_code`、`sealed_at`、`replaced_sealed_work_id` 等封存元数据列/约束，支持 `SealedReadOnly` 只读封存态及替代 Work 溯源而不篡改既有事件日志。
   - `workspaces` 表新增持久化 `permission_mode TEXT NOT NULL DEFAULT 'Ask' CHECK (permission_mode IN ('Plan', 'Ask', 'Bypass'))`。
   - 新增 `workspace_permission_rules` 表（按 `workspace_id`、`rule_id`、规范化命令/动作模式指纹、授权范围、创建时间与撤销时间索引），用于保存 `Ask` 模式下“本 Workspace 记住此类操作”的确定性规则。
   - `projects` 与资源边界修订表支持从 `LegacyUnknown` 经 `RebindProjectDirectory` 追加新授权修订版本，旧修订及其关联 Work 保持不可变只读审计。

### 5.4 P1 迁移与故障恢复矩阵增补（归属 P1/06）

1. **`v1.0.0+` 启动与 `arbor upgrade` 迁移恢复矩阵**：
   - **Pre-migration Backup**：检测到较低公开版本用户库时，在获得单写者租约后、执行任何 DDL 前，必须对 SQLite 主库（含 WAL 检查点合入后的一致性快照）与 `${ARBOR_DATA_DIR}/.blobs` 完整备份至 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/`，生成每文件 SHA-256 清单并校验通过。
   - **Failure / Verification Abort（无损中止）**：迁移 SQL 执行失败、约束检查失败、谱系不匹配或升级后完整性校验失败时，严禁覆盖原数据库或伪造成功，必须完整保留原数据库与刚生成的备份目录，阻断守护进程进入就绪态，向 CLI 与 Web 诊断面暴露结构化恢复错误码与回滚路径。

## 6. P4 工具、权限审批、沙箱、持久对账与 Blob 契约（归属 P4/*）

### 6.0 P4 合同索引增补（归属 P4/00）

本补充将 `v1.0.0` 工具、权限、沙箱与存储收敛条款（`B1`–`B3`、`B5`）索引至 P4 子合同：
- `P4/01`、`P4/02`、`P4/06`：限定自动重试范围并强制 `OutcomeUnknown` 非只读/外发动作零后台重放；
- `P4/03`：建立 Workspace `Plan / Ask / Bypass` 3 档权限模式与 `shell` 外发拦截规则；
- `P4/04`：更新 Linux 沙箱私有 `AF_UNIX`、Network V2（IPv4/IPv6、`:80`、上游代理、Git HTTPS 凭据）、预览网关、单上下文动态恢复与 `KP-017` 独立验证器副本；
- `P4/07`：禁止 `/tmp/arbor-blobs` 与 `/tmp` 生产依赖；
- `P4/08`：将内置工具面由 4 个扩展至 `v1.0.0` 完整 12 工具。

### 6.1 P4 工具重试语义与流水线对账（归属 P4/01, P4/02, P4/06）

1. **自动退避重试的封闭边界（`Q-014`）**：
   - 运行时自动退避重试仅允许用于两类确定无外部写副作用的场景：
     1. 模型 Provider 请求在尚未触发任何外部工具落地前的首包/流式瞬时网络错误或 `429`；
     2. 明确标记 `sideEffectSemantics: ReadOnly` 的内置联网只读工具（`fetch@1`、`websearch@1`）网络超时或瞬时连接错误。
2. **`OutcomeUnknown` 严格禁止自动重放**：
   - 任何 `shell@3` 命令或可能产生本地写入/外部副作用的工具在执行途中因进程崩溃、宿主机断网或执行超时进入 `OutcomeUnknown` 时，**无论当前 Workspace 处于 `Ask` 还是 `Bypass` 权限档位**，Tool Runtime 与恢复管道均**严禁**在后台静默自动重放该动作。
   - 引擎必须将该调用持久化为待对账阻塞事实（`Reconcilable` 挂起状态），生成用户可见 Attention，并等待人工核实外部真实状态后经 `ResolveOutcomeUnknownAction` 显式标记已完成、放弃或重新执行。

### 6.2 P4 双轴权限、3 档模式与 Shell 风险分类（归属 P4/03）

1. **Axis 2：Workspace 3 档持久权限模式（`Plan | Ask | Bypass`）**：
   - **`Plan`（只读规划档）**：仅允许只读文件工具（`read@2`、`list@2`、`glob@1`、`grep@1`）与只读联网工具（公开 `fetch@1`、已配置 `websearch@1`）；拒绝一切文件写/删/改（`write@1`、`edit@1`、`patch@2`、`delete@1`、`move@1`）与 `shell@3` 执行。
   - **`Ask`（默认推荐档）**：自动放行当前 Workspace `ResourceBoundary` 内的文件增删改工具、公开只读 `fetch@1`、已配置 `websearch@1`，以及经 `shell-risk-classifier` 判定为常规本地读取/构建/测试的 `shell@3` 命令；凡识别为向外写副作用（如 `git push`、包发布 `npm/pnpm/yarn/cargo/twine/gem publish`、`gh pr create/merge`、`scp/rsync`、含写方法或上传标志的 `curl/wget` 等）或跨边界高危操作，自动挂起进入 `ask` 审批（支持“仅批准本次”或“本 Workspace 记住同类规则”）。
   - **`Bypass`（沙箱内免弹窗全自治档）**：在当前 Workspace 的 Linux `bwrap` 物理沙箱边界内跳过常规工具与命令审批弹窗；**绝不**放宽或禁用 Axis 1 OS 沙箱、**绝不**跳过独立验证（Independent Verification）、**绝不**跳过 `AcceptWorkOutcome`、且**绝不**解除 `OutcomeUnknown` 禁止自动重放约束。
2. **层级约束与权限解耦（`Q-015`）**：
   - Child Workspace 有效权限模式不得高于其 Parent 当前上限；用户显式撤权后 Parent 不得代为重新授予。
   - `fetch@1`/`websearch@1` 的网络读取权限与 `shell@3` 的外发写入权限严格解耦：允许读取某外部域名绝不隐式授权 `shell@3` 向该域名免审推送、发布或上传任何内容；不以重型内容 DLP 承诺替代清晰的行为审批边界。

### 6.3 P4 Linux 沙箱、Network V2 补强、预览网关与 KP-017（归属 P4/04）

1. **沙箱内通信与挂载校验修订（B2）**：
   - 在共享只读挂载验证阶段严格拦截并禁止宿主机 `S_IFSOCK` 节点进入沙箱可见目录；同时结合 `--unshare-net`（隔离抽象命名空间 socket）与私有 tmpfs `/tmp`、`/run`，更新 `libseccomp` 过滤器放行沙箱进程自身在其私有受控目录内创建和连接路径型 `AF_UNIX` domain socket，以保障本地测试运行器与构建工具正常 IPC。
2. **Network V2 公网出站与 Git 凭据扩展（B2）**：
   - 扩展 `network-proxy-broker-v2` 在保留防跨工作区串扰与端到端 TLS 原则的前提下支持：
     - **IPv4 与 IPv6 公网 HTTPS（`:443`）**（每次连接重新解析全部 A/AAAA 并校验特殊/私网地址 deny-set，按已验证数值 IP 拨号）；
     - **公开软件源与镜像所需的 HTTP `:80`** 下载；
     - 宿主受信 broker 层接入用户配置的**上游 HTTP/HTTPS 代理**（上游代理凭据绝不暴露给沙箱内子进程，且禁止借代理探测宿主机任意端口）；
     - **按 Project 显式配置的受控 HTTPS Git 凭据辅助注入**（`GIT_ASKPASS` / helper，限定域名与用途，绝不向沙箱透传宿主机 `$HOME`、`~/.ssh`、SSH Agent 或全局凭据库）。
   - 原始 Git SSH（`:22`）及宿主机/公司内网服务按项目白名单穿透明确延后至 `v1.1`。
3. **受控本机开发预览网关（`Q-012` 用户侧）**：
   - 闭合 `2026-11-15` 遗留的预览未闭合项：当授权用户在工作台显式开启当前 Workspace 的指定内部服务端口时，宿主预览网关仅将其单向代理至 `127.0.0.1` 上与 Arbor 控制面端口隔离的独立 Origin（绝不绑定 `0.0.0.0`），转发 HTTP 与前端 HMR WebSocket，不转发 Arbor 控制面凭据，并在任务停止、Workspace 撤权或守护进程退出时立即销毁映射。
4. **环境默认模式解锁与 `KP-017` 独立验证器闭环（B5）**：
   - 合格 Linux 环境生产默认启用 `NativeOsSupportedOnly` + `WorkspaceWrite × Enabled`；移除首次保存配置将 `"Disabled"` 永久写死的行为，仅当配置显式设定 `overrideMode: "Disabled"` 或环境不合格时停用，且支持 `/api/v1/environment/recheck` 动态恢复。
   - 独立验证器 `verificationRuntimeDirectory` 迁至 `${ARBOR_DATA_DIR}/verification-runs`（严禁使用 `/tmp`）；删除验证环境准备路径的静默吞异常逻辑（显式持久化阻塞原因与审计）；对包含活跃 Child 排除目录的 Parent Workspace 执行排除感知的分段快照拷贝。

### 6.4 P4 Blob 存储与路径收敛（归属 P4/07）

1. **禁止 `/tmp` 持久与临时生产依赖（`KP-019`、`B1`）**：
   - `BlobStorePort` 在生产组合根中必须绑定至单一运行时上下文派生的 `${ARBOR_BLOB_DIR}`（默认 `${ARBOR_DATA_DIR}/.blobs`），严禁使用 `/tmp/arbor-blobs` 或任何 `/tmp` 兼容回退路径。
   - 新增缺失 Blob 完整性扫描与定向恢复诊断支撑：能够识别缺失或摘要不匹配的 Blob 引用，避免静默返回空内容或掩盖数据损坏。

### 6.5 P4 首发 12 内置工具全集契约（归属 P4/08）

在完整保留 `read@2`、`list@2`、`patch@2`、`shell@3`（含既有历史版本编码兼容）语义的基础上，正式将 `v1.0.0` 生产内置工具矩阵扩展为 **12 个受控工具**（全部共享一致的 `SandboxTarget` / `ResourceBoundary` 与写入所有权约束，并在 `v1.1+` 前明确排除 Agent 自动化外部浏览器与 `stdio`/远程 MCP）：

1. **核心 10 个本地编码工具**：
   - `read@2`（`ReadOnly`）：读取边界内常规文件，支持 `offset`/`limit`。
   - `write@1`（`Idempotent`）：在已获写入所有权的路径原子创建或覆写文件（拒绝路径穿越与符号链接逃逸）。
   - `edit@1`（`Idempotent`）：局部精确字符串/代码块替换（要求 `oldString` 唯一匹配或显式声明 `replaceAll: true`，原子临时文件替换并校验边界与符号链接）。
   - `patch@2`（`Idempotent`）：精确 unified diff 补丁应用。
   - `delete@1`（`Idempotent`）：删除边界内指定文件或空/受控目标，严格禁止删除 Workspace 根目录与 `.git` 保护目录。
   - `move@1`（`Idempotent`）：边界内移动/重命名，必须同时对源路径与目标路径执行写入所有权及符号链接逃逸校验。
   - `list@2`（`ReadOnly`）：目录列表，返回挂载相对路径。
   - `glob@1`（`ReadOnly`）：按模式检索边界内文件路径（受结果数量与忽略边界约束）。
   - `grep@1`（`ReadOnly`）：边界内文本/正则检索（受文件体积、匹配数与二进制跳过约束）。
   - `shell@3`（`Reconcilable`）：经 `SandboxProcessPort` 在受控 Workspace 沙箱内执行命令，受 Axis 1 物理边界与 Axis 2 3 档模式 + `shell-risk-classifier` 约束。
2. **2 个内置联网只读工具**：
   - `fetch@1`（`ReadOnly`）：在受信运行时执行无登录态公开 HTTPS/HTTP 只读抓取；每次重定向逐跳重新执行 DNS/IP/端口校验，阻断私网/回环/链路本地/宿主机与 `file://`，强制执行响应字节上限（2 MiB）、总耗时硬超时（30s）与上下文截断，并将正文标记为不可信外部资料。
   - `websearch@1`（`ReadOnly`）：使用用户自行配置的外部搜索服务 API Key（如 Tavily / Brave / 兼容搜索端点）执行搜索；发行包不内置共享付费密钥，未配置时向模型隐藏该工具；持久化记录搜索服务商、查询摘要与返回来源 URL，且返回 URL 在后续 `fetch@1` 中不获得任何校验豁免。

## 7. P5 生产组合根与单一运行时上下文契约（归属 P5/01）

1. **闭环 `KP-019`：生产组合根剥离测试替身**：
   - `apps/single-workspace` 生产依赖、`provider-registry.table.ts` 与默认模型目录彻底移除 `@arbor/provider-fake`、`@arbor/provider-testecho`、`TrustedLocalProcessPortLive` 及 `"model-fake"` 默认回退；测试替身仅允许存在于 `@arbor/testkit` 与测试专用组装入口，防止进入生产 `pnpm deploy --prod` 或发行包。
2. **单一运行时上下文强制绑定与模式解锁（B5）**：
   - 启动器（`start-user.mjs` / `start-local.mjs`）与组合根将 `ARBOR_DATA_DIR`、`ARBOR_DB`、`ARBOR_CONFIG`、`ARBOR_SANDBOX_AUTHORITY_DIR`、`ARBOR_BLOB_DIR` 作为同一运行时上下文联合派生并校验；当显式指定数据库或配置上下文时，`sandbox-authority-default` 与 `provider-config` 严禁静默回退至宿主机 `~/.local/share` 或 `./arbor.config.json`（缺失即 fail-closed 报错）。
   - 移除 `model-setup` 将 `"Disabled"` 永久写入 `arbor.config.json` 的缺陷；生产默认在环境合格时自动进入 `NativeOsSupportedOnly` + `WorkspaceWrite × Enabled`，支持 `/api/v1/environment/recheck` 动态恢复。
   - `BlobStorePort` 锚定 `${ARBOR_BLOB_DIR}`（严禁 `/tmp/arbor-blobs`），独立验证器临时目录锚定 `${ARBOR_DATA_DIR}/verification-runs`（闭环 `KP-017`）。
3. **Linux Network V2 资格测试项增量更新（B2）**：
   - 在既有 V2 资格测试集合基础上，补齐 `v1.0.0` 新增行为的真实受控验证用例：沙箱私有目录路径型 `AF_UNIX` 互通放行、共享只读挂载 `S_IFSOCK` 拦截、IPv4 与 IPv6 公网 `:443`、公开软件源 HTTP `:80`、宿主受信上游代理拨号、按项目 HTTPS Git 凭据注入（且 `$HOME/.ssh` 不可见），以及受控本机预览网关 HTTP + HMR WebSocket 生命周期与停止销毁验证。

## 8. P10 读模型、Attention 与表面操作传输契约（归属 P10/*）

### 8.1 P10 Attention 字典与只读封存/对账视图（归属 P10/02）

1. **消除对外 `AttentionSource` 内部工单代号**：
   - 将公开 `AttentionSource` 枚举字面量 `F18VerificationSignalReconciliation` 规范化为 `VerificationSignalReconciliation`（共享于 `@arbor/api-contracts` 与 `@arbor/projection-runtime`），并在 SQLite 历史行反序列化边界保留只读兼容映射（历史存储值 `F18VerificationSignalReconciliation` 读取时无损归一为 `VerificationSignalReconciliation`）。
2. **新增 `OutcomeUnknown` 与封存只读投影语义**：
   - 新增 `OutcomeUnknown` 动作对账 Attention（关联精确 `workId`、`executionId`、`invocationId` 与安全命令摘要），仅允许经 `ResolveOutcomeUnknownAction` 人工确认后解除，严禁后台自动清理或重放。
   - `WorkDetail` 与 `Project` 读模型支持投影 `sealedRecord?: SealedRecordInfo`（标识损坏历史 Work 的 `SealedReadOnly` 状态及替代 Work 引用，或 `LegacyUnknown` Project 的只读等待重绑状态）。

### 8.2 P10 审批去脱敏（KP-018）、预览与运维操作契约（归属 P10/05）

1. **安全可读的审批动作详情投影（闭环 `KP-018`）**：
   - 废止对 `PATH_NAME` 及所有非枚举字符串一律返回 `"[redacted]"` 的过度脱敏策略；针对本地已认证人类用户，引入 `ExecutableApprovalInspectionDto`：
     - 保留真实且受长度保护（`MAX_PREVIEW_CHARS`）的 `command`、`cwd`、文件路径、外发网络目标与风险分类标签；
     - 对内联密钥、Bearer Token、密码参数及声明为敏感的字段执行精确掩码；
     - 当动作参数 JSON 损坏或不可解析时，显式设置 `inspectable: false` 并阻断盲目批准。
2. **增量用户操作与表面投影**：
   - 在人类认证操作表面增加：`SetWorkspacePermissionMode`（含可选 Workspace 记住规则撤销）、`ResolveOutcomeUnknownAction`、`CreateReplacementWork`、`RebindProjectDirectory`、`WorkDiff`（文件变更状态树与结构化 Unified Diff），以及 `SealedRecordInfo` 只读投影。
   - **正式撤销 `2026-11-15` P10/05 L656 `"No service/preview API is introduced"` 临时限制**：授权暴露 `/api/v1/preview/*` 状态查询、指定内部端口预览开启与显式停止接口，严格限定于宿主 `127.0.0.1` 隔离 Origin，不向浏览器泄露沙箱或模型密钥。

## 9. P12 宿主服务、解析器、工具目录、安全与交付验收（归属 P12/*）

### 9.0 P12 合同索引增补（归属 P12/00）

本补充将 `v1.0.0` 后端产品决策 `B1`–`B6` 索引至 `P12` 子合同：`01`（`GAP-TOOL-01` 与扩展边界）、`02`（新增命令纯解析器）、`04`（零默认遥测）、`05`（`v1.0.0` 自动备份与升级基线）、`07`（工具目录运行时过滤）、`10`（`/api/v1/*` 表面、热管理与 CLI 交付）、`12`（4 原生 Provider 与 12 工具）、`13`（Network V2.1 与权限安全规则）、`14`（双架构发行与全量验收）。

### 9.1 P12 插件与动态自定义工具边界（归属 P12/01 & P12/07）

1. **闭环 `GAP-TOOL-01`（模型可见即完整可执行闭环）**：
   - 保持 `model-context !-> tool-runtime` 包边界与 `ProjectToolRegistry` 端口契约不变；在 `v1.0.0` 生产 `ToolCatalogPortLive` 中关闭尚未接通执行期持久化授权存储的动态自定义项目工具向模型的暴露（`visibleRefs()` 仅暴露具备完整授权与可执行器的内置 12 工具集，消除“模型可见但执行必拒”断层）。
   - 当用户尚未配置 `websearch` 搜索服务 API Key 时，`ToolCatalogPortLive.visibleRefs()` 自动隐藏 `websearch@1`；用户配置生效后动态开放可见。
   - 明确记录 Agent 自动化外部浏览器（`Q-012`）与本机 `stdio` / 远程 HTTP/SSE/WS MCP（`Q-013`）统一延后至 `v1.1` 完成等效沙箱隔离与动态权限模型后再开放。

### 9.2 P12 纯解析器扩展（归属 P12/02）

保持 `AuthorityResolver` 纯无副作用边界（`R = never`）：
- **`SetWorkspacePermissionMode`**：校验目标模式 `Plan | Ask | Bypass` 不超出 Parent Workspace 当前有效权限上限，且不存在用户显式撤权锁；任何越权请求返回确定性拒绝。
- **`ResolveOutcomeUnknownAction`**：校验当前动作确实处于未结算 `OutcomeUnknown` 状态及调用主体合法性，禁止重放已终结或非本 Work/Workspace 归属的动作。
- **`CreateReplacementWork` / `RebindProjectDirectory`**：校验目标 Work 确为 `SealedReadOnly`（或目标 Project 确为 `LegacyUnknown`），由本地授权人类主体发起，并生成独立审计修订。

### 9.3 P12 可观测性与零默认遥测边界（归属 P12/04）

- `v1.0.0` 默认严格执行**零后台遥测、零静默上报、零后台定时联网版本轮询**（`Q-005`）；全部健康、用量与诊断信息均保存在本地受控数据目录并仅按需向本地已认证会话展示，外部模型/搜索调用数据流向须在设置面板明确告知用户。

### 9.4 P12 存储耐久与自动备份契约（归属 P12/05）

1. **`v1.0.0` 升级基线与自动一致性备份**：
   - 以 `v1.0.0` 最终 SQLite Schema（`arbor_release_lineage` 标记）作为公开用户数据库的唯一升级起点。
   - 守护进程启动检测到较低公开版本用户库或运行 `arbor upgrade` 时，必须在执行迁移前于 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/` 创建一致性快照（SQLite 主库 + `.blobs` 目录 + 每文件 SHA-256 校验清单）。
   - 默认自动备份保留策略：**最近 5 份且不超过 30 天**，超期自动备份按 FIFO 清理；用户手动触发的命名备份永不纳入自动轮转删除。
   - 迁移执行或完整性校验失败时无损中止：保留原数据库与备份目录完整不动，阻断守护进程就绪状态并暴露恢复指引。

### 9.5 P12 传输壳、设置热管理、CLI 运维与打包交付（归属 P12/10）

1. **解除首启配置锁死，升级为 `/api/v1/settings/*` 常态化管理（B4）**：
   - **正式撤销 L275 `"it is first-run only. An existing configured provider rejects this route"` 对运行期配置变更的永久限制**（原 `/model-setup` 保留首启引导兼容，同时在本地认证后开放 `/api/v1/settings/*`）：
     - 支持 4 大原生协议族多模型部署的增删改查、默认部署切换、实时连通性/基础工具能力探测、`0600` 原子文件写入与 API Key 轮换（严格 `fsync` 目录，明文密钥永不回显至响应/日志/浏览器存储）；
     - 支持可选 `websearch` 服务商凭据配置、按 Project 显式配置的 HTTPS Git 凭据管理，以及外部服务数据流向摘要查询；变更后对后续新回合与新执行热生效。
2. **正式撤销 L416 无重绑限制并补齐 `/api/v1/*` 后端路由（B1–B6）**：
   - 撤销 `FT-DG-01` L416 `"No automatic Profile fallback, rebind, or browser free-path repair is provided"` 对 `LegacyUnknown` 历史 Project 的限制，通过认证保护的 `/api/v1/projects/:id/rebind` 支撑显式目录重绑。
   - 统一经本地认证与 Origin 边界暴露 `/api/v1/*` 表面：`/api/v1/environment/recheck`、`/api/v1/workspaces/:id/permission-mode`（及记住规则管理）、`/api/v1/works/:id/diff`、`/api/v1/works/:id/seal`、`/api/v1/works/:id/replacement`、`/api/v1/preview/*`（受控本机预览网关）、`/api/v1/maintenance/backups`、`/api/v1/maintenance/blobs`、`/api/v1/maintenance/version-check`（严格仅限用户显式手动点击触发，零后台轮询）。
3. **Linux 发行产物与双语运维 CLI（B6）**：
   - 官方产出 **Linux `x64` 与 `arm64` 自包含 `tar.gz` 发行包**（捆绑固定 Node 24 运行时、Web 静态产物与 MIT/第三方许可证，附带含版本、Commit SHA 与 SHA-256 的 `release-manifest.json`，零测试桩或源码泄露）及一键安装脚本 `install.sh`（自动识别架构、校验摘要并串联 `arbor install-environment` 完成 22 项沙箱资格初始化）。
   - 提供显式 CLI 命令 `arbor upgrade`（停机检查 → 自动 SQLite + `.blobs` 备份 → 新包 SHA-256 校验与切换 → 启动自动 Schema 迁移）及 `--lang` / `LANG` 双语（`zh-CN` / `en`）诊断输出。`.deb` / `.rpm` / `.AppImage` 与守护进程界面内热替换自更新延后至 `v1.1`。

### 9.6 P12 Provider 与工具矩阵（归属 P12/12）

- 生产级原生 Provider 适配器矩阵正式扩展为 `adapters/provider-openai`、`adapters/provider-openai-responses`、`adapters/provider-anthropic` 与 `adapters/provider-gemini`；`provider-fake`、`provider-testecho` 与 `TrustedLocalProcessPortLive` 严格限定于测试套件（`KP-019`），严禁作为生产缺省或回退。
- 生产内置工具矩阵对齐为 `P4/08` 定义的 12 个内置工具（10 本地 + `fetch@1` + 已配置时可见的 `websearch@1`），关闭未接通授权存储的动态自定义项目工具暴露（`GAP-TOOL-01`）。

### 9.7 P12 安全与性能规则演进（归属 P12/13）

1. **Network V2/V2.1 规则与控制字节演进（B2）**：
   - 在保留 V1 与历史 `2026-11-15` V2 编码只读可审计解码的前提下，为 `v1.0.0` 定义演进后的沙箱网络规则与控制字节（版本化 closed codec），正式放行：IPv4 + IPv6 已验证公网 `:443`、公开软件源 HTTP `:80`、沙箱私有目录路径型 `AF_UNIX` socket、宿主受信上游 HTTP/HTTPS 代理，以及按 Project 限域的 Git HTTPS 凭据通道（继续阻断共享挂载 `S_IFSOCK`、宿主机 `$HOME/.ssh`、私网/回环/链路本地与宿主机接口）。
   - 受控本机预览网关强制绑定 `127.0.0.1` 独立 Origin、禁止 `0.0.0.0`、剥离 Arbor 控制面认证头，并在停止/撤权/退出时强制关闭连接与监听。
2. **权限、外发防护与工具安全基线（B5）**：
   - 强制落实 `Plan / Ask / Bypass` 3 档状态机、`shell-risk-classifier` 外发写拦截、`fetch`/`websearch` 与 `shell` 权限解耦、`OutcomeUnknown` 非自动重放，以及 `KP-017`（受控数据目录临时副本）与 `KP-018`（掩码密钥同时保留真实 `command`/`cwd`/目标，畸形 JSON 禁批）。

### 9.8 P12 发布验收矩阵（归属 P12/14）

在既有验收故事基础上，补充 `v1.0.0` 完整发布验收判据（全部须在同一候选发布 commit 上实证）：
1. **双架构自包含安装与环境就绪**：`Linux x64` 与 `arm64` 自包含 `tar.gz` 在无全局 Node/pnpm 的干净环境下经 `install.sh` + `arbor install-environment` 开箱进入 `NativeOsSupportedOnly` + `WorkspaceWrite × Enabled` 就绪态，支持 `zh-CN` / `en` CLI。
2. **四大原生 Provider L3 实证**：4 个原生协议族分别至少 1 个旗舰真实模型在候选 commit 上通过 L1/L2/Conformance 与完整 L3 实证（若本地测试机缺少在线凭据须如实记录 `NOT_RUN` 并在候选发布环境补齐），生产包零 `provider-fake`/`provider-testecho` 残留。
3. **双 Workspace 联网、预览、权限与恢复**：两个 Workspace 各自独立联网（IPv4/IPv6/`:80`/私有 `AF_UNIX`）且互不串扰；`Ask` 下常规构建测试直通而 `git push` 等外发写被可读审批卡拦截；受控本机预览支持 HTTP 与 HMR WebSocket 且停止即关闭；`OutcomeUnknown` 崩溃/断网后不静默重放；独立验证器在 `${ARBOR_DATA_DIR}/verification-runs` 运行（含活跃 Child 排除项）并完成人工验收。
4. **升级备份与历史封存**：`v1.0.0 -> v1.0.1` 模拟升级自动备份 SQLite + `.blobs`、保留 5 份 / 30 天并能在迁移注入失败时无损保留原库；`SealedReadOnly`、`CreateReplacementWork` 与 `RebindProjectDirectory` 端到端闭环。

## 10. P16 原生 Provider 扩展矩阵与 Gate C 资格体系（归属 P16-provider-extension/*）

### 10.1 P16 协议家族与多部署管理修订（归属 P16/01）

为落实 `B4`（`KP-005`、`Q-004`、`KP-019`），对 `P16/01` 的 Gate A/B 临时范围限制执行以下精确增补：
1. **解除“不接入真实新 provider 家族”临时限制**：正式将生产 `ProtocolAdapterId` 与 `ProviderProtocolFamily` 矩阵确立为 4 个独立适配器：
   - `"provider-openai"`（`"openai-chat-completions-sse"`，兼容 OpenAI / DeepSeek / Qwen / OpenRouter 等兼容端点）；
   - `"provider-openai-responses"`（`"openai-responses"`，原生 Responses API）；
   - `"provider-anthropic"`（`"anthropic-messages"`，原生 Messages API）；
   - `"provider-gemini"`（`"gemini-generate-content"`，原生 Gemini API）。
2. **闭环 `KP-019`（移除生产 `provider-fake` 回退）**：撤销 `§4.1` 环境变量缺失回落 `provider-fake` 的表述；`"provider-fake"` / `"in-process-deterministic"` 与 `"provider-testecho"` 仅归属 `@arbor/testkit` 与离线测试套件，生产环境未配置真实模型部署时必须 fail-closed 返回 `model/configuration-required`。
3. **解除“单 deployment per process”限制与资格分级**：撤销 `§10.6` 单部署限制，支持运行期多 `ModelDeployment` 增删改查、默认部署切换、密钥轮换与跨回合热生效（保留 `INV-P16-1..10` 与单一 Composition Root 注册表约束）。在 `CapabilityQualification` 上补充输出 `qualificationStatus: "Verified" | "Experimental"`：命中官方发布 `qualified-models.manifest.json` 对应 L3 `bindingFingerprint` 标记为 `Verified`，仅通过实时连接检查的自定义/新模型标记为 `Experimental`（任何协议或 wire model 变更重算指纹）。

### 10.2 P16 一致性证明与热更新边界（归属 P16/02）

- 将 `E3` Conformance 套件与 `E5` 证明边界扩展至全部 4 个原生生产适配器（`provider-openai`、`provider-openai-responses`、`provider-anthropic`、`provider-gemini`），全面验证流式 SSE 解析、工具调用严格配对、截断 JSON/未知终止态 fail-closed（`ProtocolViolation`）、取消信号响应与无密钥凭证拒绝。
- 将 `provider-fake` / `provider-testecho` 明确归位为离线 Conformance 与测试夹具底座；解除 `§7`“不做多 deployment 切换”限制，确保多模型切换在下一轮 Turn/Execution 生效的同时不破坏 `ProviderPort` 单点构造（`E2`）与零自动发现（`INV-P16-3`）。

### 10.3 P16 Gate C 用量与推理续传语义（归属 P16/03）

- 正式授权 Gate C 推理续传与用量语义在 4 大原生生产适配器落地：
  - `CanonicalUsage` 完整采集 `reasoningTokens`（及 Anthropic `cacheRead`/`cacheCreation` 等可验证用量字段）；
  - `ReasoningRoundTripState` 与 `ProviderContinuation` 无损保存并回传 Anthropic `thinking`+`signature` / `redacted_thinking`、OpenAI Responses `reasoning` items，以及 Gemini `thought` / `thoughtSignature`；残缺或签名不完整块严格 fail-closed，不静默丢弃或篡改推理凭据。

### 10.4 P16 Gate C L1/L2/L3 资格与 Verified/Experimental 分级（归属 P16/04）

- 正式授权执行 Gate C 全量资格验证矩阵（覆盖 4 个原生生产适配器）：
  - **L1（纯协议编码/解码与错包 fail-closed）** 与 **L2（离线确定性 SSE / 工具往返 / 推理续传 / 中断恢复测试）** 作为每次 CI 必过门禁；
  - **L3（真实在线模型三轮稳定性与能力实证）**：每个协议族在候选发布 commit 上至少完成 1 个主力旗舰真实模型的完整 L3 实证并登记至 `qualified-models.manifest.json`（作为 `Verified` 标记与正式发布资格依据）；若本地测试环境未提供在线 API 凭据，必须如实记录为 `NOT_RUN (missing online API credentials locally)`，严禁伪造或以 fake/L2 结果替代 L3。
