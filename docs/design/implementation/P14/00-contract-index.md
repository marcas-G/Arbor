# P14 — Contract Index — Chat-First 主工作区对话面

> [!NOTE]
> **历史阶段档案（Superseded by Design v2.0）**：本目录记录早期分阶段建设时期的契约快照，仅供历史溯源与既有门禁锚点查阅。当前生效的规范契约已统一归并至 [03-detailed-implementation-design.md](../../03-detailed-implementation-design.md)（v2.0）及按领域划分的 [implementation/domains/](../domains/)（总索引见 [implementation/README.md](../README.md)）。

**Phase:** P14 · **Baseline:** DID v1.16 (G-A–G-F), successors DID v1.17, v1.24/P17, v1.28 EGP and v1.40 AH7-DG-02 · **Status:** FROZEN with recorded supersessions

## Accepted AH7-DG-02 P39 startup boundary (DID v1.40)

Accepted logical proposal SHA-256:
`D0A43BCDF3F95424BE7167B49D2170917B7605EE1E498A2601F2FFFB3DD6940B`;
accepted physical supplement SHA-256:
`D2FF13087BB7A1BC5C9D422B4D5CEDE56689F83E765F96615FE13561CE5D446C`.
P14 `02` owns the process-startup refusal boundary: a P39-blocked primary DB
cannot start the conversation/execution runtime or admit new AgentLoop work.
P14 `05` records the deployment qualification seams. P1 owns the migration
CLI/sidecar mechanics; P14 adds no new user-facing repair, chat message,
synthetic response or manual settlement for an isolated legacy database.

## Doc map

| Doc | Owns |
|---|---|
| `01-human-message.md` | `SubmitHumanMessage` 命令语义、payload/前置/拒绝、`HumanMessageSubmitted` 事件、persistence/DDL、幂等 |
| `02-conversation-execution.md` | deterministic conversation trigger、exact `ConversationResponseEpisode(messageId, jobRevision)` admission、one-active-main 排队、exact-once logical response、AgentLoopStep→ResponseJob convergence、crash/replay |
| `03-transcript-read-model.md` | transcript read model 升级 DTO（Human/Assistant turn）、correlation、projection 归属 |
| `04-web-surface.md` | `/p/:projectId` Root Workbench（Tree + Root Conversation）、root deep-link mirror、child read-only、无 /chat、无 streaming、UI 无直连 AdmitExecution |
| `05-acceptance.md` | 十 review seams 的机械化验收 + 完成定义 |

## Frozen upstream（本 phase 不改，除下列 TR 外）

- P6 `02`（SendMessage Workspace→Workspace 及全部 ancestry/correlation 规则）、`04`（SteerWork/HumanInput 治理通道）
- P2 执行模型（ExecutionFocus/one-active-main/SettleExecution）、P3 agent 链
- Web v1 架构不变量（TanStack Query 唯一 server-state、WS 只 invalidation、无 optimistic、projectId-in-URL）

## Tracked revisions to frozen artifacts（P14 拥有，DID v1.16 记录）

| TR | 目标 | 内容 |
|---|---|---|
| TR-A | P6 domain `InboxEntry`/`InboxArrival` kind 封闭集 | +`HumanConversation`（chat 对话轮，≠`HumanInput` steer 专属）；api-contracts `InboxEntryKind` 随扩；P6 其余不 reopen |
| TR-B | P13 `02` §2 暴露矩阵 | Human-actionable 7 → 8（+`SubmitHumanMessage`）；P13 `06` EC-6 与 Web v1 §9 不变量 2 的"七"随更；EC-8 语义核心（SendMessage 永不进 chat 面）不变（演进机制 = P13 `02` U-2） |
| TR-C | Web v1 `01`（product contract） | §0 chat-first deferral 由 P14 解除；§2.4 Root 的"对话记录"tab 升级为 conversation（transcript+composer），child 保持只读；WORKSPACE_TABS/route model 修订归 P14；EC-8 证据文本收窄为"无 SendMessage 型输入控件"，语义核心不变 |
| TR-WPU-D | P14 `04` §1 placement + P10 verification read view | DID v1.17：`/p/:projectId` 是 Root Workbench（Tree + Root Conversation）；`/tree` 是 focus，root conversation URL 是 mirror；Verification identity additively carries frozen `targetWorkRevision` with `verificationId`。root-only/child-read-only、no `/chat`、no backend semantic change remain |

## Reconciliation record

| 日期 | 项 | 结论 |
|---|---|---|
| 2026-09-23 | settle response write-back 协议（`02` §4） | 上游只要求 durable two-step（B）；合同由"同事务"精确修订为 §4.1 协议 + §4.2 settlement 分支；sweep 为 correctness mechanism；P2 不 reopen（`02` §4.3） |
| 2026-09-30 | DID v1.20/v1.21 AgentLoopStep successor | `02` §4.4：settled Provider result 在原 Execution 内完成持久交接后才允许 settlement；P14 two-step message write-back 保持，Failed/OutcomeUnknown 才释放新 conversation attempt；implementation authorized by ALS-I1 |
| 2026-10-01 | DID v1.24/P17 Conversation Delivery Runtime | immutable HumanMessage 与 ResponseJob/Attempt 分离；`Failed/OutcomeUnknown -> Pending` 被 classified bounded recovery supersede；Session Context Gate 与 TurnProfileResolver 成为 inference 前置；migration 0021 authorized |
| 2026-10-03 | DID v1.28 Execution Episode / Goal / Plan | `WorkspaceMain + Coordination` 被 exact ConversationResponseEpisode supersede；Conversation Context 仅来自绑定消息/已回答对话；migration 0024 authorized |
| 2026-10-03 | DID v1.28 Wave E implementation closure | migrations 0025/0026 physically remove execution/agent-state focus columns；Agent Runtime/TurnProfile generic conversation fallback removed；legacy ambiguity fails closed |

## Phase state

```text
P14 design closure: contracts FROZEN（两轮 review，Blocking=0）
P14 planning COMPLETE (planning/phases/P14.md)
P14 implementation COMPLETE; P14 FORMALLY CLOSED (planning/results/P14.result.md)
P14 presentation/read-model successor adopted by D-1; no P14 backend phase reopen
DID v1.20 AgentLoopStep convergence successor FROZEN; implementation AUTHORIZED by DID v1.21 ALS-I1
P17 Conversation Delivery Runtime contracts FROZEN; implementation AUTHORIZED by DID v1.24 CDRC token
```
