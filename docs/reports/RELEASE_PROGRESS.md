# Linux 交付目标与发布准备度

更新日期：2026-12-19

> 本文件记录当前 `v3.2.0` Linux 单用户交付基线的达成状态与剩余真实环境资格实证项；历史逐日检查点已归档至 Git 历史（tag `v0.1.0`）与 Release Notes。详细实现状态见 [`docs/CURRENT_STATE.md`](../CURRENT_STATE.md)，活动工程与资格跟进项跟踪于 **GitHub Issues**（Milestones M#1–M#3）。

---

## 1. 发布基线状态

- **当前已发布正式版本**：`v3.2.0`（Linux `x64` / `arm64` 自包含发行包，附 SHA-256 校验和、`install.sh`、CycloneDX SBOM 与 SLSA 构建溯源证明；首个公开升级基线为 `v1.0.0`）
- **冻结设计链基线**：`docs/design/00`–`03`（`v3.1`），由 `scripts/governance/check-design-chain.mjs` 对齐 `docs/design/v3-baseline-manifest.json`
- **数据库基线**：Runtime Schema `61`（自 `v1.0.0` Schema `59`、`v3.0.0` Schema `60` 自动备份并无损前向迁移）

---

## 2. 交付维度准备度矩阵

| 交付维度 | 当前状态 | 关键事实与边界 |
|---|---|---|
| 双 LLM Semantic-CPU 与长程自治（`v3.0`–`v3.1`） | **主线已落地并发布** | `Planner` + `WarmMain`、`cpu_warm_sessions` 持久会话、`.blobs` 寄存器、双层 Dreaming 记忆整合、父工作区受控 `merge_child` 已在 `v3.1.0` 落地 |
| 核心领域与隔离工作区 | **主线已落地并发布** | `Root`（`ProjectRootDirect`）与 `Child`（`IsolatedGitWorktree` / `IsolatedSnapshotCopy`）、持久工作区授权、`AcceptWorkOutcome` 原子验收与只读 `spawn_agent` 已在 `master` 落地 |
| Linux 原生沙箱与受控联网 | **主线已落地，待同包真实模型全旅程归档** | `bwrap` + seccomp、`NativeOsSupportedOnly` fail-closed、启动期 ~12s 自动自愈、`arbor sandbox setup/check` 与 Network V2 代理已在主线落地；干净宿主机 + 真实 Provider 全旅程待归档（[#79](https://github.com/marcas-G/Arbor/issues/79)、[#90](https://github.com/marcas-G/Arbor/issues/90)） |
| 真实模型 Provider（3 原生协议族） | **主线已落地，待 L3 实证矩阵归档** | `openai-responses`、`anthropic-messages`、`gemini-generate-content` 三大原生协议族（旧 `openai-chat-completions` 已移除并在配置加载层 fail-closed）、自适应并发准入、首次配置向导与热重载已落地；需归档三协议族主力模型 L3 实证（[#85](https://github.com/marcas-G/Arbor/issues/85)、[#90](https://github.com/marcas-G/Arbor/issues/90)） |
| 外部独立验证器与 OS Delivery Gate | **主线已落地，待同包真实验收** | `${ARBOR_DATA_DIR}/verification-runs` 临时只读副本隔离验证、`changeset_digest` 去重、有界自动返工（`maxAutoReworkRounds = 2`）与 Web Diff 验收已落地（[#76](https://github.com/marcas-G/Arbor/issues/76)、[#89](https://github.com/marcas-G/Arbor/issues/89)） |
| 数据备份、恢复与跨版本升级 | **备份/恢复与 Schema 59→61 迁移已落地；留存库发行包演练待归档** | `arbor backup create/verify/restore`、`arbor upgrade` 升级前自动备份与保留修剪已落地（见 [`docs/guides/BACKUP_RESTORE.md`](../guides/BACKUP_RESTORE.md)）；`v1.0.0` → `v3.1.0` 真实留存用户库发行包升级演练跟踪于 [#78](https://github.com/marcas-G/Arbor/issues/78) |
| Web 工作台、设置扩展与 CLI | **主线已落地并发布** | 中英双语、明暗双主题 Web 工作台、全链路设置与扩展系统（MCP / Skills / Hooks / Plugins / 记忆 / 路由 / 定时任务 / 预算 / 通知）、定时自动备份与完整 `arbor` CLI 已随 `v3.2.0` 发布 |
| CI 与安全门禁 | **已落地并持续运行** | `Arbor CI`（`static` / `build` / 4 分片 `unit` / `web` / 10 分片 `functional` / `functional-ui` / `health`）、`Arbor CodeQL` 与 `Arbor Release` 全部接入分支与发版保护 |

---

## 3. 后续重点实证与收敛项

1. **三协议族真实模型 L3 资格实证与受控 CI 接线**（[#85](https://github.com/marcas-G/Arbor/issues/85)、[#90](https://github.com/marcas-G/Arbor/issues/90)）：在干净宿主机与 `v3.1.0+` 发行包上运行 `tests/capability/real-provider` 套件并归档 `openai-responses`、`anthropic-messages`、`gemini-generate-content` 主力模型实证。
2. **跨重启恢复与父子协同发行包级验收归档**（[#76](https://github.com/marcas-G/Arbor/issues/76)、[#78](https://github.com/marcas-G/Arbor/issues/78)、[#79](https://github.com/marcas-G/Arbor/issues/79)、[#89](https://github.com/marcas-G/Arbor/issues/89)、[#92](https://github.com/marcas-G/Arbor/issues/92)）：归档留存库跨版本升级、孤儿沙箱清理、Provider 终态阻塞跨重启以及 `merge_child` + Delivery Gate 全链路实证后逐项关单。
3. **工程结构持续收敛**（[#93](https://github.com/marcas-G/Arbor/issues/93)、[#95](https://github.com/marcas-G/Arbor/issues/95)）：推进 `apps/single-workspace` 裸 SQL 下沉至 SQLite 适配器端口以及 Effect 正式稳定版迁移。
