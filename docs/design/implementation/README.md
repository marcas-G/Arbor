# Arbor Implementation Contracts Index (v3.0)

本目录存放从属于 [03-detailed-implementation-design.md](../03-detailed-implementation-design.md)（v3.0）的细化实现子契约。

## 1. 当前生效的领域子契约（Single Source of Truth）

自设计链 `v2.0` 归并重组并于 `v3.0` 升级为双大模型 Semantic-CPU 与两层 Dreaming 记忆架构起，所有当前生效的实现子契约统一按**领域职责模块**归口于 [`domains/`](domains/) 下：

1. [domains/01-workspace-and-isolation.md](domains/01-workspace-and-isolation.md) — **项目目录绑定、工作区物理隔离环境（`git worktree`/快照副本）与变更集交付合并**
2. [domains/02-work-verification-acceptance.md](domains/02-work-verification-acceptance.md) — **任务契约、自然语言纠偏、不升版本号原位恢复、零共享分级防篡改验证与原子验收**
3. [domains/03-permissions-sandbox-network.md](domains/03-permissions-sandbox-network.md) — **双轴两层权限引擎、`shell@3` 全屏障与轻量审计溯源、Linux `bwrap` 沙箱、Network V2 与本机预览网关**
4. [domains/04-conversation-context-runtime.md](domains/04-conversation-context-runtime.md) — **双大模型 Semantic-CPU（Planner × 常驻热缓存主 Executor × 受控模式）、四段前缀缓存、两层记忆与四道护栏后台 Dreaming**
5. [domains/05-tools-and-providers.md](domains/05-tools-and-providers.md) — **Planner/Executor 强类型工具面（含 `transform`/`assert`/`mem`/`wait_external`，下线实时 `memory_write`）、三大原生 Provider 适配与角色分模**
6. [domains/06-persistence-recovery-ops.md](domains/06-persistence-recovery-ops.md) — **单写者 SQLite Schema 60（真实表对齐 + 8 张内核/整理表 + `cpu_blob_pins`）、两阶段崩溃恢复与含 `workspace-memory/` 自动备份升级**
7. [domains/07-transport-and-web-surface.md](domains/07-transport-and-web-surface.md) — **`/commands` + `/views/:view` + `/api/v1/*` 双面传输、折叠执行卡片、可折叠记忆面板、Dreaming/分模设置与 `wait_external` 无红点态**
8. [domains/08-inter-workspace-protocol.md](domains/08-inter-workspace-protocol.md) — **工作区严格树形 W2W v1 协议、`wait_external` 静默等待、五重防 Ping-Pong 与 `frontier_epoch` 防幽灵复活**

命名规范统一见：[00-naming-conventions.md](00-naming-conventions.md)。

---

## 2. 历史阶段档案映射（Historical Phase Archives — Read-Only Provenance）

以下早期按建设阶段命名的子目录（`MAC`、`P1`–`P17`）作为历史演进与既有架构测试锚点只读保留，**不再作为新功能或重构的规范依据**；其有效内容已全部归并并升级至对应领域子契约：

| 历史阶段目录 | 原阶段主题 | 现归属领域子契约 |
|---|---|---|
| `MAC/` | 最小架构收敛与黄金路径 | `domains/01`, `02`, `04` |
| `P1/` | 早期领域命令、事务与初始 SQLite Schema | `domains/01`, `02`, `06` |
| `P2/` | 早期租约、调度与等待骨架 | `domains/02`, `06` |
| `P3/` | 早期 Provider、上下文与 Agent Loop 驱动 | `domains/04`, `05` |
| `P4/` | 早期工具管线、审批、沙箱与 Blob | `domains/03`, `05`, `06` |
| `P5/` | 组合根与单工作区闭环 | `domains/03`, `06` |
| `P6/` | 父子工作区组建、通信与人工纠偏 | `domains/01`, `02` |
| `P7/` | 依赖声明、交付匹配与唤醒 | `domains/01`, `02` |
| `P8/` | 独立验证、证据绑定与验收 | `domains/02` |
| `P9/` | 故障注入与恢复加固 | `domains/06` |
| `P10/` | 读模型、Attention 与表面传输 | `domains/06`, `07` |
| `P11/` | 环境指纹、旧版漂移代数与 worktree 探索 | 已简化收敛至 `domains/01`, `02` |
| `P12/` | 宿主服务、解析器、网络与打包交付 | `domains/03`, `05`, `06`, `07` |
| `P13/` | Web 客户端边界、设计令牌与构建 | `domains/07` |
| `P14/` | 根对话消息、转录读模型与工作台界面 | `domains/04`, `07` |
| `P15-project-management/` | 项目重命名、目录绑定与归档 | `domains/01`, `07` |
| `P16-provider-extension/` | 多协议 Provider 扩展与资格分级 | `domains/05` |
| `P17-conversation-delivery-runtime/` | 对话投递运行态与 `TurnProfileResolver` | `domains/04`, `07` |
