# 决策记录 — Arbor v4.0 文档整理、受控网络默认与扩展治理

- **日期**：2026-12-20
- **状态**：ACCEPTED_AND_APPLIED
- **授权**：项目维护者在本轮自顶向下的文档整理中逐项裁决了下文 D1–D24。整理过程中凡需决策之处都先提出选项与同类产品对比，由维护者拍板；整理者补全的推导细节单列于 §5，未经单独裁决，维护者可随时推翻。
- **基线清单**：以 `docs/design/v4-baseline-manifest.json` 取代 `docs/design/v3-baseline-manifest.json`（v3.1，2026-12-17）。
- **基线范围**（均为 v4.0）：
  - `docs/design/00-problem-goals.md`
  - `docs/design/01-scenarios.md`（标题改为 "Arbor Scenarios"，场景扩展为 S0–S5）
  - `docs/design/02-system-design.md`
  - `docs/design/03-detailed-implementation-design.md`
  - `docs/design/implementation/README.md`
  - `docs/design/implementation/00-naming-conventions.md`
  - `docs/design/implementation/domains/01` – `09`（`09-extensions.md` 为新增）
  - `docs/design/v4-baseline-manifest.json`

---

## 1. 背景

整理前的文档存在以下问题：

1. **设计链落后于发布**：`v3.2.0`（2026-12-19）发布了 MCP、Skills、钩子、插件、项目记忆、角色分模、定时任务、通知、Web 终端、浏览器自动化、IDE 桥接、评测工具等一整套扩展系统，但冻结设计链（v3.1）中只有零散提及，没有统一的治理语义，也没有对应决策记录。
2. **网络默认值缺少审视**：2026-11-29 的 v1 后端决策确定了 `WorkspaceWrite × Enabled`（共享宿主网络）默认基线；之后设计链引入 `Restricted` 白名单代理模式，但没有决策记录，默认值也一直未重新审视。同类产品（Claude Code、Codex、Cursor、Copilot 编码代理、Docker 沙箱）默认都是拒绝或白名单。
3. **命名与层次**：设计链大量使用隐喻式命名（Semantic-CPU、IRQ、D-Cache、SSA 寄存器、Pipeline Flush 等）；具体数值散落在 00–02；领域契约多为英文，与 D1 的语言约定不符；`PROJECT_INTENT.md`、`FIRST_RELEASE.md`、`reports/RELEASE_PROGRESS.md` 与 `CURRENT_STATE.md` 内容重叠。

---

## 2. 裁决（D1–D24）

| # | 主题 | 裁决 |
|---|---|---|
| D1 | 文档语言 | 设计链与决策记录用中文；面向用户的文档（README、guides、SECURITY 等）用英文；保留 `README.zh-CN.md`。领域契约属设计链，改写为中文。工程与状态文档的范围见 D22。 |
| D2 | 冻结方式 | 维持全链冻结：新决策记录 + 新基线清单（重算 SHA-256）+ `CURRENT_STATE` 差距条目。 |
| D3 | 扩展的位置 | 并入设计链，与内核同等治理级别。 |
| D4 | 网络默认 | 默认 `Restricted`，经代理出网，拦截本机、私网与云元数据。`Ask`：预置名单（包仓库、代码托管）放行，新域名弹出审批卡，可"本工作区记住"。`Bypass`：所有公网域名放行。控制面在任何档位下都需每次启动随机签发的凭据，新增不变量"控制面不得从任何工作区沙箱访问"。 |
| D5 | 网络放宽 | 共享宿主网络与 SSH agent 转发由人类首次授予；父工作区可在自身已获范围内下放。 |
| D6 | 定时任务 | 纳入白名单并加护栏：受用量预算约束；有效档位上限 `Ask`；需审批的动作成为待处理事项；一键停用全部定时任务。 |
| D7 | 项目记忆 | 仓库 `.arbor/MEMORY.md` 归为人维护的项目指令，与 `AGENTS.md`、`.arbor/rules` 同类，界面称"项目指令"；Agent 记忆只存在于数据目录；删除已退役的 `memory_write` 实现。 |
| D8 | 目标体系 | 新增 P9（扩展游离于治理之外）与 G9（扩展在统一治理边界内接入）。 |
| D9 | 版本号 | v4.0。 |
| D10 | 重叠文档 | `PROJECT_INTENT.md` 并入 README 与 00；`reports/RELEASE_PROGRESS.md` 并入 `CURRENT_STATE.md`；`FIRST_RELEASE.md` 删除；历史留在 git。 |
| D11 | 工程史料 | 删除 `agent-runtime-module-audit.md`、`source-governance-backlog.md`、`naming-vocabulary.md`、`architecture-evolution.md`，历史留在 git；修正 issue 模板中的失效链接。 |
| D12 | 扩展契约 | 新建 `domains/09-extensions.md`。 |
| D13 | `AGENTS.md` | 精简为规则 + 指针。 |
| D14 | 数值位置 | 全部数值参数集中在 03（§10 参数表）与领域契约；00–02 只写语义。 |
| D15 | 附加功能取舍 | 保留：开发辅助（Web 终端、后台进程、LSP/仓库地图、全局搜索、检查点与撤销、附件）、外部集成（人类发起的 GitHub PR、CDP 无头浏览器、IDE 桥接）、终端入口（TUI、`arbor run`）。移除：评测工具（Best-of-N 竞技、评测 harness、提示词清单查看器），在 `CURRENT_STATE` 标为"待移除"。 |
| D16 | `fetch` | 与沙箱共用同一域名名单：`Plan`/`Ask` 下新域名弹审批卡，`Bypass` 自动放行；`websearch` 只连接配置的搜索服务，不受影响。 |
| D17 | 仓库扩展信任 | 仓库提供的可执行扩展（`.arbor/plugins`、钩子、MCP）需要目录信任，内容指纹变化后重新确认；指令文本始终作为不可信软参考加载；仓库插件不得覆盖用户级插件。 |
| D18 | 受保护路径 | `.git/hooks`、`.git/config` 等由宿主执行的 Git 控制文件与 `.arbor/` 在所有沙箱内只读；Agent 仍可 `git add` / `git commit` / 建分支。 |
| D19 | 模型侧合入 | 模型侧只保留 `review_delivery`；退役 `merge_child` 与 `initialPrompt`；工作区级 Diff/验证/合入保留为人类界面动作。 |
| D20 | Semantic-CPU | "提取有价值机制，优化设计，避免命名天花乱坠"。维护者把具体取舍交给整理者，结果见 §8。 |
| D21 | 外发目的地地址规则 | 按来源区分：模型可控的地址（`fetch`、浏览器）严格拦截本机与内网；人类在用户级设置中配置的目的地（通知 Webhook、Webhook 钩子、远程 MCP、模型服务）允许本机与局域网并在界面标明；仓库级配置即使已受信任也只允许公网；云元数据与链路本地地址在任何来源下都拦截。 |
| D22 | 工程与状态文档语言 | D1 提问时对现状判断有误（工程规范实际全为英文）。更正为：`docs/engineering/`、`CURRENT_STATE.md`、`ARCHITECTURE.md`、`KNOWN_PROBLEMS.md`、`AGENTS.md` 等工程与状态文档保持英文，只更新内容；中文范围限于设计链与决策记录。 |
| D23 | `OPEN_QUESTIONS.md` | 删除，历史留在 git；同步修改 `scripts/governance/inventory-lib.mjs` 与 `feature_or_proposal.yml` 的引用。 |
| D24 | 安全支持版本 | 只为最新的次版本线（当前 `3.2.x`）与 `master` 提供安全修复，更早版本请升级；发布新的次版本时顺延。 |

---

## 3. 文档结构变更

### 3.1 新增
- `docs/design/implementation/domains/09-extensions.md`（D12）。
- `docs/design/v4-baseline-manifest.json`（取代 v3 清单）。
- 本决策记录。

### 3.2 删除（历史留在 git）
- `docs/PROJECT_INTENT.md`、`docs/FIRST_RELEASE.md`、`docs/reports/RELEASE_PROGRESS.md`（D10）。
- `docs/engineering/agent-runtime-module-audit.md`、`source-governance-backlog.md`、`naming-vocabulary.md`、`architecture-evolution.md`（D11）。
- `docs/OPEN_QUESTIONS.md`（D23）。
- `docs/design/v3-baseline-manifest.json`。

### 3.3 层间迁移
- **下沉到 03 §10 与领域契约**（D14）：工作区深度、外置阈值、预览长度、草稿本容量、记忆索引上限、回滚阈值、复位水位、轮次上限、离线整理护栏、定时任务周期、返工轮次、`fetch` 上限、审批超时、通知重试、钩子超时、备份保留等全部数值。
- **下沉到 03 与 `domains/04`**（D20）：规划者四段前缀布局、句柄绑定语法（`$name` / `{{name}}`）、外置引用钉住、五类预览器。02 只保留机制语义。
- **上移到 00**：`PROJECT_INTENT.md` 中的产品意图与非目标。
- **并入 `CURRENT_STATE.md`**：`RELEASE_PROGRESS.md` 中的发布进度事实。

---

## 4. 退役项

| 退役项 | 替代 |
|---|---|
| 模型侧 `merge_child` | `review_delivery(Accept)` → `AcceptWorkOutcome`（D19） |
| 子工作区委派的 `initialPrompt` | `propose_workspace` 同事务创建首个结构化 `Work`（D19） |
| `memory_write` 实现 | 无；Agent 记忆只经离线记忆整理写入数据目录（D7） |
| 默认 `WorkspaceWrite × Enabled` 基线；有宿主 SSH agent 即自动转发 | 默认 `Restricted`；放宽由人授予（D4、D5） |
| 仓库插件按 ID 覆盖用户级插件 | 用户级优先（D17） |
| Best-of-N 竞技、评测 harness、提示词清单查看器及其路由 | 无（D15） |
| 隐喻式命名作为文档术语 | 平实术语；代码标识符不变，见 `00-naming-conventions.md`（D20） |

所有退役名称保留只读解码兼容，不破坏 Schema 59 → 60 → 61 的历史记录。

---

## 5. 整理时补全的推导细节

以下细节由整理者在落实上述裁决时补全，未经单独裁决。它们均从既有裁决或现有代码推导而来，维护者可逐项推翻。

1. 工作区"记住"的命令模式、域名与 MCP 工具名**不被子工作区继承**（与权限单调继承相区别：记住的是便利，不是上限）。
2. 验证沙箱始终为 `Restricted` 且不带任何网络放宽。
3. 域名审批等待 300 秒，超时代理返回 HTTP 403；守护进程重启时挂起的域名审批作废。
4. 生产发行包检测到 `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK` 时拒绝启动。
5. `Enabled` 模式下 seccomp 拦截抽象 `AF_UNIX` 套接字（防止经共享网络命名空间触达宿主抽象套接字服务）。
6. 受保护路径包含 `git rev-parse --git-path hooks` 解析出的钩子目录（覆盖 `core.hooksPath`，如 `.husky/`）以及 `.git/info/`、`.git/modules/*/{hooks,config}`、`config.worktree`。
7. `browser@1` 按 `shell:exec` + `NonIdempotent` 归类（`Plan` 禁用），而非现有代码的 `net:read` / `Idempotent`。
8. 预置域名名单的初始内容（`domains/03` §3.3）。
9. 定时任务提交的消息带 `senderKind: "Schedule"`；定时任务定义随存时区，默认宿主本地时区。
10. v4.0 新增的持久状态（网络授权、记住的域名与工具、审批种类、扩展信任与指纹、后台活动记录）迁入下一个 Schema 版本。
11. 仓库内的 Skills 属于指令文本，始终加载（D17 "文本始终加载"的直接推论）。
12. 扩展同名优先级的完整顺序：仓库插件 < 仓库配置 < 用户插件 < 用户配置。
13. 插件清单中的 `agents` 字段不生效（Agent 是运行时角色而非持久实体）。
14. 宿主进程的 `ARBOR_*` 环境变量不进入沙箱；命令型钩子的事件变量 `ARBOR_HOOK_EVENT`、`ARBOR_WORKSPACE_ID`、`ARBOR_TOOL_NAME` 是显式例外。
15. 内容指纹的计算范围：`.arbor/plugins/**`、`.arbor/hooks.json`、`.arbor/mcp.json`。

---

## 6. 事实更正

整理初期的审阅曾认为"未配置认证器时所有请求都被视为 `user:local`"。核对代码后确认这不正确：`apps/single-workspace/src/main.ts` 在未配置 `ARBOR_SERVER_PASSWORD` / `ARBOR_AUTH_TOKENS` 且未设置 `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` 时，默认每次启动签发临时 `daemon.token`。D4 的"控制面需要每次启动随机签发的凭据"**在代码中已经成立**；v4.0 在此基础上新增的只有：凭据与守护进程 `ARBOR_*` 变量永不进入沙箱（需测试证明）、生产包拒绝无认证开关（§5.4）。

---

## 7. 整理中发现的未记录漂移

1. `Restricted` 网络模式与 V2 代理进入了设计链，但没有决策记录；默认基线一直沿用 2026-11-29 的 `Enabled`，未重新审视（本记录 D4 处理）。
2. `v3.2.0` 发布的扩展系统没有设计与决策记录（本记录 D3、D6、D12、D15–D17 处理）。
3. `CURRENT_STATE.md` 记载的 GitHub 未关闭 issue 数（11）与实际（2026-12-20 查看为 55，其中 P0 12 个）不符（已在 `CURRENT_STATE.md` 更正）。
4. 外发目的地的地址校验各处不一致（模型服务、通知 Webhook、Webhook 钩子、远程 MCP 各用一套规则）（本记录 D21 处理）。

---

## 8. Semantic-CPU 机制提炼（D20）

| 处理 | 内容 |
|---|---|
| **保留（改用平实名称）** | 规划与执行分离（规划者 / 执行者）；只读并行调研；无工具提炼；大输出外置 + 句柄 + 确定性算子；只追加上下文 + 文件版本失效标记；失败步骤回滚；边界复位；事件收件箱；会话代次；离线记忆整理 |
| **合并** | IRQ 队列与 Inbox → "事件收件箱"；命令、域名、MCP 工具、范围、拆分五类审批 → 统一审批模型；离线记忆整理、定时任务、通知投递、周期备份 → "后台活动" |
| **下沉到 03 / 领域契约** | 全部数值；四段前缀布局；句柄绑定语法；引用钉住；预览器种类 |
| **改名** | 文档术语按 `00-naming-conventions.md` §3 对照表；代码标识符（`semantic-cpu`、`cpu_*`、`frontier_epoch` 等）不变，建议的新标识符只用于新代码 |

---

## 9. 设计领先于代码的差距

v4.0 设计中尚未实现或与代码不一致的部分，逐项列在 `docs/CURRENT_STATE.md` 的"v4.0 设计差距"一节，并按 03 §9 的 `V4-S1`–`V4-S4` 路线图落地。差距存在期间，`CURRENT_STATE.md` 是"代码现在做什么"的事实来源，设计链是"代码应当做什么"的规范来源。

---

## 10. 一致性审查

- [x] 00–03 的 Version / Status 头与 "Depends on" 行指向 v4.0 标题。
- [x] 01 场景—目标覆盖矩阵覆盖 G1–G9。
- [x] 02 §8 不变量 1–14 与领域契约无冲突；退役名称只出现在退役清单中。
- [x] 00–02 中无具体数值（只在 03 §10 与领域契约中）。
- [x] 领域契约 01–09 的 Version 均为 4.0，Owner 指向 03 对应章节。
- [x] `scripts/governance/check-design-chain.mjs` 与其测试指向 v4 清单与新标题；`inventory-lib.mjs` 与其测试不再引用已删除文档。
- [x] 仓库内相对链接无失效（指向已删除文档的链接已改为纯文本或新位置）。
- [x] `docs/CURRENT_FOCUS.md` 的优先级未改动，只把术语换成平实名称（维护者认为该文件用处不大，未扩展其内容）。

---

## 附录 A — 授权与审批语义对账裁决（2026-12-20，Issue #411，R1–R4）

- **授权**：维护者针对 PR #410 后续任务 ①（Issue [#411](https://github.com/marcas-G/Arbor/issues/411)）逐项裁决 R1–R4，全部采取方案 A（单一权威模型、消除并行授权/审批体系）。
- **代码核实基线**：`origin/master@fca5b4e6`。

### A.1 裁决清单（R1–R4）

| # | 主题 | 裁决与落地要求 |
|---|---|---|
| **R1** | 工作区沙箱与网络授权单一权威 | **扩展现有 `WorkspaceSandboxAuthorization` 账本（`AuthorizeWorkspaceSandbox` / `RevokeWorkspaceSandboxAuthorization`）作为唯一底层权威**，取消并行实体 `WorkspaceNetworkGrant` 与独立命令 `SetWorkspaceNetworkMode` / `GrantNetworkRelaxation` / `RevokeNetworkRelaxation`。共享宿主网络对应现有 `networkPolicy.mode = "Enabled"`；新增 `sshAgentForwarding: boolean`（默认 `false`）字段；按工作区记住的域名归入独立记住规则表（`workspace_permission_rules`）。 |
| **R2** | 统一审批命令收口 | **统一使用单一权威命令 `ResolveApproval`** 承接 5 类审批（`Command \| Domain \| Tool \| Scope \| Formation`）的 3 种裁决（`ApproveOnce \| ApproveAndRemember \| RejectWithFeedback`）。原有 `ResolveExecutableApproval` 与 `ResolveControlApproval` 正式退役，仅保留历史记录只读解码与回放兼容，严禁作为新写入入口。 |
| **R3** | 旧策略与泛化权限命令处置 | **`DecideSandboxPolicy` 正式退役**（仅只读解码兼容，移除前端 `DecideSandboxPolicyForm`）。**`GrantPermission` / `RevokePermission` 由统一审批记住规则体系（`ResolveApproval(ApproveAndRemember)` + `AddWorkspacePermissionRule` / `RevokeWorkspacePermissionRule`）承接取代**并退役为只读历史兼容，使系统仅保留「工作区沙箱与网络上限（轴 1）」与「审批档位与记住规则（轴 2）」两条清晰主线。 |
| **R4** | `spawn_agent` 彻底退役 | **维持 `02 §0` 退役结论，不保留兼容别名**。所有并行只读调研统一走规划者 `dispatch_executor(mode: "ParallelReadOnly")`，遵守「同一能力唯一入口」原则。 |

### A.2 经代码核实的硬约束与实现验收清单

1. **R1 — 人类撤权与收紧锁（代码核实结论）**：
   - **已具备**：`packages/application/src/commands/workspace-sandbox-authorization.ts` 第 136–143 行已拦截父工作区覆盖 `state === "Revoked"` 的完全撤权锁。
   - **当前代码缺口（须在 `V4-S1` 补齐）**：当人类通过 `AuthorizeWorkspaceSandbox(source: Human)` 对子工作区做**部分收紧**（如 `Enabled → Restricted → Disabled`、`WorkspaceWrite → ReadOnly`、缩窄 `destinations` 或关闭 `sshAgentForwarding`）时，当前头记录状态仍为 `Granted`，父工作区仍可借自身更高上限重新放宽。`V4-S1` 必须补齐人类收紧锁：子工作区存在人类显式授予/收紧的头记录（或撤权锁）时，父工作区在任何维度上都不得超过人类设定的上限，唯有人类可再次放宽。
2. **R1 — 生效域名名单公式与撤权清理**：
   - `Restricted` 有效模式下，工作区直接放行名单定义为：**`预置名单 ∪ 授权账本显式 destinations ∪ 本工作区记住的未过期域名`**（`Disabled` 下全部阻断；`Enabled` 下走宿主网络）。
   - 执行人类完全撤权（`RevokeWorkspaceSandboxAuthorization`）时，立即终止运行中沙箱进程组并**同步清空本工作区已记住的域名规则**，防止未来重新授权后遗留陈旧放行；仅收紧网络模式（如 `Enabled → Restricted`）时保留本工作区记住域名，可按需经 `RevokeWorkspacePermissionRule` 逐条撤销。
3. **R2 — 审批记住粒度、并发保护与升级期挂起审批**：
   - 记住粒度按审批种类保留：`Command` 保留 `Exact | Prefix` 规范化命令模式；`Domain` 按主机名精确匹配；`Tool` 按工具全名 `mcp__<server>__<tool>` 精确匹配；`Scope` 与 `Formation` 不可记住。
   - 保留 `expectedRevision` 乐观并发校验，防止多窗口重复裁决同一审批。
   - 升级瞬间处于挂起状态的旧审批，迁移后要么可直接经 `ResolveApproval` 完成裁决，要么显式置为失效并向用户给出清晰提示，**严禁卡死**。
4. **R3 — 限时授权保留、既有有效授权无感迁移与前端切换**：
   - `workspace_permission_rules` 增加可选 `expires_at`（支持设置页现有的 `1 / 8 / 24` 小时或永久选项；若未来决定移除限时选项须同步删界面并记入 `CHANGELOG.md`）。
   - 下一个 Schema 迁移必须把当前仍在有效期内、主体为 `WorkspaceAgent` 的 `PermissionGrant` 记录**迁移为等效的 `workspace_permission_rules`**（防止升级后已「始终允许」的用户突然被重新弹窗）；前端从未使用的 `HumanPrincipal` / `Execution` 主体旧记录保持只读归档。
   - 前端两处入口（对话行内审批卡 `InlineApprovalCard` 的「始终允许」与设置页 `WorkspaceFilePermissionForm` / `GrantPermissionForm`）统一切换至 `ResolveApproval` / `AddWorkspacePermissionRule` / `RevokeWorkspacePermissionRule`，并移除 `DecideSandboxPolicyForm`。
5. **R4 — `spawn_agent` 退役收尾四项硬验收**：
   - 同步更新全部系统提示词（含 `packages/agent-runtime/src/prompt-assets.ts`），移除 `spawn_agent` 引导并改为指导规划者使用 `dispatch_executor(ParallelReadOnly)`；
   - 若模型仍尝试调用 `spawn_agent`，运行时**明确拒绝报错并提示改用 `dispatch_executor(ParallelReadOnly)`**，严禁静默转译为新写入调用；
   - 历史会话日志中的 `spawn_agent` 记录保持可正常读取、回放与展示；
   - 新增至少一个功能测试，验证规划者经 `dispatch_executor(ParallelReadOnly)` 并行下发多条独立只读调研并完整回收结果，确认能力零退化。

### A.3 附录 A 一致性审查

- [x] `02 §0 / §3`、`03 §2.2 / §3 / §7.1 / §9`、`00-naming-conventions.md`、`domains/03`、`domains/06` 与 `CURRENT_STATE.md §4` 均已消除 `WorkspaceNetworkGrant` / `SetWorkspaceNetworkMode` / `GrantNetworkRelaxation` / `RevokeNetworkRelaxation`，统一落回单一权威账本 `WorkspaceSandboxAuthorization`。
- [x] `03 §3` 明确给出了 `AuthorizeWorkspaceSandbox`、`RevokeWorkspaceSandboxAuthorization`、`ResolveApproval`、`AddWorkspacePermissionRule`、`RevokeWorkspacePermissionRule` 以及退役命令 `ResolveExecutableApproval`、`ResolveControlApproval`、`GrantPermission`、`RevokePermission`、`DecideSandboxPolicy` 的去留结论。
- [x] `02` 保持零具体数值（`1 / 8 / 24` 小时等数值仅出现于 `03`、领域契约与本附录）。
- [x] `v4-baseline-manifest.json` 已重算并经 `check-design-chain.mjs` 全量验证通过。

---

## 附录 B — `Restricted` 代理仅放行 HTTPS `:443` 与对外接口对账补齐（2026-12-20，Issue #412，R5）

- **授权**：维护者在 PR #415 审阅与 Issue [#412](https://github.com/marcas-G/Arbor/issues/412) 启动前明确裁决 **R5**，并要求随 #412 全量对外接口对账一并收口用户指南、设计契约与基线清单。
- **代码核实基线**：`origin/master@cff4b9e0`。

### B.1 裁决与收口清单

| # | 主题 | 裁决与落地要求 |
|---|---|---|
| **R5** | `Restricted` 出站代理协议边界 | **名单内域名仅放行客户端端到端 TLS 的 HTTPS `:443` CONNECT，拒绝明文 HTTP `:80`**。与现有代码 `apps/single-workspace/src/transport/network-egress.ts`（`authorizeEgressHttpV2` 在 `Restricted` 下直接拒绝明文 HTTP `:80`）完全一致，并消除明文降级与中间人篡改面。同步修正 `03 §5.3`、`domains/03 §3.1–§3.2` 以及用户文档 `docs/guides/NETWORK_REQUIREMENTS.md §2` 与 `docs/guides/TROUBLESHOOTING.md §4`。 |
| **#412 命令覆盖** | `command-payloads.ts` 全量纳入 `03 §3` | 将 `packages/api-contracts/src/command-payloads.ts` 中既有但原 `03 §3` 漏列的 6 个活跃命令（`RenameProject`、`CloseProject`、`RecordDecision`、`CancelWork`、`CancelConversationResponse`、`RetryVerification`）补入 `03 §3` 命令表，并新增 CI 门禁 `scripts/governance/check-command-contract.mjs` 防止今后漂移。注：`RecordDecision` 现承接 `FormationProposal` 的 `Approve \| Reject \| Modify`，`V4-S4` 收敛时须由维护者确认是因 `Modify` 保留还是并入 `ResolveApproval(Formation)`。 |
| **#412 路线图对账** | `03 §9` 与 `CURRENT_STATE.md §4` 双向对齐 | 同步补齐 `03 §9` 摘要与已冻结 `domains/*` / `CURRENT_STATE.md §4` 的一一对应关系（明确 `ResolveApproval` 与 `workspace_permission_rules` 迁移在 `V4-S1` 落表与域名审批、在 `V4-S4` 完成旧命令退役与前端切换；补回 `V4-S3` 已有领域契约条目的摘要：`browser` 重分类、定时任务时区与预算约束、插件 `agents` 提示、全部仓库扩展不可覆盖用户级、扩展执行可追溯审计；修正 `V4-S4` 退役路径为 `/host-workspace/{arena,evals}`）。不引入任何新产品语义。 |

### B.2 附录 B 一致性审查

- [x] `03 §5.3`、`domains/03 §3.1–§3.2`、`docs/guides/NETWORK_REQUIREMENTS.md §2` 与 `docs/guides/TROUBLESHOOTING.md §4` 均已统一为 `Restricted` 仅放行 HTTPS `:443`、拒绝明文 HTTP `:80`。
- [x] `packages/api-contracts/src/command-payloads.ts` 中全部 23 个外部命令均在 `03 §3` 明确列出，并由 `scripts/governance/check-command-contract.mjs` 接入 CI 守门。
- [x] `03 §9` 与 `docs/CURRENT_STATE.md §4` 建立按 `V4-S1`–`V4-S4` 切片的双向映射；完整对外接口对账与 ≥25% 源码抽查记录于 `docs/reports/v4-interface-reconciliation.md`。
- [x] `v4-baseline-manifest.json` 已重算并经 `check-design-chain.mjs` 验证通过。

---

## 附录 C — 设计追溯骨架（2026-12-20，Issue #413）

- **授权**：按 PR #410 后续任务 ③（Issue [#413](https://github.com/marcas-G/Arbor/issues/413)）在 `docs/design/03-detailed-implementation-design.md` 新增 `§11` 追溯骨架，不改变既有产品语义。
- **代码核实基线**：`origin/master@cff4b9e0`。
- **交付与守门**：
  1. `03 §11.1` 建立 `02 §8` 全部 14 条核心不变量（`INV-01`–`INV-14`）到契约文件+章节与已核实守护测试的显式映射；
  2. `03 §11.2` 建立 `01-scenarios.md` 全部 25 个场景小节（`S0.1`–`S5.7`）到验收/功能/集成测试套件与追踪 Issue 的显式映射；
  3. 针对经源码核实确认的既有实现缺陷与守护缺口，新建追踪 Issue：[#416](https://github.com/marcas-G/Arbor/issues/416)（`INV-05` 验证者运行时写守卫旁路与认知零共享）、[#418](https://github.com/marcas-G/Arbor/issues/418)（`INV-10` Dreaming 默认 `enabled=true`）、[#419](https://github.com/marcas-G/Arbor/issues/419)（`INV-02`/`06`/`07`/`14` 既有不变量缺失守护测试）、[#420](https://github.com/marcas-G/Arbor/issues/420) 与 [#421](https://github.com/marcas-G/Arbor/issues/421)（既有能力守护进程/Playwright 场景验收）；v4.0 待实现功能切片归口 [#414](https://github.com/marcas-G/Arbor/issues/414)（`V4-S1`–`V4-S4`）；
  4. 新增 CI 门禁 `scripts/governance/check-design-traceability.mjs` 与单元测试 `check-design-traceability.test.mjs`，校验全部不变量与场景均已登记、契约出处存在、所有引用测试文件在仓库中真实存在，并重算 `docs/design/v4-baseline-manifest.json`。
