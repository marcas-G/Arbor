# Arbor 实现契约索引（v4.0）

本目录存放从属于 [03-detailed-implementation-design.md](../03-detailed-implementation-design.md)（v4.0）的细化实现契约，按**领域职责**组织。本目录全部文件都在设计链冻结范围内，受 `docs/design/v4-baseline-manifest.json` 的 SHA-256 清单约束。

| 文档 | 归属范围 |
|---|---|
| [00-naming-conventions.md](00-naming-conventions.md) | 命名规则、平实术语与代码标识符对照、退役名称 |
| [domains/01-workspace-and-isolation.md](domains/01-workspace-and-isolation.md) | 项目目录绑定、隔离根、受保护路径、变更集交付与合入 |
| [domains/02-work-verification-acceptance.md](domains/02-work-verification-acceptance.md) | `Work` 生命周期、纠偏、原位恢复、交付关口与验证、原子验收 |
| [domains/03-permissions-sandbox-network.md](domains/03-permissions-sandbox-network.md) | 双轴权限、统一审批、`linux-bwrap`、受控网络、域名名单、网络放宽、预览网关 |
| [domains/04-conversation-context-runtime.md](domains/04-conversation-context-runtime.md) | 规划者 × 执行者运行时、上下文治理、事件收件箱、会话代次、记忆与离线整理 |
| [domains/05-tools-and-providers.md](domains/05-tools-and-providers.md) | 各角色工具面、内置工具、命令分类、模型协议适配与角色分模 |
| [domains/06-persistence-recovery-ops.md](domains/06-persistence-recovery-ops.md) | 单写者 SQLite、崩溃恢复、备份升级、后台活动调度 |
| [domains/07-transport-and-web-surface.md](domains/07-transport-and-web-surface.md) | 控制面认证、双面传输、Web 工作台、TUI 与无头命令行 |
| [domains/08-inter-workspace-protocol.md](domains/08-inter-workspace-protocol.md) | 工作区树形协作协议、静默等待、防乒乓、会话代次 |
| [domains/09-extensions.md](domains/09-extensions.md) | 扩展来源与信任、Skills 与项目指令、MCP、钩子、插件、定时任务、通知、外部集成 |

早期按建设阶段组织的子目录（`MAC`、`P1`–`P17`）已从仓库移除，仅存于 git 历史，不作为任何规范依据。
