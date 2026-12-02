# Arbor 架构复杂度专项审阅报告（`7174b985`）

## 零、审阅基线与可复现元数据

- **Git Commit**：`7174b9859bbc9f770e0665fb24e1cd1b2a8d74c5`（分支 `fix/architecture-audit-accuracy`，工作树 dirty=`true`）
- **复现命令**：`pnpm audit:architecture`
- **工具版本（实装）**：Node `v24.21.0` · TypeScript `7.0.2` · `@babel/parser` `7.29.15` · `rev-dep` `rev-dep version 3.4.0` · `ast-grep` `ast-grep 0.51.3` · `jscpd` `5.4.3` · `knip` `6.49.0` · Biome `2.5.14`
- **覆盖范围**：总追踪文件 `2502`，代码文件 `2210`（已解析 `2210`），生产 `src/` 文件 `962`（生产文件级可达 `939`），声明生产入口 `12`（缺失 `0`，失败关闭）
- **诊断统计**：解析错误 `0` · 未解析相对导入 `1` · 动态非字面量 `import()` `16`
- **结构化报告**：[`state-machines.json`](state-machines.json) · [`port-inventory.json`](port-inventory.json) · [`service-layer-graph.json`](service-layer-graph.json) · [`business-call-chains.json`](business-call-chains.json) · [`responsibility-overlaps.json`](responsibility-overlaps.json)

---

## 一、状态机复杂度审阅（共 10 个状态机 / 41 个状态）

> 可达性采用三值逻辑（`Reachable` / `Unreachable` / `Unknown`）：显式状态写入仅证明存在写入证据（`writeEvidenceStates`），**仅当存在完整静态领域转换图时才判定 `Reachable` / `Unreachable`，否则一律标记 `Unknown`；禁止依据当前静态分析结果删除状态**。

| 状态机 | 定义位置 | 状态数 | 领域转换数 | 完整转换模型 | 写入证据数 | 运行时 SQL 写入文件 | 单一持久化所有者 | Reachable / Unreachable / Unknown |
|---|---|---:|---:|---|---:|---:|---|---|
| **Work** | `packages/domain/src/work.ts:8` | 3 | 10 | 否 | 3 | 1 | 是 | 0 / 0 / 3 |
| **Workspace** | `packages/domain/src/workspace.ts:32` | 2 | 10 | 否 | 2 | 1 | 是 | 0 / 0 / 2 |
| **Execution** | `packages/domain/src/execution.ts:200` | 2 | 5 | 否 | 2 | 1 | 是 | 0 / 0 / 2 |
| **AgentLoopStep** | `packages/ports/src/agent-loop-step.ts:21` | 8 | 0 | 否 | 8 | 1 | 是 | 0 / 0 / 8 |
| **Verification** | `packages/domain/src/verification.ts:77` | 2 | 5 | 否 | 2 | 2 | 否 | 0 / 0 / 2 |
| **ExecutableApproval** | `packages/ports/src/executable-approval.ts:47` | 6 | 0 | 否 | 5 | 3 | 否 | 0 / 0 / 6 |
| **ControlApproval** | `packages/ports/src/control-approval.ts:6` | 5 | 0 | 否 | 4 | 1 | 是 | 0 / 0 / 5 |
| **WorkBlocker** | `packages/domain/src/blocker.ts:79` | 3 | 0 | 否 | 3 | 1 | 是 | 0 / 0 / 3 |
| **Dependency** | `packages/domain/src/dependency.ts:95` | 4 | 6 | 否 | 4 | 1 | 是 | 0 / 0 / 4 |
| **ConversationResponseJob** | `packages/ports/src/conversation-response.ts:32` | 6 | 0 | 否 | 5 | 1 | 是 | 0 / 0 / 6 |

---

## 二、Port 接口复杂度审阅（`packages/ports/src/` 共 112 个 Port）

- **生产已装配 Port**：97 · **动态/未知装配 Port（Unknown）**：6 · **确认未装配 Port（Unassembled）**：9
- **含未调用方法 Port**：48 · **含仅测试调用方法 Port**：61

> 注：方法级消费者矩阵基于 AST 接收者变量绑定（`const x = yield* Port` / 类型注解），避免不同 Repository 的同名方法交叉误归类。`averageConsumerMethodUtilization` 仅为描述性统计，**不作为拆分或合并 Port 的依据**。

| Port | 方法数 | 生产消费者 | 声明 / 已装配 / Unknown | 装配状态 | 平均消费者方法使用率 | 未调用 / 仅测试方法 |
|---|---:|---:|---|---|---:|---|
| `AgentLoopStepStore` | 13 | 6 | 1 / 1 / 0 | `Assembled` | 0.103 | 3 / 3 |
| `AssignWorkTargetBindingRepository` | 3 | 2 | 1 / 1 / 0 | `Assembled` | 0 | 3 / 0 |
| `RecoveryAttentionFactStore` | 19 | 7 | 1 / 1 / 0 | `Assembled` | 0.023 | 9 / 8 |
| `AttentionPollStore` | 4 | 1 | 1 / 1 / 0 | `Assembled` | 0 | 2 / 2 |
| `AttentionProjectionStore` | 21 | 4 | 1 / 1 / 0 | `Assembled` | 0 | 12 / 9 |
| `CommandStore` | 6 | 5 | 1 / 1 / 0 | `Assembled` | 0.3 | 1 / 0 |
| `ConversationCheckpointStore` | 3 | 2 | 1 / 1 / 0 | `Assembled` | 0 | 0 / 2 |
| `ConversationResponseJobStore` | 8 | 5 | 1 / 1 / 0 | `Assembled` | 0.05 | 2 / 5 |
| `ConversationAttemptStore` | 3 | 4 | 1 / 1 / 0 | `Assembled` | 0.083 | 1 / 1 |
| `ProviderDeploymentBreaker` | 3 | 1 | 1 / 1 / 0 | `Assembled` | 0 | 0 / 3 |
| `CurrentSandboxAuthoritySnapshotPort` | 1 | 4 | 1 / 1 / 0 | `Assembled` | 0 | 1 / 0 |
| `DecisionRequestStore` | 4 | 7 | 1 / 1 / 0 | `Assembled` | 0.143 | 2 / 0 |
| `DependencyRepository` | 5 | 7 | 1 / 1 / 0 | `Assembled` | 0.057 | 0 / 4 |
| `DeliverableRepository` | 4 | 4 | 1 / 1 / 0 | `Assembled` | 0.188 | 0 / 1 |
| `EnvironmentReProbePort` | 0 | 1 | 0 / 0 / 0 | `Unassembled` | N/A | 0 / 0 |
| `RecordEnvironmentChange` | 2 | 1 | 1 / 1 / 0 | `Assembled` | 0 | 0 / 2 |
| `EnvironmentRevisionStore` | 3 | 5 | 1 / 1 / 0 | `Assembled` | 0.067 | 0 / 2 |
| `OwnershipWriteService` | 4 | 3 | 1 / 0 / 1 | `Unknown` | 0 | 0 / 4 |
| `ExecutableApprovalStore` | 9 | 8 | 1 / 1 / 0 | `Assembled` | 0.069 | 2 / 3 |
| `CompletionHoldRead` | 1 | 1 | 1 / 1 / 0 | `Assembled` | 0 | 1 / 0 |

---

## 三、Effect Service / Layer 复杂度审阅（四图分离）

- **声明生产 Layer**：242 · **生产实际装配 Layer（Assembled）**：189 · **动态/未知装配 Layer（Unknown）**：18 · **未装配声明 Layer（Unassembled）**：35
- **服务依赖图节点数**：115 · **多供应路径服务数**：14 · **已分析 Effect 函数数**：67

> 注：显式区分声明、导入、组合引用、生产装配与运行时实例化（仅被导入不视为已装配；无法静态解析的动态装配标为 `Unknown`）。函数级直接 `yield*` 服务数为静态下界，传递依赖数为静态近似值，**不以文件级符号引用数冒充精确 Effect R 通道宽度**。

| 函数 | 位置 | 直接 `yield*` 服务数（静态下界） | 传递服务数（静态近似） |
|---|---|---:|---:|
| `runExecution` | `packages/execution-runtime/src/execution-runtime.ts:95` | 25 | 67 |
| `assembleDaemonAndTransportLayers` | `apps/single-workspace/src/composition/runtime-layers.ts:183` | 19 | Unknown |
| `makeExternalSubmissionFromServices` | `apps/single-workspace/src/transport/composition/external-submission.ts:455` | 18 | 35 |
| `buildCommandAndToolFoundation` | `apps/single-workspace/src/composition/command-tool-foundation.ts:59` | 14 | Unknown |
| `runRecovery` | `packages/execution-runtime/src/recovery.ts:142` | 13 | 24 |
| `makeOwnershipContext` | `adapters/persistence-sqlite/src/ownership/context.ts:18` | 11 | 14 |
| `makeRepositoryInputsLoader` | `apps/single-workspace/src/transport/composition/repository-inputs-loader.ts:89` | 10 | 15 |
| `makeMaintenanceService` | `apps/single-workspace/src/maintenance/maintenance-service.ts:454` | 9 | 11 |
| `consumeWorkspaceWake` | `packages/execution-runtime/src/wake-consumer.ts:79` | 9 | 26 |
| `materializeCurrentSandboxProcessPolicy` | `apps/single-workspace/src/sandbox/sandbox-process-policy-materializer.ts:41` | 8 | 12 |

---

## 四、跨模块业务调用链审阅（共 14 条主干链路）

> 当前 14 条链路为静态业务路径（全部节点文件经 fail-closed 存在性校验）；**静态业务路径节点数不等于实际运行时调用深度**。静态事务点匹配 Arbor 实际 Effect 事务封装（`.transact(` / `.withTransaction(`）；运行时 Trace 指标均明确标注为 `Unknown`。

| 业务链路 | 静态路径节点数 | 跨 Package | 直接 Service | 静态事务点 | 静态 SQL 模板点 | 异步/Effect 边界 | 运行时指标 |
|---|---:|---:|---:|---:|---:|---:|---|
| CreateProject (项目创建) | 4 | 3 | 10 | 7 | 2 | 15 | `Unknown` |
| CreateChildWorkspace (子工作区创建) | 5 | 3 | 10 | 7 | 1 | 15 | `Unknown` |
| AssignWork (任务分配) | 6 | 3 | 48 | 7 | 1 | 13 | `Unknown` |
| SchedulerAdmission (执行准入) | 5 | 3 | 16 | 6 | 6 | 28 | `Unknown` |
| AgentLoop (Agent Loop 主循环) | 5 | 4 | 34 | 15 | 0 | 31 | `Unknown` |
| ExecuteAdmittedTool (工具调用与审批) | 6 | 5 | 43 | 3 | 3 | 18 | `Unknown` |
| SendMessage / SubmitHumanMessage (消息传递) | 6 | 3 | 10 | 7 | 7 | 28 | `Unknown` |
| HumanIntervention (人类干预: SteerWork / ResolveWorkBlocker / GrantPermission) | 6 | 3 | 10 | 8 | 1 | 16 | `Unknown` |
| IndependentVerification (独立验证: Start / Conclude) | 4 | 3 | 2 | 1 | 5 | 32 | `Unknown` |
| AcceptWorkOutcome (原子验收闭合) | 5 | 3 | 10 | 7 | 1 | 13 | `Unknown` |
| StopExecution / CancelWork (停止) | 5 | 4 | 10 | 7 | 6 | 25 | `Unknown` |
| StartupRecovery (崩溃恢复与租约回收) | 4 | 4 | 22 | 32 | 0 | 15 | `Unknown` |
| RetryWorkExecution / RetryVerification (重试) | 5 | 3 | 11 | 7 | 0 | 10 | `Unknown` |
| CompactionCoordinator (上下文压缩) | 4 | 3 | 2 | 7 | 1 | 13 | `Unknown` |

---

## 五、核心架构发现与责任重叠判断（共 5 项）

### ARCH-01：CommandHandlerRegistry 存在多处声明，且静态分析尚未确认生产装配边（待核查）
- **源码位置**：`apps/single-workspace/src/registry.ts:148, packages/application/src/command-handler-registry.ts:15`
- **分析方法**：Effect DI Provider Graph & Production Assembly Graph
- **证据**：共 2 个声明 Layer（makeSingleWorkspaceCommandHandlerRegistryLive、CommandHandlerRegistryLive），跨越 apps/single-workspace / packages/application；装配状态分布：Assembled=0、Unknown=1、Unassembled=1。不能仅凭声明数量大于 1 判定存在生产重复供应。
- **置信度**：`Low`
- **分析局限**：当前静态装配图未追踪到函数参数透传或工厂返回层的运行时提供边（0 个确认 Assembled），无法仅凭静态分析确认生产装配是否冗余。
- **建议动作**：先核查组合根对 CommandHandlerRegistry 工厂层的实际调用与装配路径，区分正式生产工厂与通用辅助构造器，避免误判为历史重复包装。
- **潜在风险**：若在未核实工厂装配边前直接删除辅助构造器（如 CommandHandlerRegistryLive），会破坏单测或组合根编译。

### ARCH-03：存在未在生产装配的 Effect Port 声明
- **源码位置**：`packages/ports/src/environment-change.ts:41, packages/ports/src/provider/model-context.ts:143, packages/ports/src/sandbox-policy-requirement.ts:121, packages/ports/src/sandbox-process.ts:233, packages/ports/src/sandbox-provider-unavailable.ts:91, packages/ports/src/sandbox-provider-unavailable.ts:160, packages/ports/src/session.ts:7, packages/ports/src/tool-observation-replay-attention.ts:66`
- **分析方法**：Port Inventory + Production Assembly Graph + AST Receiver-Bound Method Matrix
- **证据**：packages/ports/src/ 共 112 个 Port，其中 9 个确认未装配（Unassembled，如 EnvironmentReProbePort、ControlToolCatalogPort、SandboxPolicyRequirementReadPort、TrustedLocalProcessPort、SandboxProviderUnavailableStore、SandboxOutcomeReadPort），6 个动态/未知装配（Unknown）。
- **置信度**：`High`
- **分析局限**：部分 Port 的 *Service 接口可能仍以普通参数传递或用于离线运维工具，仅其 Context.Service Tag 未接入主守护进程；动态注入的 Port 已单独标为 Unknown。
- **建议动作**：逐项建立所有权分类（普通参数接口 / 动态装配 / 仅测试使用 / 历史遗留 / 远期预留），仅清理确认废弃的 Tag 与接口。
- **潜在风险**：若误删仍被架构测试或离线运维 CLI 依赖的 Port，会导致门禁或工具链失败。

### ARCH-04：部分 Port 存在未调用或仅测试调用的方法（需按业务语义人工复核）
- **源码位置**：`packages/ports/src/agent-loop-step.ts:237 (AgentLoopStepStore), packages/ports/src/assign-work-target-binding.ts:169 (AssignWorkTargetBindingRepository), packages/ports/src/assign-work-target-binding.ts:397 (RecoveryAttentionFactStore), packages/ports/src/attention-poll.ts:69 (AttentionPollStore), packages/ports/src/attention-projection.ts:316 (AttentionProjectionStore), packages/ports/src/command.ts:74 (CommandStore)`
- **分析方法**：AST Receiver-Bound Method-Level Consumer Matrix
- **证据**：共 48 个 Port 含未调用方法、61 个 Port 含仅测试调用方法（已通过 AST 变量绑定避免跨 Repository 同名方法误归类）。
- **置信度**：`Medium`
- **分析局限**：静态接收者绑定不追踪高阶函数透传或动态属性访问；averageConsumerMethodUtilization 仅作观察指标，不构成拆分或合并依据。
- **建议动作**：结合领域边界与事务所有权逐项复核仅测试调用的方法，不单纯依据方法数、消费者数或使用率做机械拆分/合并。
- **潜在风险**：机械拆分会增加 Layer 装配与事务边界复杂度；误删通过间接封装调用的方法会破坏编译或测试。

### ARCH-05：核心编排函数直接 yield* 依赖的 Effect Service 较宽
- **源码位置**：`packages/execution-runtime/src/execution-runtime.ts:95 (runExecution), apps/single-workspace/src/composition/runtime-layers.ts:183 (assembleDaemonAndTransportLayers), apps/single-workspace/src/transport/composition/external-submission.ts:455 (makeExternalSubmissionFromServices), apps/single-workspace/src/composition/command-tool-foundation.ts:59 (buildCommandAndToolFoundation), packages/execution-runtime/src/recovery.ts:142 (runRecovery)`
- **分析方法**：Function-Level AST Direct yield* Dependency Analysis (Static Lower Bound)
- **证据**：函数级直接 yield* 服务数 Top 5：runExecution(直接 25 / 传递 67)、assembleDaemonAndTransportLayers(直接 19 / 传递 Unknown)、makeExternalSubmissionFromServices(直接 18 / 传递 35)、buildCommandAndToolFoundation(直接 14 / 传递 Unknown)、runRecovery(直接 13 / 传递 24)。
- **置信度**：`Medium`
- **分析局限**：直接 yield* 数为静态下界；未展开所有辅助函数内部隐式 yield*，动态 Layer.unwrap 标记为 Unknown。
- **建议动作**：将高耦合组合函数按垂直子系统（Persistence / Sandbox / Provider / Projection）收敛依赖面。
- **潜在风险**：过早合并无关服务会造成反向耦合，破坏最小权限（R-channel）可见性原则。

### ARCH-06：存在仅由测试入口可达的生产 src/ 文件
- **源码位置**：`adapters/persistence-sqlite/src/environment-advancement.ts, apps/single-workspace/src/runtime/legacy-directive-handlers.ts, apps/single-workspace/src/runtime/legacy-governance-directive-handler.ts, apps/single-workspace/src/sandbox/sandbox-authority-v2-v3-provisioning.ts, apps/single-workspace/src/sandbox/sandbox-authority-v3-rotation.ts, packages/application/src/commands/dependency-transitions.ts, packages/application/src/environment-drift-startup.ts, packages/application/src/environment-impact-wake.ts, packages/application/src/environment-impact.ts, packages/application/src/environment-staleness.ts, packages/application/src/inbox-consumption.ts, packages/application/src/wait-graph.ts`
- **分析方法**：3-Level Production vs Test Reachability BFS (Fail-Closed Entrypoints)
- **证据**：排除 testkit 与 fake provider 后，共 12 个生产 src/ 文件仅从测试入口可达（如 environment-advancement.ts、legacy-directive-handlers.ts、legacy-governance-directive-handler.ts、sandbox-authority-v2-v3-provisioning.ts、sandbox-authority-v3-rotation.ts）。
- **置信度**：`High`
- **分析局限**：动态字符串导入（non-literal import，全仓共 16 处）无法被静态 BFS 穷尽。
- **建议动作**：逐一核查上述仅测试可达文件的动态导入与实际运行入口，区分纯测试夹具（迁入测试设施）、已废弃模块（退役）与需保留的运行入口。
- **潜在风险**：部分文件可能被架构测试、场景测试或运行时动态路径引用，迁移或删除前需逐项确认调用链。
