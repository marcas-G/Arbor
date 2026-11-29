# P13 — 06 Acceptance

**Owns:** P13 验收标准与 completion 定义
**Baseline:** DID v1.15 G1–G4 · DID v1.17 TR-WPU-A visual successor · contracts `00`–`05` · FT-DG-02 additive amendment

## 1. End-to-end acceptance story

一个操作者在浏览器中：打开同源托管的 Arbor Web → 提供 token 认证 →
看到 responsibility tree（含 subtree attention 冒泡）→ 下钻某 workspace
detail → 看到其 pending formation proposal → 以 RecordDecision 表单 Approve
（绑定 exact proposal revision）→ 收到 Committed receipt → 稍后经 WS
invalidation 看到树/详情 refetch 出新 child workspace → 对其 outcome 以
AcceptWorkOutcome 表单验收 → 对仍在执行的 activeExecution 以
StopExecution 紧急停止控件（显式确认）中止 → 全程未见 SelectCurrentWork
选择控件与任何 chat 输入框；拔掉 token 后所有命令得到 `unauthenticated`
Problem 呈现。

### F22 — completed Work remains publicly inspectable

After a Work receives its exact Parent Acceptance and `CompleteWork` commits,
open the same `/p/:projectId/workspace/:workspaceId/work/:workId` URL and
render its canonical Completed lifecycle, objective, and the accepted
same-revision PASS Verification/Acceptance details. Repeat after daemon
restart. Also verify `Open + acceptedResult` remains “已验收、待完成”,
Cancelled remains canonical Cancelled, and absent versus foreign target
identities produce the same typed `projection/work-not-found` / HTTP 404
presentation with no target facts. WorkPage consumes P10 Work Detail; it does
not reconstruct lifecycle from `workspace-detail.currentWork/pendingWorks`.

## 2. Exit criteria matrix

| # | Criterion | Evidence（机械化） |
|---|---|---|
| EC-1 | `pnpm check` 全绿（含 web build + web tests 并入根编排） | root `pnpm check` exit 0 |
| EC-2 | `apps/web` 零禁依赖（硬要求 1） | architecture test：按 `@arbor/*` 白名单实现——`@arbor/api-contracts` 唯一允许；禁止 `@arbor/domain` / `@arbor/application` / `@arbor/projection-runtime` / `@arbor/adapters/*` / `@arbor/ports` / 其余一切 `@arbor/*` 与 `apps/*` 源码引用 |
| EC-3 | 10 个 frozen view 均有 fixture/render coverage（硬要求 2） | render tests：10 view × (typical / minimal / unknown-enum) |
| EC-4 | Problem DTO 主要 typed failures 明确 UI rendering（硬要求 3） | render tests：六 category（unauthenticated/forbidden/not-found/invalid-request/stale/其他503）+ `TerminalRejected` 内联态 |
| EC-5 | WS invalidation → server refetch，不自行 replay（硬要求 4） | 单测：帧处理只触发 refetch、cache 无事件性写入；e2e：invalidation 后数据来自 server 响应 |
| EC-6 | 命令一律经 `/commands`，暴露集合 == `02` Human-actionable 十六项（accepted sandbox addendum；硬要求 5） | UI command catalog 常量 + 机械测试：表单可达命令集合相等；architecture test：写路径白名单（`01` I3） |
| EC-7 | `SelectCurrentWork` 无人工选择控件（`02` §4） | 测试：runnable/current 呈现组件不含 command 发起；catalog 不含该 type |
| EC-8 | `SendMessage` 无 chat 控件（`02` §5） | 测试：transcript/detail 视图无消息输入；catalog 不含该 type |
| EC-9 | Search 保持 out-of-v1（硬要求 6） | 测试：无 search 端点调用/输入；architecture test：无 `/search` 类路径 |
| EC-10 | design tokens 单一来源、组件无字面量 | token 模块唯一 + 扫描测试（色/字号字面量仅存在于 token 文件） |
| EC-11 | dev proxy 与 prod 同源托管可用 | e2e：daemon 托管 dist，浏览器冒烟（story §1 路径）+ `/assets/*` cache 头 |
| EC-12 | 前端依赖 exact pin、无未批准依赖 | 依赖清单测试：pin 集合与 `05` §4 一致；无额外 runtime 依赖 |
| EC-13 | TR-W1/TR-W2 落地且传输语义未漂移 | WS 帧测试（invalidation 帧形状、无 payload）；static 服务测试（无 API 语义）；P12 `10` 既有测试不动绿 |
| EC-14 | 无 open P13 Design Gap | gap gate（planning 复核） |
| EC-15 | 首次模型配置只允许真实连接成功后保存并进入工作台；失败不保存、不泄露 key、不放行 `/commands` 或 WS；成功后自动重载并可继续普通工作流 | 独立安装包 + 真实 Chromium：配置前门禁、失败保留表单、成功保存/重载/运行时实例变化、重载后普通视图与命令恢复；架构测试只允许精确 `/model-setup` host 例外 |

## 3. 完成定义

```text
P13 COMPLETE = EC-1..EC-15 全 PASS
P13 FORMALLY CLOSED = result record（planning/results/P13.result.md）
                      + AGENTS.md / 合同索引状态同步 + 工作区 clean
```

## 4. Phase 完成阻塞项（closing 前保持显式）

```text
1. Command → UI exposure policy matrix（`02`）落地为机械可验的 UI catalog
2. WS invalidation（TR-W1）双向闭环：server 推送 + client refetch
3. 同源托管（TR-W2）生产可用
4. design token system（`04`）全组件覆盖
5. 六条硬要求全部机械化 evidenced（EC-2/3/4/5/6/9）
```

## 5. Must Not Decide

- 不决定 P14 chat 语义；
- 不决定新 view / Search；
- 不决定矩阵类别变更（U-2）。

## Accepted Native OS Sandbox browser acceptance

Add a browser story proving the human may inspect the exact current profile,
variant, provider/network fields where applicable, revision, expiry and
Committed/Unavailable/NeedsDecision status;
select a profile and submit only through authenticated `/commands`; explicit
`FullAccess` requires confirmation. Prove model-originated input cannot
submit or change policy, ordinary approval does not widen the profile, and
provider failure displays the fixed safe Attention/503 state without a spawn
or TrustedLocal fallback. Verify restart/refresh reconstructs the same
durable status, and no host path, environment value, network destination or
provider diagnostic is displayed. This additive contract does not reopen P13
completion or claim implementation evidence.


## V21 final Native Sandbox UI qualification

Assert the exact human-only policy variant chooser and explicit FullAccess
high-risk confirmation; no automatic fallback, profile widening by approval or
model-originated policy submission. Test NeedsDecision vs Committed/Unavailable
status, precondition refetch after stale terminal receipt, immutable policy
revision and no silent old-receipt mutation. Test SandboxPolicySummaryTooLarge
as HTTP 200 TerminalRejected inline message (no Problem/409, no truncation and
no sensitive details). Provider failure shows fixed safe summary/503 or current
P9 Unavailable Attention without spawn; no browser timer/poll retry. Policy
required is NeedsDecision, not provider-unavailable/503. RecoveryBinding
failure Attention has immutable intent_at, safe summary and no repair action.
No raw paths, target refs, hashes, env values, provider diagnostics or broker
responses are rendered.

## Accepted Sandbox Policy Candidate Read Model V5 browser qualification

Add browser/process coverage for the existing Workspace Detail candidate
read, with no new route or command:

- Initial exact active Execution with a verified pending P4/P3 requirement
  renders the coherent candidate list and common preconditions; singular
  preconditions are absent when the candidate read is present.
- Human selection maps existing common fields, only the selected candidate's
  profile-specific handle digest, and selected variant to
  `/commands`; `candidateId`, candidate list/reason and evidence refs are not
  submitted. OsEnforced includes its exact registry pair and matching
  NetworkPolicy mode; TrustedLocal omits registry fields and requires the
  existing high-risk confirmation.
- Commit a TrustedLocal decision, change only the provider registry within
  the full V2 bundle, and verify Workspace Detail becomes NeedsDecision with
  a refreshed candidate read and requires an explicit human choice. Do not
  display a provider-unavailable state or imply TrustedLocal is OS-enforced.
- A command based on the old candidate read receives the existing durable
  stale receipt; only after invalidation/refetch of the whole candidate list
  can the human choose again, including when the `candidateId` is unchanged
  but that candidate's digest differs.
  No automatic selection, submit, polling, retry, dispatch or spawn occurs.
- Candidate list rendering uses only safe exact provider/profile/network
  fields and candidate IDs; no paths, target refs, invocation/binding proof,
  qualification evidence refs or diagnostics are exposed.

These are contract qualification requirements, not implementation evidence;
this design landing runs no tests and changes no database or migration.

V6 additionally qualifies initial and refreshed candidate reads against the
same complete current boundary/ownership barrier: an owned mount can yield
distinct ReadOnly versus WorkspaceWrite/FullAccess digests; without a claim,
ReadOnly and WorkspaceWrite may share a digest. The selected digest alone maps
to the unchanged P1 expected field. Missing or inconsistent source projection
returns a typed failure with no partial list. Candidate IDs, order, safe
presentation and separate TrustedLocal confirmation remain V5.

## Accepted first-run model setup browser acceptance (2026-11-14)

Using a fresh install/data directory, the browser first sees the model setup
gate and no business Workbench. Before configuration, HTTP business views,
`/commands` and WebSocket business frames are rejected before core dispatch.
The user enters an HTTPS OpenAI-compatible endpoint, model name and key; the
server performs one real Chat Completions connection check. A rejected or
malformed response leaves no configuration or secret file and renders only a
fixed safe error. The key is absent from DOM responses, logs, runtime status
and saved JSON configuration.

After a successful check, the private secret and configuration are atomically
saved, the daemon finishes its current resource scope and re-executes the same
entrypoint, and the browser observes readiness for a new runtime instance. The
normal Workbench, project selection, `/commands`, WebSocket views and a real
model response then become usable without a terminal command. Reopening the
same installation shows the configured state and does not show the setup gate.

The acceptance uses no fake provider, direct database write, pre-authorized
command or test-only process path. It does not qualify shell/build execution;
that remains a separate Linux Native OS Sandbox gate.

## Accepted Option A selector qualification (2026-10-20)

For each OsEnforced V2 candidate, verify the displayed
`providerId/providerVersion/capabilityRevision` is exact and the human's
selection maps all three values to the closed P1 OsEnforced request. Two
candidates that differ only by `capabilityRevision` remain distinct and
selectable; neither `candidateId` nor list order is submitted or used to infer
the selector. The P1 semantic fingerprint/receipt uses handler schema 2 for
new requests. An exact previously stored schema-1 receipt replays unchanged;
a legacy-shaped request without such a receipt receives the current-schema
durable `SandboxAuthorityUnavailable` rejection and creates no decision/event.
Stale registry/bundle refs retain the existing stable stale receipt. No
browser auto-selection, fallback or provider execution is part of this UI
qualification. This design landing does not run browser tests or authorize
implementation.

## Accepted pre-intent CandidateRead bootstrap qualification (2026-10-21)

The same existing Workspace Detail candidate view is shown when P4 has
returned the nonterminal `ApprovalRequired` pause, P3's exact Executable
Action remains Pending, and the exact P4 approval is Pending/unconsumed. P13
exposes only the existing safe candidate DTO; no P3
action, approval, ToolInvocation, RecoveryBinding or source-provenance
identifier is rendered. Human order is policy selection/DecideSandboxPolicy
first, then the existing ResolveExecutableApproval command. The candidate
view neither creates nor consumes approval, and no automatic selection/
submission occurs. P1 checks immutable approval expiry against trusted
transaction time at commit.

The existing stale HTTP 200 receipt handles `ActionRevision` and
`ExecutableApprovalRevision` with one fixed generic stale/refetch message.
P13 refetches through the existing invalidation/explicit-refetch path, never
replays the old selection, and never displays revision numbers or expiry
details. UI qualification must include time-only approval expiry with
unchanged row revision and dual Action/approval mismatch; the latter always
uses the stable P1 Action-first safe field. P9 terminal behavior is unchanged.

## v1.0.0 frontend experience and contract supplement (TR-WPU-V1)

Accepted under `ACCEPT_V1_FRONTEND_EXPERIENCE_AND_CONTRACTS`; proposal SHA-256 `f38d3db121fd0b5859b8c80ea244c3f71890a116cbdbdf71c32fe0dd9a03626b`.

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

#### 6. 验收与一致性要求（归属 P13 `06`）

- 提案签批并应用精确 `landing.patch` 后，`pnpm lint`、`pnpm typecheck`、`pnpm architecture`、`pnpm check:source-lines`、`pnpm test`、`pnpm --filter @arbor/web build`、`pnpm --filter @arbor/web test`、`pnpm test:ui` 与 `pnpm check:release` 必须全绿；
- 新增自动化单测与真实 Chromium 桌面/移动端（`1440×900` & `390×844`）、双主题（浅色 & 深林暗调）、双语（`zh-CN` & `en`）回归验证：零 CJK `□□□□□` 豆腐块、零 WCAG AA 对比度违规、零 `< 24×24px` 复选/单选热区、零裸后端内部代号落入 DOM、以及“网络未确认时修改审批选项绝不误发旧载荷”的严格幂等保护。
