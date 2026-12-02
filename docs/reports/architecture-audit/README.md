# Arbor 架构复杂度专项审阅报告（`bec2b098`）

> **工具组合**：`ast-grep@0.51.3`（Tree-sitter AST 结构化搜索）+ `rev-dep@3.4.0`（Go 依赖图与循环检测）+ `jscpd@5.4.3`（重复实现）+ `@babel/parser` Effect DI 专项分析器。
> **结构化证据目录**：
> - [`state-machines.json`](state-machines.json)
> - [`port-inventory.json`](port-inventory.json)
> - [`service-layer-graph.json`](service-layer-graph.json)
> - [`business-call-chains.json`](business-call-chains.json)
> - [`responsibility-overlaps.json`](responsibility-overlaps.json)

---

## 一、核心结论

Arbor 的**领域状态空间本身非常克制**（`Work` 3 状态、`Workspace` 2 状态、`Execution` 2 状态、`Verification` 2 状态，**0 个不可达状态**），且 `rev-dep` 验证**生产模块 0 循环依赖**、`jscpd` 重复率仅 **1.41%**。

真正的架构复杂度集中在 **4 个具体结构热点**：
1. **历史阶段叠加的 Effect Layer 供应路径与驻留生产源码的测试桩**：`CommandHandlerRegistry` 叠了 **4 层**（`P1`/`P2`/`SingleWorkspace`/基础注册表），`RunnableWorkSource` 存在 **3 个实现**（含 `Provisional` 与 `Stub`），`ClockTest`/`RuntimeClockTest`/`IdGeneratorTest` 仍驻留在 `adapters/persistence-sqlite/src/runtime.ts`。
2. **高 Context Width（Effect `R` 通道过宽）**：组合根与编排入口单文件消费 **20–49 个** Effect Service（`production.ts` 49、`registry.ts` 42、`projection-query.ts` 35、`control-actions.ts` 33）。
3. **Port 两极分化（7 个 12–21 方法的宽接口 + 24 个单消费者极窄接口 + 4 个未在生产接线的 Port）**。
4. **4 个原生 Provider Adapter 的样板重复**（`client.ts` / `sse.ts` / `index.ts` 中 13–28 行克隆块集中在 4 个适配器间）。

---

## 二、状态机复杂度审阅（`ast-grep` + SQL 写入源）

全局 `ast-grep` 生产源码状态判别统计：`_tag ===` **1,083** 处、`status ===` **153** 处、`lifecycle ===` **30** 处。

| 状态机 | 状态数 | 领域转换函数 | SQL 写入文件数 | 唯一运行时所有者 | 生产读取模块数 | 不可达状态 | 审阅结论 |
|---|---:|---:|---:|---|---:|---|---|
| **Work** | 3 (`Open`/`Completed`/`Cancelled`) | 2 | 2 | 是（`work-repository.ts` + 迁移） | 30 | 无 | 精简；建议将跨 30 模块重复的准入谓词收敛至 `domain` |
| **Workspace** | 2 | 1 | 2 | 是（`workspace-repository.ts` + 迁移） | 19 | 无 | 精简 |
| **Execution** | 2 | 2 | 3（含 `migrations` 与 `restore-drill`） | 是（运行时仅 `execution.ts`） | 23 | 无 | 单一运行时所有者成立 |
| **AgentLoopStep** | 8 | 0（在 `agent-runtime`） | 1 | 是（`agent-loop-steps.ts`） | 19 | 无 | 8 状态有序推进，建议补纯领域转换表 |
| **Verification** | 2 | 2 | 2 | 是（`verification-store.ts` + 迁移） | 24 | 无 | 精简 |
| **ControlApproval** | 5 | 0 | 1 | 是 | 21 | 无 | 与 `ExecutableApproval` 共用投影读谓词可收敛 |
| **ConversationResponseJob** | 6 | 0 | 2 | 是 | 10 | 无 | 合理 |

---

## 三、Port 接口复杂度审阅（`packages/ports/src/` 共 116 个 Port）

| 分类 | 数量 | 代表 Port | 建议动作 |
|---|---:|---|---|
| **零生产引用 / 退役候选** | 2 | `RemoteWorkerTransportPort`（0 生产 0 测试）、`TrustedHostConfigurationSource`（仅 `*Service` 接口传参，Tag 0 引用） | 与负责人确认后清理无用 `Context.Service` Tag |
| **仅测试引用 / 预留 Port** | 2 | `AgentContextSourcePort`、`KnowledgeQueryPort`（仅 `tests/agent-ports.test.ts` 断言 `.key`） | 确认是否纳入后续路线图，否则迁出或退役 |
| **宽接口（≥12 方法，拆分候选）** | 7 | `AttentionProjectionStore`（**21** 方法，仅 4 消费者）、`RecoveryAttentionFactStore`（**19**）、`ProviderTurnStore`（**17**）、`ExecutionRepository`（**15**）、`WorkspaceRepository`（**14**）、`AgentLoopStepStore`（**13**）、`SessionRepository`（**12**） | 优先将 `AttentionProjectionStore`（21 方法）按 CQRS 拆为写入侧与查询侧 |
| **极窄单消费者（≤2 方法，1 消费者）** | 24 | `CompletionHoldRead`（1）、`SandboxOutcomeReadPort`（1）、`ToolReconciliationPort`（1）、`RecordEnvironmentChange`（2）等 | 保留有明确基础设施/事务隔离价值的 Port；评估将纯只读单方法查询并回所属 Repository |

---

## 四、Effect Service / Layer 复杂度审阅（144 Port / 156 生产 Layer）

### 1. 高 Fan-in 核心服务（Top 5）
- `SqlClient`（78 文件）、`TransactionScope`（73）、`Clock`（44）、`TransactionPort`（44）、`WorkspaceRepository`（31）

### 2. 高 Context Width 热点文件（单文件消费服务数）
1. `apps/single-workspace/src/production.ts`：**49** 个服务
2. `apps/single-workspace/src/registry.ts`：**42** 个服务
3. `apps/single-workspace/src/projection-query.ts`：**35** 个服务
4. `apps/single-workspace/src/control-actions.ts`：**33** 个服务
5. `packages/execution-runtime/src/execution-runtime.ts`：**25** 个服务
6. `packages/tool-runtime/src/runtime.ts`：**22** 个服务

### 3. 重复供应路径（Duplicate Providers — 10 个服务）
- **合理多实现（保留）**：`ProviderPort`（4 个真实协议适配器）、`SecretStorePort`（`env`/`file`）
- **可收敛/迁入 `testkit`（重点清理对象）**：
  - `CommandHandlerRegistry`（**4 层叠加**：`CommandHandlerRegistryLive` / `P1` / `P2` / `SingleWorkspace`）
  - `RunnableWorkSource`（**3 个**：保留 `DependencyAwareRunnableWorkSourceLive`，将 `ProvisionalRunnableWorkSourceLive` 与 `RunnableWorkSourceStubLive` 退役或迁入 `testkit`）
  - `ClockTest` / `RuntimeClockTest` / `IdGeneratorTest`（迁出 `adapters/persistence-sqlite/src/runtime.ts` 至 `packages/testkit`）
  - `FenceStopCheckInertLive` / `ReconciliationSourceStubLive`（迁入 `packages/testkit`）

---

## 五、跨模块业务调用链审阅

| 业务链路 | 调用深度 | 跨 Package | 跨 Service | 事务数 | 主要复杂度与优化建议 |
|---|---:|---:|---:|---:|---|
| **AssignWork** | 7 | 4 | 9 | 2 | 经由 4 层叠加的 `CommandHandlerRegistry`；`Workspace`/`Work` 在 AuthorityResolver、Handler、RunnableWorkSource 三处重复读取 |
| **AcceptWorkOutcome** | 5 | 3 | 7 | **1** | v2.0 已收敛为单事务闭合（退役 `completionConsumerDaemon`），是目前最干净的标杆链路 |
| **ExecuteAdmittedTool** | 6 | 5 | **14** | 3 | `tool-runtime/src/runtime.ts`（22 服务）→ `executable-tool-handler.ts`（21 服务）→ `sandbox-native-posix`；工作区权限与资格材料沿途重复读取/校验 3 次，可传递绑定 `workRevision + policyRevision` 的不可变快照缩短链路 |

---

## 六、建议的分阶段重构顺序

1. **低风险立即可做**：将生产源码中的测试/桩 Layer（`ClockTest`/`RuntimeClockTest`/`IdGeneratorTest`/`RunnableWorkSourceStubLive`/`ProvisionalRunnableWorkSourceLive`）迁入 `packages/testkit`。
2. **中等收益结构收敛**：合并 4 层叠加的 `CommandHandlerRegistry`（退去 `P1`/`P2` 历史包装），将 `production.ts` / `registry.ts` 按 4–5 个子系统 Layer 分组以压低 Context Width。
3. **接口治理**：按读写分离拆分 `AttentionProjectionStore`（21 方法）；将 4 个原生 Provider Adapter 的公共重试/SSE/错误分类提取到共享模块消除 `jscpd` 热点克隆。
