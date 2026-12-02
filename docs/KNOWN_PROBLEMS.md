# 已知问题（已迁移至 GitHub Issues）

> [!IMPORTANT]
> **治理迁移声明（2026-11-29，Issue [#71](https://github.com/marcas-G/Arbor/issues/71)）**：本文件已停止作为活动缺陷登记簿维护。所有现存缺陷、发布阻断项、技术债与架构清理工作统一通过 **GitHub Issues** 与 **GitHub Milestones** 跟踪。
>
> **禁止在本文件中新增 `## KP-` 或 `### KP-` 问题段落**——CI 治理守卫（`scripts/governance/check-planning-archive.mjs` 与 `scripts/ci/health-metrics.mjs --enforce`）对此执行失败关闭检查。

## 如何查看与提交问题

- **查看当前开放缺陷与发布阻断项**：
  - 全部确认缺陷：[`is:issue is:open label:type/bug`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Atype%2Fbug)
  - 发布阻断项（P0）：[`is:issue is:open label:priority/p0`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Apriority%2Fp0)
  - 高优先级问题（P1）：[`is:issue is:open label:priority/p1`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Apriority%2Fp1)
  - 技术债与结构收敛：[`is:issue is:open label:type/technical-debt`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Atype%2Ftechnical-debt)
- **提交新问题**：请使用仓库标准 Issue 表单（`.github/ISSUE_TEMPLATE/`：`bug_report.yml`、`technical_debt.yml`、`feature_or_proposal.yml`），并按 `.github/labels.json` 标注 `type/*`、`priority/*` 与 `area/*` 标签；分类与关闭规范见 [`docs/engineering/issue-triage.md`](engineering/issue-triage.md)。
- **冻结设计链待裁决 Design Gaps**：v2.0 设计链一致性核对发现的 `R1-01`（`DeliverableId` `dlv_` vs `del_`）与 `R1-02`（自动备份清单 `backup-manifest.json` vs `backup.json`）已按治理规则登记于 [`docs/OPEN_QUESTIONS.md`](OPEN_QUESTIONS.md)，待人工治理裁决（严禁编码分支静默编辑 `docs/design/**`）。

## 历史 `KP-000`–`KP-021` 迁移索引

原文件完整历史保留在 Git 提交记录中（迁移前最后版本见 `279776ea:docs/KNOWN_PROBLEMS.md`）。全部 22 个历史 `KP-*` 编号与永久 GitHub Issue 的一对一映射如下：

| 历史编号 | GitHub Issue | 迁移时状态 | 优先级标签 | 摘要 |
|---|---|---|---|---|
| `KP-000` | [#77](https://github.com/marcas-G/Arbor/issues/77) | OPEN | `priority/p0` | 缺少普通用户可安装的正式 Linux 发行物 |
| `KP-001` | [#80](https://github.com/marcas-G/Arbor/issues/80) | OPEN | `priority/p0` | 缺少 clean-checkout 打包烟测与发布级资格门禁 |
| `KP-002` | [#78](https://github.com/marcas-G/Arbor/issues/78) | OPEN | `priority/p0` | 保留用户数据库的跨版本自动升级尚未支持（迁移登记时为 schema 57；当前源码公开基线为 schema 59） |
| `KP-003` | [#79](https://github.com/marcas-G/Arbor/issues/79) | OPEN | `priority/p0` | 普通完整命令任务尚未完成端到端交付资格（未资格化环境默认 `Disabled`） |
| `KP-004` | [#81](https://github.com/marcas-G/Arbor/issues/81) | OPEN | `priority/p2` | 传输层尚未实现多主体远程 Project 可见性隔离 |
| `KP-005` | [#82](https://github.com/marcas-G/Arbor/issues/82) | OPEN | `priority/p0` | 真实 Provider 原生协议适配与发布支持矩阵未完成 |
| `KP-006` | [#83](https://github.com/marcas-G/Arbor/issues/83) | OPEN | `priority/p1` | `tests/functional/pending/` 待定功能测试处置与清单清理 |
| `KP-007` | [#84](https://github.com/marcas-G/Arbor/issues/84) | OPEN | `priority/p1` | 历史审计证据与维护态文档/缺口状态标记漂移 |
| `KP-008` | [#132](https://github.com/marcas-G/Arbor/issues/132) | CLOSED (`completed`) | `priority/p3` | Web 单 chunk 超过 500 kB 构建警告（已由 `AppRouter.tsx` 路由级 `React.lazy` 解决） |
| `KP-009` | [#85](https://github.com/marcas-G/Arbor/issues/85) | OPEN | `priority/p1` | 真实 Provider 场景资格旅程尚未接入受控 CI 通道 |
| `KP-010` | [#133](https://github.com/marcas-G/Arbor/issues/133) | CLOSED (`completed`) | `priority/p0` | 本机 HTTP/WebSocket `Host` 与 `Origin` 校验缺口（已在 `transport/server.ts` 修复） |
| `KP-011` | [#86](https://github.com/marcas-G/Arbor/issues/86) | OPEN | `priority/p0` | 缺少自动备份计划与面向用户的缺失 Blob 恢复界面 |
| `KP-012` | [#134](https://github.com/marcas-G/Arbor/issues/134) | CLOSED (`completed`) | `priority/p0` | 文件写入权限拒绝的持久阻塞与界面授权恢复链路（已修复并验证；命令与验证器范围见 #79 / #76） |
| `KP-013` | [#87](https://github.com/marcas-G/Arbor/issues/87) | OPEN | `priority/p0` | 工具面仍缺少独立 `edit`/`delete`/`move` 与联网查询工具 |
| `KP-014` | [#88](https://github.com/marcas-G/Arbor/issues/88) | OPEN | `priority/p0` | 网络工具与外部扩展缺少生产级隔离执行边界 |
| `KP-015` | [#89](https://github.com/marcas-G/Arbor/issues/89) | OPEN | `priority/p0` | Child 跨层并行工作区、联网与停止恢复尚未完成统一真实验收 |
| `KP-016` | [#90](https://github.com/marcas-G/Arbor/issues/90) | OPEN | `priority/p0` | Workspace 沙箱默认执行能力已落地源码（登记时 schema 57；当前基线 schema 59），完整发行物验收未闭合 |
| `KP-017` | [#76](https://github.com/marcas-G/Arbor/issues/76) | OPEN | `priority/p0` | 独立验证器缺少命令沙箱策略绑定，完整命令任务无法闭合自动验证 |
| `KP-018` | [#75](https://github.com/marcas-G/Arbor/issues/75) | OPEN | `priority/p1` | 可执行命令审批表单将 `command`/`cwd` 脱敏为 `[redacted]` 却仍允许批准 |
| `KP-019` | [#91](https://github.com/marcas-G/Arbor/issues/91) | OPEN | `priority/p1` | `provider-fake` / `provider-testecho` 仍被正式组合根静态编译引入 |
| `KP-020` | [#92](https://github.com/marcas-G/Arbor/issues/92) | OPEN | `priority/p0` | 终态 Provider 失败的 Work-revision readmission hold 待完成完整发行物旅程验收 |
| `KP-021` | [#135](https://github.com/marcas-G/Arbor/issues/135) | CLOSED (`completed`) | `priority/p1` | AH7 reconcilable approval-drift 功能测试计数断言偶发抖动（已在 PR #12 / #22 修复） |

<!--
Frozen historical KP ID anchors retained solely for scripts/testing/check-manifest.mjs pending-disposition cross-reference validation (KP-000..KP-021; do not append new entries):
## KP-000 -> #77
## KP-001 -> #80
## KP-002 -> #78
## KP-003 -> #79
## KP-004 -> #81
## KP-005 -> #82
## KP-006 -> #83
## KP-007 -> #84
## KP-008 -> #132
## KP-009 -> #85
## KP-010 -> #133
## KP-011 -> #86
## KP-012 -> #134
## KP-013 -> #87
## KP-014 -> #88
## KP-015 -> #89
## KP-016 -> #90
## KP-017 -> #76
## KP-018 -> #75
## KP-019 -> #91
## KP-020 -> #92
## KP-021 -> #135
-->
