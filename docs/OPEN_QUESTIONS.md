# 待项目负责人确认的问题（已全部定案归档）

更新日期：2026-12-01
状态：**`Q-001` 至 `Q-019` 及设计链 `v2.0` 架构收敛决策（`D1`–`D8`）已全部由项目负责人确认定案。**
完整定案与重构档案见：
- 设计链 v2.0 整体收敛决策：`docs/decisions/2026-12-01-design-v2-convergence.md`
- 后端定案：`docs/decisions/2026-11-29-v1-backend-product-decisions.md`
- 前端定案：`docs/decisions/2026-11-29-v1-frontend-product-decisions.md`

> 注意：下列问题均已完成**产品决策确认**，不代表对应的冻结设计增量修订包、生产代码实现或同 commit 发布资格验收已经完成；未完成的工程与门禁差距继续由 `docs/KNOWN_PROBLEMS.md` 跟踪。

## 已确认的核心产品前提

- Arbor 是开源项目（MIT），首发平台是 Linux（本机单用户 coding agent，须同时交付 `x64` 与 `arm64` 自包含发行物及官方一键安装/环境初始化脚本）。
- 首发必须包含文件操作、严格隔离进程执行、受控联网、构建、测试、受控开发预览、独立验证、停止和恢复等完整 coding agent 能力；不提供无隔离裸跑模式，也不将“仅对话”作为产品模式。
- 必须配置真实模型（未配置或连接检查失败时阻断任务启动），支持在工作台设置页常态化管理多协议模型与可选搜索服务凭据，严禁以 fake Provider 冒充产品能力。
- 产品界面（Web 工作台与 CLI 用户提示）在 `v1.0.0` 原生支持简体中文 / English 双语切换，严禁裸露内部枚举或工单代号。

---

## 已解决：Q-001 公开首发从哪个用户可见版本开始支持升级（2026-11-29）

首个公开发行版定为 **`v1.0.0`**，以 `v1.0.0` 的最终 SQLite Schema 建立公开用户数据库升级起点（未发布的开发期 Schema 不列入普通用户兼容承诺）。自 `v1.0.0` 起的后续版本在启动迁移或执行 `arbor upgrade` 前自动备份 SQLite 主库与 `.blobs`（默认保留最近 5 份且不超过 30 天），迁移失败时保留原库与备份、阻断启动并提供恢复指引。详见 `docs/decisions/2026-11-29-v1-backend-product-decisions.md` §一。

## 已解决：Q-002 损坏或无法证明归属的历史记录如何向用户呈现（2026-11-29）

保持 fail-closed，将相关 Work 标记为**只读封存态（Read-Only Sealed）**，完整保留原始记录与审计链路；界面提供一键“基于原目标新建替代任务”入口，严禁在损坏记录上继续执行任何外部副作用。详见前后端定案文档。

## 已解决：Q-003 旧 Project 无法证明最初资源来源时如何处理（2026-11-29）

旧 Project 默认设为**只读态**，不自动恢复旧资源权限；允许用户在界面中重新选择宿主机真实目录建立新绑定（旧历史与审计记录保持只读可查，后续新工作按新授权边界执行）。详见前后端定案文档。

## 已解决：Q-004 公开 Provider 支持矩阵的展示粒度（2026-11-29）

`v1.0.0` 完整提供 OpenAI Responses、OpenAI Chat Completions 兼容族（DeepSeek/Qwen/OpenRouter 等）、Anthropic Messages、Google Gemini 四大原生适配器，且每协议族至少完成 1 个主力模型的真实 L3 资格实证并标为 **“已验证 / Verified”**；对仅通过实时连接检查但不在官方 L3 清单内的自定义/新模型，显著标注 **“实验性 / Experimental”** 提示并在用户确认后允许使用。详见前后端定案文档 §一、§四。

## 已解决：Q-005 发布安装器是否提供自动更新（2026-11-29）

`v1.0.0` 不做守护进程后台静默下载替换与默认后台遥测；提供 CLI `arbor upgrade`（升级前自动停机备份）以及 Web 设置页内由用户手动点击触发的“检查更新”按钮与升级指引。详见前后端定案文档。

## 已解决：Q-006 开源许可证采用 MIT（2026-11-14）

负责人于 2026-11-14 明确选择 MIT，见 `docs/decisions/2026-11-14-mit-license.md`。发行打包须完整包含项目 MIT 许可证及捆绑运行时与第三方依赖许可证。

## 已解决：Q-007 首次模型配置流程（2026-11-14 确认，2026-11-29 扩展常态管理）

首次使用流程为：选择协议族并填写真实模型 → 连接检查成功后保存到本机私有凭据文件 → 自动重新加载进入工作台；同时在 `v1.0.0` 设置页补齐常态化多模型新增/切换与 API Key 轮换面板。见 `docs/decisions/2026-11-14-first-run-model-setup.md` 与 `docs/decisions/2026-11-29-v1-frontend-product-decisions.md` §一。

## 已解决：Q-008 首发必须严格隔离并支持联网（2026-11-14）

首发保持严格 OS 隔离且支持受控联网开发，不采用无隔离本机模式，也不以断网替代隔离。见 `docs/decisions/2026-11-14-strict-isolation-with-network.md` 与 `docs/decisions/2026-11-15-workspace-isolation-priority.md`。

## 已解决：Q-009 网络使用场景的具体支持范围（2026-11-29）

正式签批 `Linux Workspace Network V2` 方向：`v1.0.0` 支持同沙箱内 loopback TCP 与沙箱受控私有目录 Unix socket、公网 HTTPS（IPv4/IPv6 + 宿主受信层接入上游代理）与公开包源 HTTP `:80`、按项目配置受控 HTTPS Git 凭据（不透传宿主 `~/.ssh`），以及受控本机开发预览端口映射；原始 Git SSH（`:22`）与宿主机/公司内网服务白名单穿透明确延后至 `v1.1`。详见 `docs/decisions/2026-11-29-v1-backend-product-decisions.md` §二。

## 已解决：Q-010 首发内置工具范围（2026-11-29）

`v1.0.0` 正式交付本地核心 10 工具（`read`、`write`、`edit`、`patch`、`delete`、`move`、`list`、`glob`、`grep`、`shell`）+ 内置联网工具（公开只读 `fetch` 与可选自配 Key 的 `websearch`），并关闭未接通执行授权存储的动态自定义项目工具暴露（消除 `GAP-TOOL-01`）。详见后端定案 §三。

## 已解决：Q-011 首发是否提供实时网页搜索和网页读取（2026-11-29）

纳入 `v1.0.0`：内置无登录态公开 HTTPS/HTTP 只读 `fetch`（禁内网/宿主机/`file://`，逐跳重验目标）；内置可选 `websearch`（不捆绑共享密钥，由用户自行配置搜索服务 API Key 后启用，明示数据发往的服务商且结果 URL 不豁免后续抓取校验）。详见前后端定案文档。

## 已解决：Q-012 首发是否提供用户开发预览与 Agent 浏览器（2026-11-29）

拆分为两项独立决策：(1) **用户在自身浏览器查看项目本地开发预览纳入 `v1.0.0`**（提供指定沙箱端口到宿主机 `127.0.0.1` 独立隔离 Origin 的单向映射，支持 HTTP 与 HMR WebSocket，随任务停止自动回收）；(2) **供 Agent 自主操纵外部网站的自动化浏览器延后至 `v1.1+`**。详见前后端定案文档。

## 已解决：Q-013 首发是否支持 MCP 或其他远程扩展（2026-11-29）

`v1.0.0` 暂不提供本机 `stdio` MCP 与远程 HTTP/SSE/WebSocket MCP 扩展，统一延后至 `v1.1` 完成同等沙箱隔离与动态工具清单权限模型后再开放。详见后端定案 §三。

## 已解决：Q-014 网络失败或停止后，哪些请求允许自动重试（2026-11-29）

底层自动退避重试严格限定于模型瞬断/429（无外部副作用前）与纯只读内置工具（`fetch`、`websearch`）超时；任何 `shell` 或可能包含外部写副作用的操作一旦进入 `OutcomeUnknown`，即便在 `Bypass` 档位下也严禁引擎静默自动重放，一律挂起产生 Attention 由人工确认下一步。详见后端定案 §五。

## 已解决：Q-015 项目内容外发控制与工作区权限分级（2026-11-29）

不做重型内容防泄漏（DLP）承诺；采用 **“OS 物理沙箱硬边界 × Workspace 3 档可切换审批模式（`Plan` 只读 / `Ask` 默认常规直通+敏感与外发询问 / `Bypass` 沙箱内免弹窗自治）”**，并将 `fetch`/`websearch` 读取权限与 `shell` 外发写权限严格解耦，界面集中公示已启用外部服务，任务流内联展示透明可读审批卡（支持“本工作区记住此类操作”）。详见前后端定案文档。

## 已解决：Q-016 工作区执行授权是否跨任务和重启持续有效（2026-11-16 / 2026-11-20）

工作区授权跨任务与重启持续有效；合格 Linux 环境安装后，Workspace 初始化通过 `SystemInitialization` 自动建立当前边界内的 `WorkspaceWrite × Enabled` 基线。见 `docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md` 与 `docs/decisions/2026-11-20-workspace-default-execution-capability.md`。

## 已解决：Q-017 Parent 是否可以在已有权限内给 Child 分配能力（2026-11-16）

Parent 可在自身当前权限上限内明确分配给直接 Child，超出上限时向用户升级。见 `docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`。

## 已解决：Q-018 用户撤销 Child 权限后，Parent 能否再次授予（2026-11-16）

用户撤销决定仅能由用户显式重新授权解除，Parent 不能自行恢复或重新授予。见 `docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`。

## 已解决：Q-019 独立验证运行命令的项目环境（2026-11-16）

采用受控用户数据目录下的沙箱临时副本方案（包含获准未提交改动，不修改原工作区成果，网络不超出当前工作区授权，结束即清理临时副本并保留验证证据）。见 `docs/decisions/2026-11-16-independent-verification-command-environment.md`。

---

## 待人工治理裁决的 Design Gaps（v2.0 设计链一致性核对）

> 依据 `AGENTS.md` 设计治理规则，`docs/design/**` 属人工治理真相源，编码与收敛分支不得静默修改冻结设计链。以下在 v2.0 设计链核对中发现的规范冲突记录为正式 Design Gap，待人工治理者裁决并下发落地包：

### Design Gap R1-01：`DeliverableId` 前缀（`dlv_` vs `del_`）与活跃内部 ID 集合

- **证据**：`docs/design/03-detailed-implementation-design.md` §2.1:69 写明 `DeliverableId（dlv_）`、`ApprovalId（apr_）`、`RuleId（rul_）`，而生产代码 `packages/domain/src/ids.ts:26` 与已持久化记录使用 `del_`（且部分测试混用 `eap_` 与 `apr_`）；同时 `03` §2.1 未列出活跃内部 ID（`MessageId`、`ProviderTurnId`、`ToolInvocationId`、`EventId`、`EvidenceId`、`ArtifactId`、`DecisionId`）。
- **待裁决项**：明确裁决 `dlv_` vs `del_`（建议冻结设计对齐 `del_` 以避免破坏既有持久化 ID 兼容性，或显式安排 ID 迁移方案），并在 `03` §2.1 补齐活跃内部 ID 与 `ApprovalId`/`RuleId` 定义。

### Design Gap R1-02：自动备份清单文件名（`backup-manifest.json` vs `backup.json`）

- **证据**：`docs/design/03-detailed-implementation-design.md` §7.2:256 规定自动备份写入 `backup-manifest.json`，而运维文档 `docs/guides/BACKUP_RESTORE.md:19` 与生产代码 `apps/single-workspace/src/maintenance/backup-manager.ts` 统一使用 `backup.json`。
- **待裁决项**：明确裁决统一单一清单文件名（建议 `03` §7.2 对齐 `backup.json`，或协同迁移 `backup-manager.ts` 与 `docs/guides/BACKUP_RESTORE.md`）。
