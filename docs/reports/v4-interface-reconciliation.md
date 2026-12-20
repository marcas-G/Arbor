# Arbor v4.0 对外接口 × 设计契约全量对账报告

- **任务来源**：Issue [#412](https://github.com/marcas-G/Arbor/issues/412)（v4.0 ② 实现对账）
- **核查代码基线**：`origin/master@cff4b9e0`（2026-12-20）
- **对照设计基线**：`docs/design/03-detailed-implementation-design.md`（v4.0）及 `docs/design/implementation/domains/01`–`09`
- **结论定位**：本报告列出全部对外暴露的命令、模型可见工具、HTTP/WS 路由、持久化表与文件存储、设置项与环境变量、`03 §10` 数值参数，逐项标注 **一致 / 设计领先 / 代码领先 / 已退役兼容**，并附上 3 项未验证条目的源码定论与 **≥25% 深度源码抽查复核记录**。所有「设计领先」与待处置「代码领先」项已同步登记在 [`docs/CURRENT_STATE.md`](../CURRENT_STATE.md) §4。

---

## 1. 三项未验证条目源码核实定论

| 核查条目 | 设计条款 | 代码实况定论 | 源码证据与处置 |
|---|---|---|---|
| **1. Web 终端逐条命令审计** | `domains/07 §2`（「每次执行与退出码写入审计」） | **未实现（无任何持久化审计）** | Web 终端走 HTTP/SSE 路由（`apps/single-workspace/src/transport/v1-workspace-terminal-handlers.ts:437-790`，无 PTY WS）；内建命令 `pwd/cd/export/unset` 纯内存执行（`workspace-terminal-session.ts:142-258`）；沙箱命令由 `BackgroundProcessManager` 存在进程内 `Map`（每工作区上限 100 条，重启丢失，`background-process-manager.ts:92-104`），`workspace-terminal-runner.ts:450` 仅附 `auditRefs` 字符串，未写 SQLite / `domain_events` / 审计文件。→ 已登记至 `CURRENT_STATE.md §4.4`（`V4-S4`）。 |
| **2. 扩展执行可追溯** | `domains/09 §2.5`（每次执行在执行卡与审计记录中记扩展 ID、来源 `user/repo/pluginId`、版本指纹） | **大部分未实现** | 仅 `project_tool_registry` 存 MCP 注册快照（`packages/tool-runtime/src/mcp/client.ts:342-371`），`tool_invocations` 存工具名与参数，拦截型钩子在错误响应带 `blockedByHookId`。**缺失**：`tool_invocations` 无来源与指纹列（`v01-v10.ts:361-383`）；MCP 桥接合并后丢弃 `pluginId` 且硬编码 `source: "Project"`（`mcp-tool-bridge.ts:162-190`, `mcp/client.ts:336`）；生命周期钩子 `allow`/`warn` 与 Webhook 派发完全不落盘且记录无来源/指纹（`hooks.ts:57-64`）；`load_skill` 不记录命中来源根与文件 SHA-256（`tools/load-skill.ts:245-279`）；插件展平后丢弃 `pluginId` 溯源（`settings/mcp-and-plugins.ts:377-496`）。→ 已登记至 `CURRENT_STATE.md §4.3`（`V4-S3`）。 |
| **3. 子工作区不继承记住规则** | `03 §3`、`domains/03 §1.2` | **已实现且严格满足** | ① `adapters/persistence-sqlite/src/workspace-permission-store.ts:223-250`：`listRules(workspaceId)` 仅按精确 `WHERE workspace_id = ?` 查询，零父级递归；② `packages/tool-runtime/src/runtime/invocation-authority.ts:115,155-175`：在祖先上限遍历之外仅查本工作区规则；③ `apps/single-workspace/src/runtime/control-action-authorizer.ts:438-459` 与 `packages/agent-runtime/src/control-authorization.ts:89-90`：仅匹配精确 `workspaceId`；④ `packages/application/src/commands/create-child-workspace.ts:119-123,521-585`：依赖接口不含 `listRules`/`putRule`，创建子工作区零复制规则。→ 已在 `CURRENT_STATE.md §2` 标为已满足。 |

---

## 2. 应用命令全量对照（`packages/api-contracts/src/command-payloads.ts` × `03 §3`）

> 外部命令契约 `HumanActionableCommandPayloadMap`（`command-payloads.ts:161-364`）共 **23** 个命令；`03 §3` 另规范了 **20** 个内部或规划中命令（合计 **43** 项）。本次 #412 已将 `command-payloads.ts` 中原漏列的 6 个活跃命令（`RenameProject`、`CloseProject`、`RecordDecision`、`CancelWork`、`CancelConversationResponse`、`RetryVerification`）补入 `03 §3`，并新增 CI 守门脚本 `scripts/governance/check-command-contract.mjs` 防止今后漂移。

| 命令名 | `command-payloads.ts` | `03 §3` | 状态 | 对应 `CURRENT_STATE §4` / 处置 | 源码依据 |
|---|---|---|---|---|---|
| `CreateProject` | 有 | 有 | 一致（默认网络属 `§4.1`） | `§4.1`（`V4-S1`）：当前默认初始化 `Enabled` 而非 `Restricted`；handler 拒 `ConversationOnly` 但 TS 类型仍含该变体 | `command-payloads.ts:162`, `create-project.ts:103,119-128,266` |
| `RenameProject` | 有 | 有（#412 补齐） | 一致 | 已补入 `03 §3` | `command-payloads.ts:182`, `project-management.ts:69` |
| `CloseProject` | 有 | 有（#412 补齐） | 一致 | 已补入 `03 §3` | `command-payloads.ts:186`, `project-management.ts:120` |
| `RecordDecision` | 有 | 有（#412 补齐） | 代码领先（待收敛） | `§4.4`（`V4-S4`）：当前承接 `FormationProposal` 的 `Approve\|Reject\|Modify`；`V4-S4` 需维护者确认保留或并入 `ResolveApproval(Formation)` | `command-payloads.ts:190`, `record-decision.ts:68` |
| `ResolveControlApproval` | 有 | 有（退役清单） | 已退役兼容 | `§4.1`/`§4.4`（`V4-S1`/`V4-S4`）：后端与前端仍活跃，`V4-S4` 退役为只读兼容 | `command-payloads.ts:201`, `resolve-control-approval.ts:45` |
| `ResolveExecutableApproval` | 有 | 有（退役清单） | 已退役兼容 | `§4.1`/`§4.4`（`V4-S1`/`V4-S4`）：后端与前端仍活跃，`V4-S4` 退役为只读兼容 | `command-payloads.ts:208`, `resolve-executable-approval.ts:193` |
| `SteerWork` | 有 | 有 | 一致 | 匹配 v2 `DirectionGuidance` 不升修订、`ContractAmendment` 升修订、`Critical` 停止 | `command-payloads.ts:216`, `steer-work.ts:123,220-260` |
| `CancelWork` | 有 | 有（#412 补齐） | 一致 | 已补入 `03 §3`（人类与父工作区 `cancel_child_work` 共用） | `command-payloads.ts:230`, `cancel-work.ts:64`, `w2w.ts:703` |
| `AcceptWorkOutcome` | 有 | 有 | 一致（缺豁免项） | `§4.4`（`V4-S4`）：核心事务一致；雇主选择 `requireVerification: false` 集成验证豁免尚未接入（`tripleBinds` 硬要求 `Pass`） | `command-payloads.ts:238`, `accept-complete.ts:113,240-251` |
| `StopExecution` | 有 | 有 | 一致（缺域名审批清理） | `§4.1`（`V4-S1`）：核心停止与可执行审批取消一致；待决域名审批随 `V4-S1` 清理 | `command-payloads.ts:255`, `stop-execution.ts:35` |
| `GrantPermission` | 有 | 有（退役清单） | 已退役兼容 | `§4.4`（`V4-S4`）：仍活跃，迁移有效 `WorkspaceAgent` 记录后退役 | `command-payloads.ts:258`, `grant-permission.ts:57` |
| `DecideSandboxPolicy` | 有 | 有（退役清单） | 已退役兼容 | `§4.4`（`V4-S4`）：仍活跃，`V4-S4` 退役并移除 `DecideSandboxPolicyForm` | `command-payloads.ts:269`, `decide-sandbox-policy.ts:358` |
| `AuthorizeWorkspaceSandbox` | 有 | 有 | 一致（待扩展） | `§4.1`（`V4-S1`）：已锁全撤权，缺 `sshAgentForwarding` 与人类部分收紧上限锁 | `command-payloads.ts:292`, `workspace-sandbox-authorization.ts:69` |
| `RevokeWorkspaceSandboxAuthorization` | 有 | 有 | 一致（待扩展） | `§4.1`（`V4-S1`）：已写 `HumanRevoked`，缺清空记住域名 | `command-payloads.ts:312`, `workspace-sandbox-authorization.ts:252` |
| `SetWorkspacePermissionMode` | 有 | 有 | 一致 | 匹配 `Plan\|Ask\|Bypass`、祖先上限、`humanLocked`/`sandboxRevoked` 与 CAS | `command-payloads.ts:316`, `set-workspace-permission-mode.ts:54` |
| `RevokeWorkspacePermissionRule` | 有 | 有 | 一致 | 校验归属并软撤销 `workspace_permission_rules` | `command-payloads.ts:322`, `revoke-workspace-permission-rule.ts:36` |
| `RevokePermission` | 有 | 有（退役清单） | 已退役兼容 | `§4.4`（`V4-S4`）：仍活跃，`V4-S4` 退役 | `command-payloads.ts:326`, `revoke-permission.ts:39` |
| `SubmitHumanMessage` | 有 | 有 | 一致（缺 v4 字段） | `§4.3`/`§4.4`：缺 `senderKind`、定时任务档位截断 `min(mode, Ask)`、`pinnedSkillIds`、`contextMentions` | `command-payloads.ts:329`, `submit-human-message.ts:33-38,141` |
| `ResumeConversationResponse` | 有 | 有 | 一致 | `NeedsAttention → Queued`（`expectedJobRevision` CAS） | `command-payloads.ts:335`, `conversation-response.ts:41` |
| `CancelConversationResponse` | 有 | 有（#412 补齐） | 一致 | 已补入 `03 §3` | `command-payloads.ts:339`, `conversation-response.ts:130` |
| `RetryVerification` | 有 | 有（#412 补齐） | 一致 | 已补入 `03 §3`（人类与孤儿恢复共用） | `command-payloads.ts:343`, `retry-verification.ts:105` |
| `RetryWorkExecution` | 有 | 有 | 一致 | 清除精确 `(WorkId, WorkRevision)` 再入场保持且不递增修订 | `command-payloads.ts:351`, `retry-work-execution.ts:102` |
| `ResolveOutcomeUnknownAction` | 有 | 有 | 一致 | 人类裁决 `MarkCompleted\|Abandon\|ReExecute` | `command-payloads.ts:357`, `resolve-outcome-unknown.ts:62` |
| `StartVerification` / `StartWorkspaceVerification` / `ConcludeVerification` | 无（内部） | 有 | 一致 | 内部 `CommandHandler` 已注册于 `registry.ts:622-637` | `start-verification.ts:116`, `start-workspace-verification.ts:91`, `conclude-verification.ts:362` |
| `AssignWork` | 无（仅内部） | 有 | 设计领先 | `§4.4`（`V4-S4`）：拒绝外部提交（`external-command-codec.ts:45`）且缺少 `requireVerification` 字段 | `assign-work.ts:34-48`, `registry.ts:407` |
| `CreateChildWorkspace` | 无（仅内部） | 有 | 设计领先 | `§4.1`/`§4.4`：未同事务创建首个 `Work`、默认 `Enabled`、`initialPrompt` 仍在 `formation-consumer.ts:640` 活跃 | `create-child-workspace.ts:183,604` |
| `RetireChildWorkspace` | 无（未入外部契约） | 有 | 设计领先 | `§4.4`（`V4-S4`）：handler 已注册但未入 `command-payloads.ts`；`cancel_child_work` 旁路直接写库（见 `#384`） | `retire-child-workspace.ts:99`, `w2w.ts:739-773` |
| `ProduceChangesetDeliverable` | 无 | 有 | 设计领先 | `§4.4`（`V4-S4`）：handler 已实现（`produce-deliverable.ts:241`）但未在 `registry.ts` 注册、零调用方 | `produce-deliverable.ts:241-247` |
| `RebindProjectDirectory` / `CreateReplacementWork` | 无（Wave5 包装） | 有 | 设计领先（并行回执） | `§4.4`（`V4-S4`）：走 `dispatchWave5CommandWithReceipt`，未收敛进 `CommandHandlerRegistry` | `maintenance-command-dispatch.ts:32-33` |
| `CompactSessionContext` / `ClearRootConversation` / `TriggerWorkspaceDream` / `UpdateWorkspaceLongTermMemory` / `AnswerClarificationQuestion` | 无 | 有 | 设计领先 | `§4.4`（`V4-S4`）：当前无 `CommandHandler`，由 `/api/v1/*` 直接写 JSON / SQLite 旁路实现 | `v1-workspace-session-clarification-handlers.ts:219-717`, `v1-workspace-memory-handlers.ts:350-547` |
| `ResolveApproval` | 无 | 有 | 设计领先 | `§4.1`/`§4.4`（`V4-S1` 落库与域名审批、`V4-S4` 切换退役旧命令） | 尚未实现 |
| `AddWorkspacePermissionRule` / `RequestWorkRework` / `MergeWorkspaceToParent` | 无 | 有 | 设计领先 | `§4.4`（`V4-S4`） | 尚未实现（`merge-to-parent` 现直调函数、`review_delivery(Rework)` 转发 `SteerWork`） |
| `SetProjectExtensionTrust` | 无 | 有 | 设计领先 | `§4.3`（`V4-S3`）：当前由 `/api/v1/settings/trusted-directories` 直写 JSON 无指纹 | `v1-trusted-directories-handlers.ts:94-192` |

*(注：代码另含 19 个纯内部/历史未暴露 `CommandHandler`，如 `AdmitExecution`、`SettleExecution`、`SelectCurrentWork`、`SendMessage`、`DeliverMessage`、`BindWorkspaceSandboxPolicy`、`SealWorkReadOnly` 等，不进入 `HumanActionableCommandPayloadMap` 外部契约。)*

---

## 3. 模型可见工具全量对照（`03 §4.1` & `§4.2`）

### 3.1 执行类与内核工具（`BUILTIN_TOOLS` + `SEMANTIC_CPU_EXECUTOR_KERNEL_TOOLS` + MCP）

| 工具（`name@ver`） | 状态 | 源码依据与差异说明 |
|---|---|---|
| `read@2` / `list@2` / `glob@1` / `grep@1` | 一致 | `packages/tool-runtime/src/catalog.ts:329-427,482-491` |
| `write@1` / `edit@1` / `multi_edit@1` / `patch@2` / `delete@1` / `move@1` | 一致（缺 `.arbor/` 守卫） | `catalog.ts:342-488`；当前 `filesystem-walk.ts:62-71` 仅拦截 `.git`，未拦截 `.arbor/` 与 `core.hooksPath`（`§4.2` `V4-S2`） |
| `shell@3` / `background_process@1` | 一致 | `catalog.ts:355-373,492,497,671-672`（`NonIdempotent`，串行） |
| `fetch@1` / `websearch@1` | 一致（`fetch` 未接名单） | `catalog-wave3b.ts:274-298`；`fetch` 未共用沙箱域名名单（`§4.1` `V4-S1`） |
| `code_intelligence@1` / `load_skill@1` / `read_artifact@1` | 一致（`load_skill` 信任门控） | `catalog-wave3b.ts:171`, `catalog-wave1c.ts:94-118`；仓库 Skills 仍受信任门控（`§4.3` `V4-S3`） |
| `read_blob@1` / `transform@1` | 一致 | `packages/model-context/src/semantic-cpu/planner-tools.ts:296-315` |
| `mcp__<server>__<tool>` | 一致（缺来源指纹审计） | `packages/tool-runtime/src/mcp/client.ts:280-338`；追溯审计属 `§4.3` `V4-S3` |
| `browser@1` | **设计领先** | `§4.3`（`V4-S3`）：代码 `catalog-wave3b.ts:184-195` 仍标 `net:read` / `Idempotent`，需改为 `shell:exec, net:read` / `NonIdempotent` 并在 `Plan` 禁用 |
| `assert@1` | **设计领先** | `§4.4`（`V4-S4`）：`planner-tools.ts:316-325` 标为 `shell:exec`/`NonIdempotent` 且 `warm-executor-types.ts:254` 在 `Plan` 下全剥离，违背 `domains/05 §1.4` 静态非 shell `assert` 属 `ReadOnly` |
| `memory_read@1` | **设计领先** | `§4.4`（`V4-S4`）：`semantic-cpu-executor-bridge.ts:78-81` 将其列入 `EXECUTOR_EXCLUDED_CATALOG_TOOLS`，导致 `WarmMain` 与 `ParallelReadOnly` 均不可见 |
| `inspect_peer_workspace@1` | **设计领先** | `§4.4`（`V4-S4`）：已定义并实现（`catalog-wave1c.ts:171`, `tools/inspect-peer-workspace.ts:118`），但**漏挂进 `BUILTIN_TOOLS`、`BUILTIN_EXECUTORS` 与 `extraDefinitions`**，任何模型均无法调用（已修正 `CURRENT_STATE.md §2` 旧表述） |
| `memory_write@1` | **代码领先（待删除）** | `§4.4`（`V4-S4`）：已从 `visibleRefs()` 过滤，实现代码仍留存待删除 |

### 3.2 规划者 / 验证者 / 分流控制目录与角色暴露（`03 §4.1`）

| 工具 / 角色面 | 状态 | 源码依据与差异说明 |
|---|---|---|
| `dispatch_executor@1` / `mem@1` / `wait_external@1` / `propose_workspace@2` / `assign_work@1` / `guide_child@1` / `review_delivery@1` / `cancel_child_work@1` / `list_workspaces@1` / `read_workspace@1` / `allocate_workspace_sandbox@1` / `ask_question@1` / `claim_completion@2` / `escalate@1` / `record_verification_evidence@2` / `conclude_verification@2` / `PureExtract` (`[]`) | 一致（含局部字段差距） | `control-catalog.ts`, `turn-profile.ts:134-196`；局部差距：`propose_workspace@2` 仍收 `initialPrompt`（`§4.4`），`assign_work@1` 缺 `requireVerification`（`§4.4`） |
| `workspace_memory_read@1` | **设计领先** | `§4.4`（`V4-S4`）：仅挂在规划者控制目录（`planner-tools.ts:274`），未注入 `BUILTIN_TOOLS` / 执行者内核工具，导致 `ParallelReadOnly` 与 `WarmMain` 不可见 |
| `merge_child@1` / `spawn_agent@1` | **代码领先（待退役）** | `§4.4`（`V4-S4`）：仍在 `control-actions.ts:258,283`、`turn-profile.ts:143,151` 与 `prompt-assets.ts:63,87` 暴露 |
| `wait@3` / `update_plan@1` / `select_current_work@1` | **代码领先（待退役）** | `§4.4`（`V4-S4`）：已被 `wait_external`、`mem(local_plan)` 与确定性排序取代，但仍在 `turn-profile.ts:131,147-148` 暴露 |
| `IndependentVerifier` 额外工具 + 运行时写守卫旁路 | **代码领先（含安全缺口）** | ① `turn-profile.ts:104-116,258-269` 额外暴露 `load_skill`/`read_artifact`/`code_intelligence`/`fetch`/`websearch`（`§4.4`）；② `executable-tool-handler/handler.ts:157` 对 `isVerifier` 跳过只读守卫（见 `§4.2` 与 [#416](https://github.com/marcas-G/Arbor/issues/416)） |

---

## 4. HTTP / WS / SSE 路由全量对照与 `CommandGateway` 委托审计

### 4.1 控制面、认证与流式路由（`apps/single-workspace/src/transport/server.ts`）

| 路由 | 状态 | 说明与源码依据 |
|---|---|---|
| `GET\|HEAD /healthz`, `/readyz`, `/runtime`; `POST /auth/exchange`, `/auth/logout`; `GET\|HEAD\|POST /model-setup`; `POST /commands`; `POST /views/:view` (10 `VIEW_IDS`); `GET\|HEAD /*` (Web SPA); 本机预览网关 `127.0.0.1:<previewPort>/*` | 一致 | `server.ts:190-519`, `session-cookie.ts:194-305`, `local-routes.ts:538-678`, `workspace-preview-gateway.ts:583-680` |
| `WS /ws` | 代码领先（需收口） | 除失效帧外仍接收双向 `kind:"view"` / `"command"` RPC（`websocket-upgrade.ts:211-280`），与 `03 §8.1`「仅推送失效帧」不符（`§4.4`） |
| `GET /conversation-progress/:messageId`, `GET /conversation-progress/executions/:executionId`, `GET\|HEAD\|POST /project-directories` | 代码领先（补记文档） | 工作台活跃 SSE 进度流与目录选择器（`local-routes.ts:142-293,423-536`） |
| `GET\|HEAD /projects`, `GET\|HEAD /project-resources` | 代码领先（待清理） | 无版本重复路由；且 `local-routes.ts:415` 仍返回 `conversationOnlySupported: true`（`§4.4`） |

### 4.2 `/api/v1/*` 全部路由（权威白名单 `http-standards.ts:230-434`）

| 路由分组 | 状态 | 对应 `CURRENT_STATE §4` / 说明 |
|---|---|---|
| `GET /api/v1/{health,runtime,environment,projects}` | 代码领先（补记文档） | `v1-routes.ts:405-574` |
| `POST /api/v1/environment/recheck`; `/settings/{models,search,git-credentials,external-services,routing,ollama,dreaming-policy,finops}`; `/maintenance/{backups,blobs/scan,blobs/recover,version-check}`; `/global-search`; `/works/:id/diff`; `/workspaces/:id/{diff,preview,attachments/upload,files/*,mentions,resolve-mentions,customizations,code-intelligence,background-processes,checkpoints,git/*}` | 一致 | 覆盖宿主配置、运维、工作区文件/Diff/预览/检查点/Git PR |
| `GET\|PUT /api/v1/workspaces/:id/permission-mode`; `POST /api/v1/works/:id/{seal,replacement}`; `POST /api/v1/projects/:id/rebind` | 一致（含局部遗留） | `PUT permission-mode` 委托 `CommandGateway`（GET 仍附旧 `permissionGrants`）；`seal/replacement/rebind` 走 `dispatchWave5CommandWithReceipt` |
| `/settings/{trusted-directories,mcp,plugins,hooks,skills,schedules,notifications,memory}` | 设计领先 | `§4.3`（`V4-S3`）：内容指纹、用户级优先、插件 `agents` 提示、定时任务时区/档位截断/预算/开关、统一 `DestinationOrigin`、迁入 DB |
| `/settings/agent-preferences`, `POST /settings/migrate` | 设计领先 | `§4.3`（`V4-S3`）：全局指令仅 4000 字符且缺 `hostConfigDir/.arbor/MEMORY.md`（16 KiB）；`migrate` 覆盖既有文件且无跳过清单（`domains/09 §3.3`） |
| `/workspaces/:id/terminal{,/session,/stream,/cancel}` | 设计领先 | `§4.4`（`V4-S4`）：缺每条命令与退出码持久化审计（见 §1） |
| `/workspaces/:id/{merge-to-parent,verify,session-action,clarifications,memory/*}`; `/workspaces/:id/blockers/:id/dismiss`; `/projects/:id/verifications/:id/abandon`; `/projects/:id/outcome-unknown/resolve-fallback` | 设计领先 / 代码领先（**`CommandGateway` 旁路**） | 下见 §4.3 详细旁路清单；`verifications/:id/abandon` 存在 Schema 61 触发器 Bug（[#417](https://github.com/marcas-G/Arbor/issues/417)） |
| `GET /api/v1/blobs/:blobId`; `/workspaces/:id/{merge-staging/*,peers,resources/*}`; `POST /api/v1/projects/:id/attention/acknowledge` | 代码领先（补记文档 / 路径微差） | `blobs` 路径为全局 `/api/v1/blobs/:blobId`（`domains/07 §2` 写作 `/workspaces/:id/blobs/:blobId`）；其余为活跃辅助端点 |
| *(缺失)* `/api/v1/workspaces/:id/ide-bridge` | 设计领先 | `§4.4`（`V4-S4`）：目前仅存在于旧路由 `POST /host-workspace/ide-bridge` |
| 旧 `/host-config/*`（14 条）与 `/host-workspace/*`（23 条） | 代码领先（退役/兼容） | 均发 RFC 8594 `Deprecation` 头（除 5 条无 v1 后继）；其中 `/host-workspace/{arena,evals}` 列入 `§4.5`（`V4-S4`）待移除 |

### 4.3 状态变更型 `/api/v1/*` 端点 `CommandGateway` 委托审计

- **规范委托 `CommandGateway`（4 个）**：`PUT /workspaces/:id/permission-mode`、`POST /workspaces/:id/verify`（`mode:"agent"`）、`POST /workspaces/:id/git/prs/:n/address-comments`、`POST /settings/schedules/:id/run`。
- **并行回执包装器（3 个，写 `commands` + `domain_events` 但不经 `CommandGateway.execute`）**：`POST /works/:id/seal`、`POST /works/:id/replacement`、`POST /projects/:id/rebind`（`maintenance-command-dispatch.ts:54-194`）。
- **直接写库 / 旁路 `CommandGateway`（8 组，均登记至 `CURRENT_STATE.md §4.4`）**：
  1. `POST /api/v1/workspaces/:id/merge-to-parent`（直调 `mergeChildWorkspaceToParent`，`v1-workspace-merge-verify-handlers.ts:106`）
  2. `POST /api/v1/workspaces/:id/verify`（`mode:"command"` 直写 `verifications` 与 `verification_evidence`，`v1-workspace-verify-helpers.ts:297`）
  3. `POST /api/v1/workspaces/:id/session-action`（直写 `workspaces`/`cpu_*` 表与 JSON，`v1-workspace-session-clarification-handlers.ts:355`）
  4. `POST /api/v1/workspaces/:id/blockers/:blockerId/dismiss`（直写 `work_blockers`/`work_waits`，`v1-workspace-blocker-handlers.ts:79`）
  5. `POST /api/v1/workspaces/:id/clarifications/[[:reqId/]]{answer,dismiss}`（直写 JSON 与 `work_blockers`/`work_waits`，`v1-workspace-session-clarification-handlers.ts:424`）
  6. `POST /api/v1/projects/:id/verifications/:verId/abandon`（直写 `verifications` 且 `criteria_results = NULL` 违反 Schema 61 触发器，见 [#417](https://github.com/marcas-G/Arbor/issues/417)，`v1-attention-actions-handlers.ts:262`）
  7. `POST /api/v1/projects/:id/outcome-unknown/resolve-fallback`（直写 `domain_events` 与 `work_waits`，`v1-attention-actions-handlers.ts:496`）
  8. `POST/PUT/DELETE /api/v1/workspaces/:id/memory/{dream,index,topics/:slug}`（直调 `WorkspaceDreamingService` 绕过 `TriggerWorkspaceDream`/`UpdateWorkspaceLongTermMemory`，`v1-workspace-memory-handlers.ts:350-549`）

---

## 5. 持久化表与文件存储全量对照（Schema 61）

> `arbor.db` 共 **102** 张活跃表（`PRAGMA user_version = 61`）+ **3** 张辅助运维表（`projection_state`、`p39_migration_block_reports`、`p39_writer_lock`）；2 张旧审批表（`invocation_approvals`、`control_action_approvals`）已于 v32 删除。

| 表 / 文件分组 | 数量 | 状态 | 说明与 v4.0 差距 |
|---|---|---|---|
| 核心聚合、事件、命令、执行、租约、Provider、工具调用、交付、验证、验收、工作树、消息、计划、阻塞、封存与重绑、Semantic-CPU (`cpu_*`)、`workspace_dream_runs`、`workspace_permission_modes`、`outcome_unknown_dispositions`、`arbor_release_lineage` | 69 | 一致 | 注：`verifications` 部分唯一索引代码名 `idx_verifications_one_open` vs `domains/06 §1.4` 写作 `idx_verifications_one_open_work` |
| 内部恢复/对账/投影状态表（P10–P38 `*_attention_*`、`tool_invocation_recovery_*`、`verification_signal_reconciliation_*`、`retry_verification_*`、`legacy_adoption_*` 及 3 张辅助表） | 30 | 代码领先（内部运维/恢复表） | 不属于对外接口，按 `domains/06 §1.2` 保留内部恢复用途 |
| `permission_grants`、`sandbox_policy_decisions`、`sandbox_policy_grant_issuer_provenance` | 3 | 代码领先（`V4-S4` 退役只读） | `§4.4`：有效 `WorkspaceAgent` 记录迁入 `workspace_permission_rules` 后保持只读兼容 |
| `workspace_sandbox_authorizations`、`workspace_permission_rules`、`action_approvals` | 3 | **设计领先** | `§4.1`/`§4.4`：缺 `sshAgentForwarding` 与人类收紧锁；缺 `rule_kind`/`match_mode`/`target_pattern`/`expires_at`；`action_approvals` 缺 5 类审批种类列 |
| *(缺失表)* 扩展信任与指纹、定时任务及运行记录、通知投递审计 | 0（待迁） | **设计领先** | `§4.3`（`V4-S3`）：当前位于 `trusted-workspaces.json`、`cron-schedules.json`、`notification-settings.json` |
| `${ARBOR_DATA_DIR}` 规范文件（`arbor.db`、`daemon.token`、`workspace-memory/`、`workspaces/`、`verification-runs/`、`backups/`、`sandbox-authority/`）及 `hostConfigDir` 凭据/设置文件 | — | 一致（局部路径微差） | 新建实例默认 blob 目录为 `${ARBOR_DATA_DIR}/blobs`（回退 `.blobs`，`runtime-context.ts:81-93`）；另含未入 `03 §5.1` 的 JSON（`finops-budget-settings.json`、`attention-acknowledgments.json`、`clarification-requests.json`、`workspace-session-actions.json`、仓库 `.arbor/lsp.json`） |

---

## 6. 设置项、`ARBOR_*` 环境变量与 `03 §10` 26 项参数全量对照

- **设置分组**：模型部署、搜索与 Git 凭据、角色路由/Ollama、Dreaming 策略、FinOps 预算与 `03 §6`/`§8.1` **一致**（注：`DEFAULT_DREAMING_GUARDRAIL_POLICY.enabled` 默认为 `true`，与 `02 §4.5`「仅用户显式开启」冲突，见 [#418](https://github.com/marcas-G/Arbor/issues/418)）；信任目录、MCP/插件/钩子/Skills、定时任务、通知、项目记忆与 `SettingsPage.tsx` 属 **设计领先**（`§4.1`/`§4.3`/`§4.4`）；全局指令（`4000` 字符 vs `16 KiB` `hostConfigDir/.arbor/MEMORY.md`）与 `migrate`（覆盖既有文件）属 **设计领先**（已补入 `§4.3`）。
- **环境变量**：上下文路径组、控制面认证组、自动备份组、Provider 覆盖组、钩子白名单事件变量（`ARBOR_HOOK_EVENT`/`WORKSPACE_ID`/`TOOL_NAME`）**一致**；`ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` 未在生产包拒绝属 **设计领先**（`§4.2` `V4-S2`）。
- **`03 §10` 全部 26 项数值参数核对**：
  - **23 / 26 一致**：递归深度 `4`、外置阈值 `4 KiB`、预览上限 `400` 字符、草稿本 `32/16,000/256`、长期记忆索引 `200 行/25 KiB`、仓库项目指令 `32 KiB`、技能正文 `64 KiB`、失败步回滚 `6/2/12K`、复位水位 `65%/75%`、单回合轮次 `96`、无工具提炼 `64 KiB`、Dreaming 护栏 `10m/日2次`、定时检查周期 `30s`、交付关口返工 `2`、孤儿验证重排 `2`、`fetch` `2 MiB/30s`、通知重试 `3`、钩子超时 `15s`、Anthropic 缓存断点 `4`、备份保留 `5 份/30 天`、周期备份 `24h/15m`、前端重连 `4 次`、单文件行数 `800`。
  - **3 / 26 设计领先**：① 用户级全局指令上限 `16 KiB`（代码 `MAX_GLOBAL_INSTRUCTIONS_CHARS = 4000` 且无文件加载器，`§4.3`）；② 定时任务有效档位上限 `Ask`（未实施，`§4.3`）；③ 域名审批等待超时 `300s / HTTP 403`（未实现，`§4.1`）。

---

## 7. `03 §9` 路线图 × `CURRENT_STATE.md §4` 双向对齐校验

本次 #412 已消除以下全部孤立项与重叠项，使 `03 §9` 每个路线图条目与 `CURRENT_STATE.md §4` 逐行建立按 `V4-S1`–`V4-S4` 切片的双向映射：
1. **消除 `V4-S1`/`V4-S4` 切片边界歧义**：明确 `ResolveApproval`（含 `Domain` 审批）与 `workspace_permission_rules` 表结构扩展在 `V4-S1` 落地；旧命令退役、`WorkspaceAgent` 授权迁移与前端切换在 `V4-S4` 收尾。
2. **补齐 `03 §9` 原漏列的 `V4-S3` 领域契约项**：`browser` 重分类、定时任务时区、插件 `agents` 提示、全部仓库扩展不可覆盖用户级、全局指令 `16 KiB` 与迁移不覆盖、Dreaming 默认开关。
3. **补齐 `CURRENT_STATE.md §4` 原漏列的差距行**：扩展执行可追溯审计（`domains/09 §2.5`）、定时任务 FinOps 预算约束、Web 终端逐条命令审计、独立验证者运行时写守卫旁路（[#416](https://github.com/marcas-G/Arbor/issues/416)）、非回环 `0.0.0.0` 监听约束、8 组 `CommandGateway` 旁路与 `verifications/abandon` 触发器 Bug（[#417](https://github.com/marcas-G/Arbor/issues/417)）、工具暴露漂移（`inspect_peer_workspace`/`workspace_memory_read`/`assert`/`memory_read`/退役旧控制工具）。
4. **修正 `§4.5` 路径与范围**：标注归属 `V4-S4`，实际路由路径修正为 `/host-workspace/{arena,evals}`，并说明 `model_context_manifests` 仍服务于恢复/备份，仅移除查看器概念。

---

## 8. ≥25%「一致」条目深度源码抽查复核记录

| 维度 | 标为「一致」总数 | 深度复核数 | 复核比例 | 抽查样本与源码依据 |
|---|---:|---:|---:|---|
| **应用命令** | 15 | 12 | **80.0%** | `CreateProject` (`create-project.ts:103-320`), `SteerWork` (`steer-work.ts:123-260`), `AcceptWorkOutcome` (`accept-complete.ts:113-420`), `StopExecution` (`stop-execution.ts:35-116`), `AuthorizeWorkspaceSandbox` (`workspace-sandbox-authorization.ts:69-244`), `RevokeWorkspaceSandboxAuthorization` (`:252-334`), `SetWorkspacePermissionMode` (`set-workspace-permission-mode.ts:54-266`), `RevokeWorkspacePermissionRule` (`revoke-workspace-permission-rule.ts:36-99`), `SubmitHumanMessage` (`submit-human-message.ts:33-260`), `ResumeConversationResponse` (`conversation-response.ts:41-122`), `RetryWorkExecution` (`retry-work-execution.ts:102-250`), `StartWorkspaceVerification` (`start-workspace-verification.ts:91-210`) |
| **模型工具** | 34 | 17 | **50.0%** | `read@2` (`tools/read.ts:1-90`), `glob@1` (`tools/glob.ts:15-100`), `grep@1` (`tools/grep.ts:27-100`), `write@1` (`tools/write.ts:26-120`), `multi_edit@1` (`tools/multi-edit.ts:36-89`), `delete@1` (`tools/delete.ts:38-105`), `shell@3` (`tools/shell.ts:99-160`), `background_process@1` (`tools/background-process.ts:7-100`), `fetch@1` (`tools/fetch.ts:117-160`), `load_skill@1` (`tools/load-skill.ts:156-298`), `transform@1` (`transform-ops.ts:1-160`), `read_blob@1` (`warm-executor-tool-dispatch.ts:435-519`), `mcp__*` (`mcp/client.ts:280-488`), `mem@1` (`semantic-cpu.ts:125-203`), `workspace_memory_read@1` (`semantic-cpu.ts:205-243`), `guide_child@1` (`w2w.ts:254-391`), `review_delivery@1` (`w2w.ts:393-653`) |
| **HTTP 路由组** | 28 | 9 | **32.1%** | `/auth/{exchange,logout}` (`session-cookie.ts:194-305`), `POST /commands` (`server.ts:90-145`, `external-submission.ts:310-490`), `POST /views/:view` (`local-routes.ts:593-646`), `PUT permission-mode` (`v1-permission-diff-handlers.ts:386-406`), `POST verify` (`v1-workspace-merge-verify-handlers.ts:356-411`), `POST address-comments` (`v1-workspace-pr-feedback-submit.ts:109-136`), `/preview` (`v1-preview-handlers.ts:87-266`), `/seal\|replacement\|rebind` (`v1-maintenance-sealing-handlers.ts:443-560`), `/settings/models` (`v1-external-service-handlers.ts:325-481`) |
| **持久化表** | 69 | 20 | **29.0%** | `commands`/`command_attempts`/`domain_events` (`command-store.ts`), `verifications` (`v61-long-horizon-autonomy.ts:100-170`, 抽查发现 `abandon` 触发器 Bug), `workspace_permission_modes`/`outcome_unknown_dispositions`, `arbor_release_lineage`/`work_sealing_records`/`project_directory_rebind_audit` (`v59`), `cpu_*` 8 表 + `workspace_dream_runs` (`v60`), `cpu_warm_sessions` (`v61`), `model_context_manifests`/`provider_turns`/`provider_attempts` |
| **设置与 §10 参数** | 28 | 10 | **35.7%** | `MAX_WORKSPACE_DEPTH=4`, `INLINE_MAX_BYTES=4096`/`PREVIEW_MAX_CHARS=400`, `WORKING_NOTES` `32/16000/256`, `DIRTY_STEP_FLUSH` + 复位水位 `0.65/0.75`, `MAX_TURNS=96`, `fetch` `2MiB/30s`, `MAX_ANTHROPIC_CACHE_BREAKPOINTS=4`, 自动备份 `24h/15m/5/30d`, 交付关口返工 `2`/孤儿重试 `2`, 钩子 `15s`/Webhook `3`/WS 重连 `4`/行数 `800` |
