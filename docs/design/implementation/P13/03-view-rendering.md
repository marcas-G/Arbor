# P13 — 03 View Rendering & Problem Presentation

**Owns:** 10 个 frozen view DTO 的呈现契约、fixture/render coverage、Problem 呈现
**Does not own:** view 语义/形状（P10 `05` / api-contracts，frozen）

**FT-DG-02 additive rendering amendment (2026-10-08):** render the
P10-owned `work-detail` DTO; this does not reopen P13 or alter command,
transport, or canonical lifecycle semantics.

**RAI-DG-02 additive rendering amendment (2026-10-25):** render the P10-owned
`TerminalProviderFailure` and `TerminalProviderFailureIntegrity` source/code,
fixed summary, occurredAt, target and exact Work revision without client-side
inference. The only recovery affordance is the existing Steer form pre-bound
to server-supplied `workId + revision`; no Retry button, timer, automatic
submission, Provider-config mutation or client authority is added. Unknown
future codes retain the ordinary unknown-enum presentation rule.

## 1. 通用规则

1. 渲染输入**只有** `ViewResponseMap[V]` DTO（+ Problem）；组件不得接受
   其他来源的数据构造 view 内容（`01` I2）。
2. DTO 字段语义按 api-contracts 注释原样呈现；**未知枚举值**（如未来的
   `WorkspaceStatusLabel` / `AttentionSource` / severity 扩展）原样展示 +
   muted 样式，不映射不丢弃（`01` I5）。
3. `null` / `undefined` 可选字段 = "未发生/不适用"，呈现为空位，不呈现为
   零值或 false。
4. 时间戳（ISO string）本地化呈现 + 原始值可查（title/展开）。

## 2. 十视图呈现契约

| ViewId | 主呈现 | 关键组件语义 |
|---|---|---|
| `responsibility-tree` | 缩进树（root 顶部；depth 参数控件）；节点卡 = name + `WorkspaceStatusLabel` 徽章 + `subtreeAttention`（attention/actionRequired 计数，>0 高亮）+ `currentWork.objective` 摘要 + `usageSummary`（tokens/cost；cost=`Unknown` 原样呈现 "unknown"，≠0） | 节点点击 → `workspace-detail` 下钻（本文件 §4 导航） |
| `attention` | 按 severity 分组列表（ActionRequired 在前）；行 = source 徽章 + summaryRef + occurredAt + target 链接；terminal Provider 行显示闭集 failure/integrity code 与 exact Work revision | 行点击 → 目标 workspace 下钻；`AttentionSeverity`/`AttentionSource` 未知值原样（I5）；terminal Provider 只链接既有 Steer，无盲重试 |
| `workspace-detail` | 单 workspace 全景：responsibility 摘要、boundary、currentWork、pendingWorks 列表、executionSummary、dependencies 表（state 徽章 + satisfiedBy 链接）、inboxUnconsumed 计数列表、verification（criteriaResults 表：required 标记 + verdict 徽章 + evidenceRefs；acceptance 块）、auditTimeline（sequence + eventType + at，mono） | 各 ID 链接跳转对应下钻；`pendingWorks` 行**不是**选择控件（`02` §4）；activeExecution 卡带"停止该执行"紧急控件（`02` §2 StopExecution，显式确认） |
| `work-detail` | 精确 `{projectId, workspaceId, workId}` 的只读 Work 页面：objective/why/completionExpectation、revision、canonical lifecycle；有精确绑定时呈现 Acceptance 与 PASS Verification 摘要；有当前 Blocked WorkEpisode 时显示 safe denial facts；有 RAI-DG-02 源时显示闭集 Provider/integrity code、occurredAt 与 exact revision | `Open + acceptedResult` 呈现“已验收、待完成”；`Completed` 呈现“已完成”；`Cancelled` 呈现已取消；Blocked/terminal-Provider explanation 仅来自精确 canonical proof；证据明细仍由 Verification view 提供；不从 Workspace/Session 推断生命周期 |
| `current-work` | 单卡：objective + status + activeExecution（executionId + admittedAt）；`null` → 空态"无当前工作" | 空态不得提供"去选择"动作（`02` §4） |
| `verification` | criteriaResults 全表 + evidenceRefs + acceptance 状态块 | verdict 徽章三态 + 未知值原样 |
| `dependency-view` | 依赖行表：consumer → binding → state → satisfiedBy；project 范围与 workspace 范围两个查询形态（DTO req 二选一） | state 徽章；行内无任何变更动作（变更走 `02` 矩阵，v1 无 dependency 类 Human-actionable） |
| `transcript` | 游标分页列表：kind 徽章 + summaryRef + at；`nextCursor` → "更早"分页 | 只读；不提供输入框（chat = P14+，`02` §5） |
| `usage` | groupBy（workspace/subtree/project）切换 + 行表（tokens/cost/turns） | cost `Unknown` 原样（P12 `04` TR-5）；合计只在 server DTO 提供时呈现，**不在浏览器聚合**（I2） |
| `inbox-view` | unconsumed 列表：kind + summary + watermark；消耗态由 server 呈现于后续 refetch | 无"标记已读"类动作（无对应 Human-actionable 命令） |

### Fixture/render coverage（硬要求 2）

每个 view 至少 3 个 fixture：**typical**（全字段）、**minimal**（仅必填/
空集合/`null` 可选）、**unknown-enum**（含未识别枚举值）。render test
断言：关键字段出现、未知值原样、空位语义（§1.3）。

## 3. Freshness 与 refetch

1. 初次进入视图：普通 query；收到 invalidation（TR-W1）后 refetch 同一
   `(viewId, request)`，可附 `FreshnessRequirement` barrier（P10 freshness
   机制，请求形状由 api-contracts/transport 定义）。
2. `projection/stale` Problem（category `stale`）→ 呈现"数据滞后"态 +
   重试动作；不静默吞掉（`03` §5）。
3. 视图卸载即取消在途请求；重入时以 server 响应为准（无本地合并）。

## 4. 导航与信息架构（v1）

```text
顶栏：brand + project 切换（projectId 输入/记忆）+ token 状态
主导航：Tree · Attention · Usage
下钻：tree/detail/attention → workspace-detail；detail 内 ID 链接
      → work-detail / verification / transcript / dependency-view / inbox-view
命令区：detail/attention 上下文中的 governance 动作
      （RecordDecision / SteerWork / AcceptWorkOutcome / StopExecution /
       Grant|RevokePermission / RetryVerification；`02` §2）
```

Blocked Work Detail itself does not provide an Agent retry or projection-clear
button. Recovery guidance points to the existing human/Parent `SteerWork`
boundary or later WorkEpisode; `resolve_work_blocker` is a WorkEpisode-only
control and requires exact later successful-action evidence.

路由为纯 UI 状态（URL path/query），不属于任何 server 语义。

## 5. Problem DTO 呈现（硬要求 3）

按 `category`（frozen Problem 词汇）给出**明确 UI treatment**；`code` /
`safeDetails` / `correlationId` 原样展示于详情展开：

| category | HTTP | UI treatment |
|---|---|---|
| `unauthenticated` | 401 | 全局"未认证"态：token 输入/重连；屏蔽内容区 |
| `forbidden`（含 `authority/denied`） | 403 | 明确"权限拒绝"面板：code + `safeDetails.reason`；**不做**客户端预权限判断 |
| `not-found` | 404 | "对象不存在"空态 + 返回导航 |
| `invalid-request`（含 `transport/*`、`projection/invalid-request`） | 400 | 表单错误态 / 请求构造错误提示；`safeDetails` 展开 |
| `stale`（`projection/stale`） | 409 | §3.2 |
| 其他（`projection/unavailable` 等） | 503 | "服务不可用"态 + 重试（按 `retryDisposition` 呈现可/不可重试） |

- `CommandReceiptView` `TerminalRejected` → 命令面板内联错误（rejection +
  correlation 信息），表单保持可改可重提（新 commandId）。

## 6. Must Not Decide

- 不决定 view 语义/新 view/Search；
- 不决定 status label / severity 的再映射表（原样呈现）；
- 不决定命令结果之外的业务推断（如"rejected 后应该……"的下一步编排）。

## 7. Verification

`06` EC-3（10×3 fixtures render coverage）、EC-4（六 category Problem
render tests + TerminalRejected 内联态）。

## Accepted Native OS Sandbox rendering

Render P10's optional `WorkspaceDetail.executionSummary.sandboxPolicy`
fields as the exact current variant/profile, provider where applicable,
network mode where applicable, policy revision, expiry and
Committed/Unavailable/NeedsDecision state. Render the
`SandboxProviderUnavailable` Attention row with its fixed safe summary and
Execution Workspace target. Do not display host paths, provider diagnostics,
network destinations, environment values or operator-config secrets. Render
`FullAccess` as an explicit high-risk choice requiring separate confirmation;
never infer or select it from provider failure. Render the existing
`sandbox/provider-unavailable` 503 Problem as the standard unavailable state
and keep the Work visibly blocked; no browser retry may bypass the human
command route.

## Accepted V21 derived RecoveryBinding Attention rendering

Render the P10 `SandboxRecoveryBindingFailure` ActionRequired row on its exact
Execution Workspace with the fixed safe summary “Sandbox recovery binding
evidence is missing or invalid; execution is paused.” Use the supplied
immutable `occurredAt` (sourced from `tool_invocations.intent_at`) and stable
`attentionFactId`; repeated query results render identically. Never expose
RecoveryBinding hash/bytes, arguments, resolved regions, host paths or parser
diagnostics. The row is not dismissible and has no repair/rebind control. A
corruption Problem from malformed binding-hash format or invalid intent time
uses the existing corruption rendering; the UI must not fabricate a row or


## V21 policy status and large-summary rendering

Render NeedsDecision as a required-human-policy state distinct from provider
Unavailable and success; show safe preconditions and refetch through existing
Workspace Detail when CAS rejection says inputs changed. Never auto-select a
profile/provider/network policy or reuse stale refs. FullAccess is explicitly
labelled TrustedLocal/Unconfined, high risk, requires affirmative separate
confirmation and is never fallback after OS provider failure. Do not describe
it as OS-isolated or T3 Supported.

Render durable SandboxPolicySummaryTooLarge as the existing HTTP 200
TerminalRejected CommandReceiptView inline hint with no raw fields, no Problem/
409 and no truncation. User reduces policy inputs and submits a fresh
CommandId. Provider unavailable renders fixed safe Attention/503 state, keeps
Work visibly blocked and has no auto-retry/spawn; wait for existing WebSocket
invalidation or explicit manual refetch. Policy-required interruption displays
NeedsDecision without provider-unavailable label or 503. RecoveryBinding
failure Attention has fixed safe summary and immutable intent_at, with no
repair/rebind UI.

## Accepted Sandbox Policy Candidate Read Model V5 rendering

When Workspace Detail supplies `sandboxPolicyCandidateRead`, render its
current safe choices instead of treating the omitted singular
`sandboxPolicyPreconditions` as unavailable. The common preconditions are
read-only CAS context; they do not select a profile or provider by themselves.
Render each OsEnforced option from its exact providerId/version,
profile, and networkMode; render TrustedLocal as explicit
FullAccess/Unconfined and high risk, with the existing separate affirmative
confirmation. Never present TrustedLocal as an OS-isolated choice or fallback.

The human supplies the existing V21 P1 fields after selection: copy the exact
common preconditions and only the selected candidate's
`sandboxHandleBindingDigest` to P1's existing
`expectedSandboxHandleBindingDigest`. Add the OsEnforced registry pair only
for that variant and submit the existing NetworkPolicyV1 matching the selected
networkMode.
Do not submit `candidateId`, candidate reason/list, evidence refs, or any
provider diagnostics; candidate IDs are UI identity only. There is no
automatic choice or submit. On `StaleSandboxPolicyInputs`, wait for existing
invalidation or an explicit refetch, replace the stale candidate list, and
require a new deliberate human choice even if the refreshed option has the
same `candidateId`. Discard the whole stale read; never implicitly reuse or
resubmit it. After any V2 bundle child changes,
including registry-only changes while a TrustedLocal decision is committed,
show NeedsDecision and require explicit reapproval without implying an
OS-provider dependency for TrustedLocal.

## Accepted Option A exact provider selection (2026-10-20)

Under `ACCEPT_P10_P1_OS_PROVIDER_TUPLE_SELECTION_OPTION_A`, fixed proposal
SHA-256
`02D2687AA87D6E2B08D06090F293961CCBCFDFF884B6348872D42AFAA59B3013`,
P13 renders the safe `capabilityRevision` alongside providerId/providerVersion
for each OsEnforced V2 candidate so distinct supported capability tuples are
deliberate, distinguishable human choices. On submission, P13 copies the
selected candidate's exact `providerId`, `providerVersion`,
`capabilityRevision`, profile, matching NetworkPolicy mode, existing registry
pair, common CAS fields and selected handle digest into the P1 OsEnforced
request. It never submits `candidateId`, currentHost, evidence refs or
qualification details. There is no auto-selection, nearest-version choice,
fallback or local authority; stale/refetch behavior is unchanged.

## Accepted pre-intent CandidateRead bootstrap (2026-10-21)

When the exact active Execution has a Pending P3 Executable Action and its
existing P4 Executable approval is Pending/unconsumed after the nonterminal
`ApprovalRequired` pause, P13 renders the same `sandboxPolicyCandidateRead`
variants and common preconditions from Workspace Detail. No ActionId,
ApprovalId, P3 input hash, P4 invocation/binding or source digest is rendered.
The human deliberately submits the existing DecideSandboxPolicy fields first;
P13 does not create or resolve the approval and adds no command or route. The
human then resolves the exact existing Executable approval through the
existing Inbox command. The first P4 invocation intent/approval consumption
continues to use the existing atomic claim transaction.

P1 safe stale fields `ActionRevision` and `ExecutableApprovalRevision` use
the existing generic stale/refetch summary. P13 refetches only through its
existing invalidation/explicit-refetch behavior, requires a deliberate human
choice, and never auto-submits the old payload. The approval expiry detail and
revision numbers are not displayed. No provider diagnostic, host path, target
ref, source digest or secret is added to the view.

## Accepted F18 Verification criterion projection (DID v1.58)

For each Verification view, P13 renders the canonical snapshot status without
inference. `Pending` and `UnavailableLegacy` show the frozen mission criteria
with `Unknown`; `Available` shows the exact stored criterion verdicts in
mission order; `NotApplicableOrphaned` shows the exact empty list. The
Available projection must be complete, ordered and criterion-identical to the
mission. Corrupt or mismatched Available state is a typed projection failure,
never an Unknown fallback. Stored results must be non-null and include exactly
one result per mission criterion, in order, with matching criterion ID,
requirement and required flag. Duplicate, malformed or evidence-mismatched
results are typed failures. Evidence IDs remain on the existing evidence
surface; the read model does not synthesize them. Workspace-detail Open
Verification remains Pending/Unknown. The rendered criterion verdict grants
no authority and does not change Acceptance.

## v1.0.0 frontend experience and contract supplement (TR-WPU-V1)

Accepted under `ACCEPT_V1_FRONTEND_EXPERIENCE_AND_CONTRACTS`; proposal SHA-256 `1ed99a2174a609f63f3eb24342656e9846224a3717829aece0946091b2a354fe`.

This supplement owns only the frontend presentation, client-boundary, token, dependency-pin, i18n, and browser-acceptance clauses assigned to this document. It adds no browser authority, domain interpreter, optimistic turn fabrication, or backend runtime change.

#### 4. 视图呈现、双语国际化与治理交互契约（归属 P13 `03` & `06`）

1. **中/英双语国际化（`zh-CN` / `en`）与术语/ID 降噪**：
   - 客户端原生内置完整的简体中文（`zh-CN`）与英文（`en`）类型安全字典，首次打开匹配浏览器语言，支持顶栏与设置页即时无刷新切换。
   - 中文词典内 `Workspace` 实体名称**全站统一为“工作区”**（主工作区、子工作区、工作区详情、按工作区统计用量），淘汰“责任”与名词化的“分工”。
   - 所有已知闭集枚举（状态、生命周期、验证结论、`AttentionSource`、沙盒策略与权限能力）必须 100% 经类型安全字典映射呈现，严禁内部工单代号或已知英文枚举直接裸露于主视觉；未来未知扩展枚举值遵循安全兜底展示（muted 样式 + 在可展开“技术详情 / Technical Details”中保留原始字面量以满足未知值可查性）。`ws_` / `wrk_` / `exe_` / `ver_` 等机器长 ID 默认收进一键复制短标识胶囊或可展开技术详情，工作区与工作详情页以人类可读名称作为主标题。
2. **权威阶段渲染、3 档权限、流内透明审批与自愈卡片**：
   - `WorkProgressView` 直接渲染服务端 `WorkDetail` 投影提供的权威流程阶段（含 `blockedEpisode` 与 `terminalProviderFailure`），前端不再跨多视图拼装推断；`WorkspacePage` 验证标签页按当前 `workId` 查询精确 `verification` 视图；移除沙盒授权表单对 `providerId === "linux-bwrap"` 的客户端硬编码过滤。
   - 呈现工作区 `Plan / Ask（默认）/ Bypass` 3 档权限胶囊切换器（切入 `Bypass` 需二次确认弹窗，超上级上限档位显示锁定原因）及可读授权规则列表 + 一键撤销；需要有限到期时间的表单统一采用快捷时长（`1h / 8h［默认］/ 24h / 7d` + 自定义日历时间）。
   - 当前活跃任务触发 `Ask` 审批时，在对话/执行流底部内联渲染未脱敏的透明审批卡（真实 `command`、`cwd`、外部目标，提供“批准本次 / 本工作区记住此类操作 / 拒绝并附修改意见”三键），与全局 `QueuePage` 汇总保持一致；针对 Linux 沙箱缺失、`OutcomeUnknown`、Provider 阻塞、只读封存历史 Work/Project 四类阻断态渲染就地恢复动作卡。
   - 呈现工作区沙箱 Web 服务受控本机预览控制卡（标明归属工作区、独立隔离 Origin 打开与停止同步关闭）、Work 详情与验收面板内的多文件树 + Unified/Split 语法高亮 Diff 查看器（同屏并列独立验证器命令、退出码与日志摘要），以及设置页备份恢复与手动版本检查面板（零静默后台轮询）。
3. **命令提交安全状态机与分层治理容器**：
   - `useCommandSubmission` 严格区分两类失败：`non-retryable` Problem 立即释放 `commandId` 与挂起载荷，保持表单可改可重提（`failed-editable`）；`retryable` 或网络未确认失败进入 `retry-locked`，锁死全部表单输入防止修改后静默重发旧载荷，仅提供“重试原请求”（同 `commandId`）与“放弃并重新填写”（先刷新视图并提示原请求未确认，再释放旧 `commandId`）。
   - 轻量高敏确认（紧急停止、`Bypass` 开启确认、项目归档）采用居中 `Dialog`（2 步完成）；带输入或审阅内容的治理面板（纠偏、成果验收、授权设置）采用右侧滑出 `Sheet`（移动端全屏），不在页面 `<header>` 内联挂载大表单。
