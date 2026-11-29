# SCRC-DG-02 — Context Overflow 后继 ProviderTurn 身份

> [!NOTE]
> **Archived Design Gap (2026-11-29, [#72](https://github.com/marcas-G/Arbor/issues/72) / [#84](https://github.com/marcas-G/Arbor/issues/84))**: Historical pre-closure design gap record retained as audit evidence. All 44 `planning/gaps/` records are verified resolved/closed against `master`; active defects, proposals, and milestones are tracked in [GitHub Issues](https://github.com/marcas-G/Arbor/issues).

## 状态

**RESOLVED — DID v1.23 OVS-1…OVS-7; migration 0020; overflow-chain tests green.**

## 失败证据

Provider 返回 `ContextLimitExceeded` 时，当前 ProviderTurn 已持久绑定旧
ModelContextManifest 和 portable request。Summary/Native compaction 会产生新
ContextEpoch 和不同 request。现有恢复合同明确拒绝同一 ProviderTurn 下
manifest/request 不一致；AgentLoopStep 又只保存一个 `providerTurnId`。

因此不能同时满足：压缩后用新 Context 重试、ProviderTurn Manifest immutable、
保持同一 logical AgentLoopStep、且不把 overflow 伪装成 output repairAttempt。

## 需要治理的最小问题

冻结 AgentLoopStep 内有序 ProviderTurn chain，或定义不同于 output repair 的 stable
overflow successor identity；同时明确旧 Turn 终止、replacement binding、恢复、
幂等和 settlement。

## 必须保持

- durable assistant/tool effect 后禁止全步 replay；
- 最多一次 overflow recovery，第二次 terminal；
- completed action ledger 不重放；checkpoint/epoch 原子；
- 不修改旧 ProviderTurn Manifest；不新增 Work/Execution lifecycle 状态。

## 当前处置

Summary/ProviderNative/budget primitives 保留；自动 overflow successor wiring 停止。
不得用 `_r1` repairAttempt 或随机 TurnId 绕过。

## Resolution

人工治理接受 OVS-1…OVS-7。DID v1.23 与 P3/P9 owning contracts 已落字；
`0020_agent_loop_step_provider_turn_chain`、ordinal-0 ensure/recovery、replacement
inference 已实现并通过定向测试。第二次 overflow 不创建新 chain。
