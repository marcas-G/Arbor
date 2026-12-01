# 决策：Arbor 设计链 v2.0 整体收敛与重构（消除补丁堆叠、矛盾、模糊定义与低性价比设计）

日期：2026-12-01
决策状态：ACCEPTED
决策人：项目负责人（marcas-G）
基线分支：`origin/master@3fb3213f`（工作分支：`docs/design-v2-convergence`）
适用范围：`docs/design/00-problem-goals.md`（v2.0）、`docs/design/01-scenarios.md`（v2.0）、`docs/design/02-system-design.md`（v2.0）、`docs/design/03-detailed-implementation-design.md`（v2.0）、`docs/design/implementation/**` 及配套维护态文档

---

## 一、背景与审计结论

在 `v1.0.0` 代码主线（SQLite Schema 59、12 内置工具、4 原生 Provider、双轴权限与 `/api/v1/*` 表面）落地后，对全量设计文档链（`00`–`03`、`MAC`、`P1`–`P17` 共 110+ 份文档）与实际源码进行交叉审计，确认存在四大结构性问题：

1. **补丁堆叠导致正文腐化**：`01`–`03` 及 `P1`–`P17` 长期采用“禁止修改旧正文、仅在首尾追加带 SHA-256 的 Supplement”维护，导致 `03-detailed-implementation-design.md` 膨胀至 8,750+ 行，已被废弃的模型（`ExecutionFocus=Coordination`、`QueryCompleted`、`Memory` 聚合、`Specialist`、`VerificationRuntime`、Windows `ReadOnly × Disabled`、DNS64/Pref64 TLS MITM、逐次人工 `DecideSandboxPolicy`、3/4 工具集）仍以规范语气保留在正文中与尾部补丁正面冲突。
2. **核心语义矛盾与代码断层**：
   - 场景 `S1.4.1` 要求根对话（`RootConversation`）先调研代码再立项，而 `CRAC-2` / `P17/04` 与 `turn-profile.ts` 禁止根对话使用任何只读文件/联网工具；`ConversationOnly` 空边界与非空所有权不变量死锁；
   - 五套权限/沙箱/审批模型叠床架屋，`assign_work` 默认人工弹窗违背低层自治，`fetch`/`websearch` 因规避硬编码 `fs:read` 检查设置空 `capabilityMetadata: []` 脱离工作区网络约束，未接通授权存储的动态项目工具仍在 `ToolCatalogPortLive` 暴露（`GAP-TOOL-01`）；
   - 父子工作区共享同一物理目录做 `allow minus exclusions` 反链挖空，既无法隔离 `shell` 跨目录写入与权限借道提升，又无法修改根配置文件且锁死在 1 层深度；
   - 独立验证器（`Verifier`）在 `turn-profile.ts` 中意外获得全套写文件工具；`shell@3` 在 `P4/08` 补丁中误写为 `Reconcilable` 且结果 Schema 与 `shell.ts` 实现不一致；
   - Provider/环境故障后的 `Readmission Hold` 强制通过递增 `WorkRevision` 的 `SteerWork` 解锁，导致已完成验证与交付物作废。
3. **定义模糊与状态泄漏**：`spawn_agent` 读写与并发边界悬空；异步完成管道泄漏出无业务含义的 `Accepted-but-Open` 状态与未定义的 `Project milestone`；`Verification = UNKNOWN` 后调度落点未定义；`/commands` 与 `/api/v1/*` 双轨 HTTP 职责未界定。
4. **高成本低性价比过度设计**：单机单进程 SQLite 应用照搬分布式 Worker 化身代际 Fencing 与远程 Worker RPC；每处边缘故障单造一套专属表/触发器/旁路库；AH19 首检前“64 行硬截断且过滤不回填”人为造成短期失忆；同工作区挑待办任务专门跑一轮 LLM `DecisionEpisode`；P11 外部保存文件触发实时冲击分析自动建新 Work；Linux 单平台产品长期背负 8,300+ 行 Windows 沙箱与三代旧网络代理契约。

---

## 二、项目负责人拍板确认的八项重构决策（D1–D8）

### D1. 文档治理方式与主线基线
- 废止“只追加尾部补丁、保留已作废正文”的做法，基于最新 `origin/master` 在独立分支上将 `00`–`03` **原地归并重写为干净、无内部矛盾的 `v2.0` 单一当前真相**；历史演进归档于 `docs/decisions/**`、`docs/proposals/**` 与 Git 历史，同步更新 `scripts/governance/check-design-chain.mjs` 与维护态文档。

### D2. 根对话只读探索与移除 `ConversationOnly`
- 允许 `RootConversation` 直接调用受工作区边界与网络开关约束的**只读探索工具**（`read@2`、`list@2`、`glob@1`、`grep@1`、`fetch@1`、已配置时的 `websearch@1`）完成代码调研、架构梳理与技术问答；仅当需要修改文件、执行 `shell` 或开展阶段性可交付工作时才创建 `Work`。
- 彻底移除 `ConversationOnly` 空资源边界产品模式（`Project` 必须绑定宿主机真实目录；历史 `LegacyUnknown` 项目保持只读直至 `RebindProjectDirectory`）。

### D3. “责任单元 × 权限边界 × 隔离环境”三合一协作模型
- **临时子代理（`spawn_agent`）强制只读**：`spawn_agent` 无独立长期责任与独立授权账本，仅允许在当前工作区快照上执行只读工具并行调查/审查，严禁写文件或运行 `shell`。
- **子工作区（`Child Workspace`）物理环境隔离**：淘汰父子共用同一宿主目录的 `allow minus exclusions` 前缀反链挖空模型。每个 `Child Workspace` 运行在受控数据目录下的**独立隔离文件系统根**（Git 仓库采用独立受管 `git worktree`，非 Git 目录采用受控快照副本）与独立 `bwrap` 沙箱中；支持多层递归拆分，每层有效权限上限严格满足 `effectiveCeiling <= parentEffectiveCeiling`（用户显式撤权锁仅用户可解除）。
- **变更集显式交付与验收合并**：子工作区的 `Deliverable` 精确绑定其隔离环境产生的不可变变更集（`baseSnapshot → headSnapshot + changedPaths[]`）；经子工作区独立验证 `PASS`、运行时校验变更路径未越出责任范围（越界变更须显式升级治理批准）并由父工作区验收（`accept_result`）后，方可合入父工作区；撤权、拒绝或废弃子工作区时直接回收隔离目录，零污染父目录。

### D4. 权限与审批体系双轴两层收敛
- 淘汰五套机制叠床架屋，统一收敛为清晰的**双轴两层模型**：
  - **轴 1（物理沙箱与能力硬上限）**：Workspace 级 Linux `bwrap` 隔离边界（`WorkspaceWrite | ReadOnly`）× 网络开关（`Enabled | Disabled`）。为 `fetch@1` 与 `websearch@1` 显式绑定只读网络能力（`net:read`），使其受工作区网络停用/撤权约束；彻底关闭未接通持久化授权存储的动态自定义项目工具向模型的暴露（闭环 `GAP-TOOL-01`）。
  - **轴 2（工作区行为审批模式）**：Workspace 持久维护 `Plan | Ask（默认）| Bypass` + `workspace_permission_rules` 记住规则。取消常规内部控制动作（如 `assign_work`）的默认人类弹窗审批，淘汰旧逐次人工 `DecideSandboxPolicy` 候选决策流。

### D5. 独立验证（Verification）与验收完成闭环简化
- **Verifier 严禁篡改待检源码**：独立验证器在临时副本沙箱中仅暴露**只读文件/检索工具 + 受控测试 `shell`**，严禁暴露 `write`/`edit`/`patch`/`delete`/`move`。
- **消除 `Accepted-but-Open` 悬空态**：Root Work 由人类最终验收，Child Work 由直接 Parent 验收；`AcceptWorkOutcome` 在验证 `PASS` 与版本绑定通过后**同事务原子将 `Work` 置为 `Completed`**，不再暴露异步中间态，也不设未定义的 `Project milestone` 自审豁免。
- **分级验证与孤儿自愈**：支持按任务风险/规模分级配置验证（轻量确定性检查 vs 完整多轮独立 Agentic Verifier）；Verifier 因进程重启或瞬断沦为孤儿时支持自动安全重跑；`UNKNOWN` 结论确定性升级至 Parent 或人类产生待裁决 Attention。

### D6. 原位故障恢复、自然语言纠偏与 `shell@3` 口径对齐
- **不升版本号的原位恢复（`RetryWorkExecution`）**：Provider 欠费/断网/限流或沙箱环境修复后，支持在**保持同一 `(WorkId, WorkRevision)` 不变**的前提下解除 `Readmission Hold` 并恢复执行，保留该版本既有进度、交付物与验证成果。
- **自然语言增量纠偏**：支持用户通过自然语言提交补充要求并由系统结构化更新 `Work` 契约，无需手填 5 大框全量替换表单；不改变验收标准的普通提示（`DirectionGuidance`）不作废已在进行或已通过的验证。
- **`shell@3` 契约统一**：统一定义 `shell@3` 为 `NonIdempotent`，执行中断进入 `OutcomeUnknown` 时（含 `Bypass` 档）严禁后台自动重放，一律挂起交人工经 `ResolveOutcomeUnknownAction` 裁决；对齐 `shell@3` 输出 Schema（包含受限内联 `stdout`/`stderr` 与大输出 Blob 引用）。

### D7. 低性价比包袱与历史残留全面裁剪
1. **修复 AH19 短期失忆**：废除首次压缩前“只取最近 64 行且过滤不回填”规则，改为按实际模型 Token 预算窗口完整保留近期交互历史直至触发摘要压缩。
2. **清理废弃领域概念**：从当前规范中彻底移除自由晋升 `Memory` 聚合、`Specialist`、`Coordination`、`VerificationRuntime`，统一使用确定性只读视图 `WorkspaceKnowledgeView`。
3. **聚焦 Linux 生产栈**：从 `v1.0.0` 规范正文中剥离 Windows AppContainer 沙箱与 V0/V1 旧网络代理（DNS64/Pref64/TLS MITM），聚焦 Linux `bwrap` + Workspace Network V2。
4. **简化调度与外部变更检测**：同工作区多待办 `Pending Work` 采用确定性优先级/FIFO 调度（取消挑任务专跑一轮 LLM `DecisionEpisode`）；外部 IDE 编辑文件简化为执行/验证/验收边界的快照指纹核验（取消 P11 实时冲击分析风暴与自动建新 Work）。
5. **收敛单机存储契约**：以 `v1.0.0`（Schema 59 + `arbor_release_lineage`）作为公开升级基线；将未公开的 1–58 期历史迁移、分布式远程 Worker RPC 及 P33–P41 单点故障旁路表降级为历史兼容归档说明。

### D8. 子契约按领域归属重组与传输边界统一
- 保留 `00`–`03` 四层主干，在 `docs/design/implementation/domains/` 下建立按领域模块归属的 7 份当前实现子契约，并将原按时间阶段拆分的 `P1`–`P17` 与 `MAC` 标记为历史阶段档案备查（保留原路径与架构测试锚点不破坏历史引用）。
- 正式确立传输层双面分工：**领域状态变更统一经幂等事件管线 `POST /commands`（只读投影经 `POST /views/:view`），宿主机环境、模型与外部服务凭据配置、本机开发预览网关、备份升级与运维诊断统一经 `/api/v1/*` 暴露**。
