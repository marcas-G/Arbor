# Arbor 架构复杂度专项审阅报告（`1ebb5e1f`）

## 零、审阅基线与可复现元数据

- **Git Commit**：`1ebb5e1f4a3851c7e3def0e9b97398e73b311042`（分支 `feat/knip-reachability-analysis`）
- **复现命令**：`pnpm audit:architecture`
- **工具版本**：Node `v24.21.0` · TypeScript `7.0.2` · `@babel/parser` `7.29.15` · `rev-dep` `rev-dep version 3.4.0` · `ast-grep` `ast-grep 0.51.3` · `jscpd` `5.4.3` · `knip` `^6.49.0` · Biome `2.5.14`
- **覆盖范围**：总追踪文件 `2495`，代码文件 `2203`（已解析 `2203`），生产 `src/` 文件 `963`（生产文件级可达 `940`），声明生产入口 `22`（缺失 `0`，失败关闭）
- **诊断统计**：解析错误 `0` · 未解析相对导入 `1` · 动态非字面量 `import()` `16`
- **结构化报告**：[`state-machines.json`](state-machines.json) · [`port-inventory.json`](port-inventory.json) · [`service-layer-graph.json`](service-layer-graph.json) · [`business-call-chains.json`](business-call-chains.json) · [`responsibility-overlaps.json`](responsibility-overlaps.json)

---

## 一、状态机复杂度审阅（共 10 个状态机 / 41 个状态）

> 可达性采用三值逻辑（`Reachable` / `Unreachable` / `Unknown`），仅以生产可达路径中的显式属性写入、领域转换或 SQL 写入为依据，**不使用字符串出现次数证明可达**。

| 状态机 | 定义位置 | 状态数 | 领域转换数 | 运行时 SQL 写入文件 | 单一持久化所有者 | Reachable / Unreachable / Unknown |
|---|---|---:|---:|---:|---|---|
| **Work** | `packages/domain/src/work.ts:8` | 3 | 10 | 1 | 是 | 3 / 0 / 0 |
| **Workspace** | `packages/domain/src/workspace.ts:32` | 2 | 10 | 1 | 是 | 2 / 0 / 0 |
| **Execution** | `packages/domain/src/execution.ts:200` | 2 | 5 | 1 | 是 | 2 / 0 / 0 |
| **AgentLoopStep** | `packages/ports/src/agent-loop-step.ts:21` | 8 | 0 | 1 | 是 | 8 / 0 / 0 |
| **Verification** | `packages/domain/src/verification.ts:77` | 2 | 5 | 2 | 否 | 2 / 0 / 0 |
| **ExecutableApproval** | `packages/ports/src/executable-approval.ts:47` | 6 | 0 | 1 | 是 | 2 / 4 / 0 |
| **ControlApproval** | `packages/ports/src/control-approval.ts:6` | 5 | 0 | 1 | 是 | 4 / 1 / 0 |
| **WorkBlocker** | `packages/domain/src/blocker.ts:79` | 3 | 0 | 1 | 是 | 3 / 0 / 0 |
| **Dependency** | `packages/domain/src/dependency.ts:95` | 4 | 6 | 1 | 是 | 4 / 0 / 0 |
| **ConversationResponseJob** | `packages/ports/src/conversation-response.ts:32` | 6 | 0 | 1 | 是 | 5 / 1 / 0 |

---

## 二、Port 接口复杂度审阅（`packages/ports/src/` 共 116 个 Port）

- **生产已装配 Port**：96 · **未在生产装配 Port**：20
- **含未调用方法 Port**：23 · **含仅测试调用方法 Port**：22 · **低内聚宽 Port（≥8 方法且平均单消费者方法占比 < 35%）**：13

| Port | 方法数 | 生产消费者 | 声明实现 / 生产装配 | 内聚度 | 未调用 / 仅测试方法 |
|---|---:|---:|---|---:|---|
| `AgentLoopStepStore` | 13 | 6 | 1 / 1 | 0.141 | 0 / 1 |
| `RecoveryAttentionFactStore` | 19 | 7 | 1 / 1 | 0.023 | 4 / 4 |
| `AttentionProjectionStore` | 21 | 4 | 1 / 1 | 0.024 | 4 / 4 |
| `ConversationResponseJobStore` | 8 | 5 | 1 / 1 | 0.125 | 1 / 0 |
| `EnvironmentReProbePort` | 0 | 1 | 0 / 0 | N/A | 0 / 0 |
| `ExecutableApprovalStore` | 9 | 9 | 1 / 1 | 0.123 | 0 / 0 |
| `ExecutionRepository` | 15 | 26 | 1 / 1 | 0.097 | 0 / 0 |
| `InboxProjectionStore` | 9 | 10 | 1 / 1 | 0.1 | 1 / 1 |
| `ProjectResourceProfilePort` | 2 | 3 | 0 / 0 | 0 | 0 / 1 |
| `AgentContextSourcePort` | 1 | 0 | 0 / 0 | N/A | 1 / 0 |
| `KnowledgeQueryPort` | 1 | 0 | 0 / 0 | N/A | 1 / 0 |
| `ControlToolCatalogPort` | 1 | 1 | 0 / 0 | 1 | 0 / 0 |
| `ProviderPort` | 1 | 2 | 4 / 0 | 0.5 | 0 / 0 |
| `ProviderTurnStore` | 17 | 8 | 1 / 1 | 0.103 | 3 / 2 |
| `WorkspaceRepository` | 14 | 30 | 1 / 1 | 0.057 | 3 / 1 |
| `SessionRepository` | 12 | 9 | 1 / 1 | 0.056 | 0 / 2 |
| `SandboxPolicyRequirementReadPort` | 2 | 3 | 0 / 0 | 0 | 0 / 1 |
| `SandboxProcessPort` | 2 | 1 | 1 / 0 | 0 | 0 / 0 |
| `TrustedLocalProcessPort` | 1 | 1 | 1 / 0 | 0 | 0 / 0 |
| `SandboxProviderUnavailableStore` | 4 | 6 | 0 / 0 | 0.042 | 1 / 0 |

---

## 三、Effect Service / Layer 复杂度审阅（四图分离）

- **声明生产 Layer**：156 · **生产实际装配 Layer**：128 · **未装配声明 Layer**：28
- **服务依赖图节点数**：116 · **多供应路径服务数**：10 · **已分析 Effect 函数数**：67

> 注：函数级直接 `yield*` 服务数为静态下界，传递依赖数为静态近似值，遇到 `Layer.unwrap` / `Layer.suspend` 明确标为 `Unknown`；**不以文件级符号引用数冒充精确 Effect R 通道宽度**。

| 函数 | 位置 | 直接 `yield*` 服务数（静态下界） | 传递服务数（静态近似） |
|---|---|---:|---:|
| `runExecution` | `packages/execution-runtime/src/execution-runtime.ts:95` | 25 | 87 |
| `assembleDaemonAndTransportLayers` | `apps/single-workspace/src/composition/runtime-layers.ts:183` | 19 | Unknown |
| `makeExternalSubmissionFromServices` | `apps/single-workspace/src/transport/composition/external-submission.ts:455` | 18 | 65 |
| `buildCommandAndToolFoundation` | `apps/single-workspace/src/composition/command-tool-foundation.ts:59` | 14 | Unknown |
| `runRecovery` | `packages/execution-runtime/src/recovery.ts:142` | 13 | 61 |
| `makeOwnershipContext` | `adapters/persistence-sqlite/src/ownership/context.ts:18` | 11 | 14 |
| `makeRepositoryInputsLoader` | `apps/single-workspace/src/transport/composition/repository-inputs-loader.ts:89` | 10 | 15 |
| `makeMaintenanceService` | `apps/single-workspace/src/maintenance/maintenance-service.ts:454` | 9 | 11 |
| `consumeWorkspaceWake` | `packages/execution-runtime/src/wake-consumer.ts:79` | 9 | 61 |
| `materializeCurrentSandboxProcessPolicy` | `apps/single-workspace/src/sandbox/sandbox-process-policy-materializer.ts:41` | 8 | 12 |

---

## 四、跨模块业务调用链审阅（共 14 条主干链路）

> 当前 14 条链路为静态推断（全部跳点文件经 fail-closed 存在性校验）；运行时 Trace 指标均明确标注为 `Unknown`，绝不编造运行时数值。

| 业务链路 | 调用深度 | 跨 Package | 直接 Service | 静态事务点 | 静态 SQL 模板点 | 异步/Effect 边界 | 运行时指标 |
|---|---:|---:|---:|---:|---:|---:|---|
| CreateProject (项目创建) | 4 | 3 | 10 | 0 | 2 | 15 | `Unknown` |
| CreateChildWorkspace (子工作区创建) | 5 | 3 | 10 | 0 | 1 | 15 | `Unknown` |
| AssignWork (任务分配) | 6 | 3 | 48 | 0 | 1 | 13 | `Unknown` |
| SchedulerAdmission (执行准入) | 5 | 3 | 16 | 0 | 6 | 28 | `Unknown` |
| AgentLoop (Agent Loop 主循环) | 5 | 4 | 34 | 0 | 0 | 31 | `Unknown` |
| ExecuteAdmittedTool (工具调用与审批) | 6 | 5 | 43 | 0 | 3 | 18 | `Unknown` |
| SendMessage / SubmitHumanMessage (消息传递) | 6 | 3 | 10 | 0 | 7 | 28 | `Unknown` |
| HumanIntervention (人类干预: SteerWork / ResolveWorkBlocker / GrantPermission) | 6 | 3 | 10 | 0 | 1 | 16 | `Unknown` |
| IndependentVerification (独立验证: Start / Conclude) | 4 | 3 | 2 | 0 | 5 | 32 | `Unknown` |
| AcceptWorkOutcome (原子验收闭合) | 5 | 3 | 10 | 0 | 1 | 13 | `Unknown` |
| StopExecution / CancelWork (停止) | 5 | 4 | 10 | 0 | 6 | 25 | `Unknown` |
| StartupRecovery (崩溃恢复与租约回收) | 4 | 4 | 22 | 0 | 0 | 15 | `Unknown` |
| RetryWorkExecution / RetryVerification (重试) | 5 | 3 | 11 | 0 | 0 | 10 | `Unknown` |
| CompactionCoordinator (上下文压缩) | 4 | 3 | 2 | 0 | 1 | 13 | `Unknown` |

---

## 五、核心架构发现与责任重叠判断（共 7 项）

### ARCH-01：CommandHandlerRegistry 存在多层历史阶段叠加供应路径
- **源码位置**：`apps/single-workspace/src/registry.ts:148, packages/application/src/command-handler-registry.ts:15, packages/application/src/commands/registry.ts:130, packages/execution-runtime/src/commands/registry.ts:87`
- **分析方法**：Effect DI Provider Graph & Production Assembly Graph
- **证据**：4 个声明 Layer（其中 1 个装配入生产），跨越 application / execution-runtime / single-workspace。
- **置信度**：`High`
- **分析局限**：静态图仅证明多层包装存在，未包含运行时单次命令分发延迟开销测量（Unknown）。
- **建议动作**：保留按领域分组的处理器模块，在组合根一次性装配单一 CommandHandlerRegistry，退役 P1/P2 阶段命名包装层。
- **潜在风险**：需同步更新依赖 P1CommandHandlerRegistryLive / P2CommandHandlerRegistryLive 的集成测试夹具。

### ARCH-02：RunnableWorkSource 及 Clock/IdGenerator 测试/桩 Layer 驻留在生产 src/ 目录
- **源码位置**：`apps/single-workspace/src/runtime/dependency-aware-runnable-work-source.ts:65, apps/single-workspace/src/runtime/provisional-runnable-source.ts:18, packages/execution-runtime/src/scheduler.ts:154`
- **分析方法**：Effect DI Provider Graph + Production Assembly Reachability
- **证据**：RunnableWorkSource 有 3 个声明 Layer（仅 1 个生产装配）；同属此类的还有 ClockTest / RuntimeClockTest / IdGeneratorTest / FenceStopCheckInertLive / ReconciliationSourceStubLive。
- **置信度**：`High`
- **分析局限**：部分测试夹具可能通过包根 index.ts 直接引用这些测试 Layer，迁出前需完整排查测试导入。
- **建议动作**：将测试与桩 Layer 统一迁入 packages/testkit，使生产 src/ 仅保留正式实现。
- **潜在风险**：直接删除会破坏引用这些 Layer 的单元测试；必须先迁移导入再删除。

### ARCH-03：存在未在生产装配的 Effect Port 声明
- **源码位置**：`packages/ports/src/environment-change.ts:41, packages/ports/src/project-resource-profile.ts:33, packages/ports/src/provider/model-context.ts:108, packages/ports/src/provider/model-context.ts:127, packages/ports/src/provider/model-context.ts:183, packages/ports/src/provider/protocol.ts:212, packages/ports/src/sandbox-policy-requirement.ts:121, packages/ports/src/sandbox-process.ts:219`
- **分析方法**：Port Inventory + Production Assembly Graph + Method-Level Consumer Matrix
- **证据**：packages/ports/src/ 共 116 个 Port，其中 20 个无生产装配实现（含 RemoteWorkerTransportPort、TrustedHostConfigurationSource Tag、AgentContextSourcePort、KnowledgeQueryPort 等）。
- **置信度**：`High`
- **分析局限**：部分 Port 的 *Service 接口仍以普通参数传递（如 TrustedHostConfigurationSourceService），仅其 Context.Service Tag 未装配。
- **建议动作**：逐一区分“远期预留接口”与“仅参数传递的接口”：保留仍在使用的 *Service 接口，清理确认废弃的 Context.Service Tag。
- **潜在风险**：若误删仍被架构测试断言 .key 的预留 Port（如 tests/agent-ports.test.ts），会导致架构门禁失败。

### ARCH-04：部分宽 Port 接口方法级消费者内聚度偏低（混合读写/多职责）
- **源码位置**：`packages/ports/src/agent-loop-step.ts:237 (AgentLoopStepStore), packages/ports/src/assign-work-target-binding.ts:397 (RecoveryAttentionFactStore), packages/ports/src/attention-projection.ts:316 (AttentionProjectionStore), packages/ports/src/conversation-response.ts:172 (ConversationResponseJobStore), packages/ports/src/executable-approval.ts:198 (ExecutableApprovalStore), packages/ports/src/execution.ts:190 (ExecutionRepository)`
- **分析方法**：Method-Level Consumer Matrix & Consumer Cohesion Metric
- **证据**：共 13 个 ≥8 方法的 Port 平均单消费者方法使用率 < 35%，如 AgentLoopStepStore(13 方法, cohesion=0.141)、RecoveryAttentionFactStore(19 方法, cohesion=0.023)、AttentionProjectionStore(21 方法, cohesion=0.024)、ConversationResponseJobStore(8 方法, cohesion=0.125)。
- **置信度**：`Medium`
- **分析局限**：方法调用统计基于 `.method(` 静态模式，解构赋值或动态调用可能略微拉低计算出的 cohesion 值。
- **建议动作**：优先对读写消费者天然分离的 Store（如 AttentionProjectionStore）按 CQRS 拆分为 WritePort 与 ReadPort。
- **潜在风险**：过度拆分会增加 Layer 装配与事务边界复杂度；仅应在读写消费者明确分离时拆分。

### ARCH-05：核心编排函数直接 yield* 依赖的 Effect Service 较宽
- **源码位置**：`packages/execution-runtime/src/execution-runtime.ts:95 (runExecution), apps/single-workspace/src/composition/runtime-layers.ts:183 (assembleDaemonAndTransportLayers), apps/single-workspace/src/transport/composition/external-submission.ts:455 (makeExternalSubmissionFromServices), apps/single-workspace/src/composition/command-tool-foundation.ts:59 (buildCommandAndToolFoundation), packages/execution-runtime/src/recovery.ts:142 (runRecovery)`
- **分析方法**：Function-Level AST Direct yield* Dependency Analysis (Static Lower Bound)
- **证据**：函数级直接 yield* 服务数 Top 5：runExecution(直接 25 / 传递 87)、assembleDaemonAndTransportLayers(直接 19 / 传递 Unknown)、makeExternalSubmissionFromServices(直接 18 / 传递 65)、buildCommandAndToolFoundation(直接 14 / 传递 Unknown)、runRecovery(直接 13 / 传递 61)。
- **置信度**：`Medium`
- **分析局限**：直接 yield* 数为静态下界；未展开所有辅助函数内部隐式 yield*，动态 Layer.unwrap 标记为 Unknown。
- **建议动作**：将高耦合组合函数按垂直子系统（Persistence / Sandbox / Provider / Projection）收敛依赖面。
- **潜在风险**：过早合并无关服务会造成反向耦合，破坏最小权限（R-channel）可见性原则。

### ARCH-06：存在仅由测试入口可达的生产 src/ 文件
- **源码位置**：`adapters/persistence-sqlite/src/environment-advancement.ts, apps/single-workspace/src/runtime/legacy-directive-handlers.ts, apps/single-workspace/src/runtime/legacy-governance-directive-handler.ts, apps/single-workspace/src/runtime/runtime-layer-factory.ts, apps/single-workspace/src/sandbox/sandbox-authority-v2-v3-provisioning.ts, apps/single-workspace/src/sandbox/sandbox-authority-v3-rotation.ts, packages/application/src/commands/dependency-transitions.ts, packages/application/src/environment-drift-startup.ts`
- **分析方法**：3-Level Production vs Test Reachability BFS (Fail-Closed Entrypoints)
- **证据**：排除 testkit 与 fake provider 后，共 13 个生产 src/ 文件仅从测试入口可达（含 runtime-layer-factory.ts、legacy-directive-handlers.ts 等）。
- **置信度**：`High`
- **分析局限**：动态字符串导入（non-literal import，全仓共 16 处）无法被静态 BFS 穷尽。
- **建议动作**：将纯测试工厂（如 runtime-layer-factory.ts）迁入 packages/testkit；对其余受架构测试锁定的旧模块，按设计收敛计划分批退役。
- **潜在风险**：多个文件被 tests/architecture/* 与 tests/scenario-* 显式断言存在，迁移需同步更新对应架构测试。

### ARCH-07：根 package.json 中 drill:restore 与 assess:storage 仍指向 #193 重构前的旧 dist 路径
- **源码位置**：`package.json:66, package.json:67`
- **分析方法**：Fail-Closed Entrypoint Verification against #193 Reorganized Layout
- **证据**：源文件已迁移至 apps/single-workspace/src/maintenance/{restore-drill,storage-assessment-harness}.ts，但根 package.json 仍指向 apps/single-workspace/dist/{restore-drill,storage-assessment-harness}.js。
- **置信度**：`High`
- **分析局限**：仅静态核对了 package.json 脚本路径与源文件位置映射。
- **建议动作**：在独立修复 PR 中将两处脚本更新为 apps/single-workspace/dist/maintenance/*.js。
- **潜在风险**：低风险；修复前直接执行 pnpm drill:restore 或 pnpm assess:storage 会报 MODULE_NOT_FOUND。
