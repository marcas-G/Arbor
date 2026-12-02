# 当前状态（事实快照）

更新日期：2026-12-02

> 本文件仅记录当前 `master` 主线的可执行实现事实与发布边界；历史逐日验证日志与早期阶段档案保存在 Git 历史（tag `v0.1.0`）与 Release Notes 中。活动缺陷与发布阻断项统一在 **GitHub Issues** 与 **GitHub Milestones** 跟踪，历史编号映射见 [`docs/KNOWN_PROBLEMS.md`](KNOWN_PROBLEMS.md)。

---

## 1. 运行时与设计基线

| 维度 | 当前事实 |
|---|---|
| 冻结设计链 | `docs/design/00`–`03`（`v2.0`）及 `docs/design/implementation/domains/01..07`，由 `scripts/governance/check-design-chain.mjs` 校验 SHA-256 基线 |
| SQLite Schema | **Schema 59**（`arbor_release_lineage` `v1.0.0` 公开基线；`V58` 工作区权限模式与规则表、`V59` 版本谱系与 `SealedReadOnly` 封存表） |
| 公开升级承诺 | 仅对 `v1.0.0` 及之后的公开版本承诺自动迁移（迁移前自动创建 SQLite + `.blobs` 一致备份，失败非破坏中止）；开发期历史 schema `1–58` 不纳入公开用户自动升级承诺 |
| GitHub Releases | 当前已打 tag 的公开 Release 仍仅为 **`v0.1.0`**（2026-10-29）；`v1.0.0` 正式发行物尚未打 tag 发布 |

---

## 2. 已落地能力清单

- **Workspace 与隔离根**：`Root` 工作区直连项目目录（`ProjectRootDirect`），`Child` 工作区使用独立 `git worktree`（`IsolatedGitWorktree`）或快照副本（`IsolatedSnapshotCopy`）；临时子 Agent（`spawn_agent`）严格只读。
- **权限与 Linux 沙箱**：
  - 合格 Linux 环境默认进程执行模式为 `NativeOsSupportedOnly`（`bwrap` + seccomp）；新 Workspace 自动初始化 `WorkspaceWrite × Enabled` 基线与默认 `Ask` 模式，授权跨任务与重启持久有效，子工作区不可超出父工作区上限，用户撤销决策不可由 Parent 绕过。
  - 环境缺失合格材料时严格 fail-closed 保持 `Disabled`，绝不静默回退到无隔离执行或伪造授权。
  - 网络采用 `Linux Workspace Network V2` 受控代理模型（公网 HTTPS/HTTP、按项目 HTTPS Git 凭据、同沙箱 loopback 与受控开发预览映射，禁宿主机内网穿透与 `~/.ssh` 透传）。
- **内置工具（12 个）**：本地核心 10 工具（`read`、`write`、`edit`、`patch`、`delete`、`move`、`list`、`glob`、`grep`、`shell`）+ 受控联网只读工具（`fetch`、可选自配 Key 的 `websearch`）；未接通授权存储的动态自定义项目工具保持关闭。
- **原生模型 Provider（4 大协议族）**：`openai-responses`、`openai-chat-completions`（兼容 DeepSeek / Qwen / OpenRouter 等）、`anthropic-messages`、`gemini-generate-content`；支持首次运行连接检查、本地私有凭据保存、设置页多模型常态管理与热重载、429/5xx 退避重试与流式空闲超时。未配置或连接失败时阻断任务启动。
- **独立验证与原子验收**：独立验证在 `${ARBOR_DATA_DIR}/verification-runs` 隔离临时副本上运行，仅允许只读工具与测试 `shell`（禁源码写工具），结束即清理副本并保留证据；`AcceptWorkOutcome` 单事务原子闭合 `Work`（Root 仅人工验收，Child 由 Parent 验收并受变更集边界守卫）。
- **崩溃恢复与防重入**：所有非取消型终端 Provider 失败写入持久 `WorkReadmissionGateStore`，阻止同一 Work revision 跨 Execution 无限重入；`OutcomeUnknown` 严禁静默自动重放，一律挂起产出 Attention 等待人工确认。
- **Web 工作台与 CLI**：中英双语、明暗双主题 Web 工作台（Tailwind + Radix Primitives），覆盖项目切换、Workspace 树、对话、内联审批卡、关注事项页、Diff 评审与设置页；CLI 统一入口支持 `open` / `start` / `stop` / `doctor` / `sandbox` / `models` / `backup` / `upgrade`。
- **数据备份与恢复**：支持离线一致性备份（SQLite 在线备份 API + `.blobs` + `.project-directories`）、SHA-256 校验与独立目录恢复（详见 [`docs/guides/BACKUP_RESTORE.md`](guides/BACKUP_RESTORE.md)）。

---

## 3. 架构与工程治理现状

- **包依赖 DAG**：由 `tests/architecture/package-dag.test.ts` 强制守护，`rev-dep circular --ignore-type-imports` 保持 0 循环依赖。
- **CI 质量门禁（`.github/workflows/ci.yml` + `codeql.yml`）**：包含 `plan`、`static`（Biome lint、`tsc -b` + `tsconfig.test.json`、`pnpm architecture`、`pnpm test:manifest`、设计链校验、文档链接校验、语义命名与 800 行源码门禁）、`build`、4 分片核心单测 + V8 覆盖率、`web`、10 分片真实进程功能测试、`functional-ui`（Playwright）、`health` 与 `Arbor CodeQL`，由 `Arbor Merge Gate` 统一汇聚。
- **架构复杂度审阅与 Batch 1 收敛**：已完成自动化审阅脚本与报告（[`docs/reports/architecture-audit/README.md`](reports/architecture-audit/README.md)），并完成了失效维护脚本修复、无效 Port/Tag 清理、生产测试桩迁入 `packages/testkit`、`CommandHandlerRegistry` 与 `RunnableWorkSource` 收敛（PR `#196`–`#199`）。

---

## 4. 未闭合边界与开放事项

- **正式发行资格**：干净检出 Linux `x64`/`arm64` 发行包端到端验收（含真实 Provider、命令构建测试、独立验证、人工验收与跨重启恢复）与 `v1.0.0` 正式发布仍在进行中，进展见 [`docs/reports/RELEASE_PROGRESS.md`](reports/RELEASE_PROGRESS.md)。
- **Design Gaps**：`R1-01`（`del_`）与 `R1-02`（`backup.json`）已于 2026-12-02 裁决闭合，当前无未裁决 Design Gap（见 [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md)）。
- **后续架构收敛（Batch 2）**：剩余 12 个仅测试可达生产文件（`ARCH-06`）、9 个未装配 Port 所有权分类（`ARCH-03`）、核心编排函数职责边界（`ARCH-05`）及存量历史阶段命名清零按计划分批推进。
