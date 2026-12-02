# Linux 交付目标与发布准备度

更新日期：2026-12-02

> 本文件仅记录当前 `v1.0.0` Linux 单用户交付目标的达成状态与剩余阻断项；历史逐日检查点已归档至 Git 历史（tag `v0.1.0`）与 Release Notes。详细实现状态见 [`docs/CURRENT_STATE.md`](../CURRENT_STATE.md)，活动发布阻断项跟踪于 **GitHub Issues**（`is:issue is:open label:priority/p0`）。

---

## 1. 发布基线状态

- **目标版本**：`v1.0.0`（Linux `x64` / `arm64` 单用户本地 coding agent，MIT 许可证）
- **当前已发布 GitHub Release**：`v0.1.0`（2026-10-29，0 附件）；`v1.0.0` 尚未打 tag 或上传正式发行物
- **数据库基线**：Runtime Schema `59`（`arbor_release_lineage` 公开基线）

---

## 2. 交付维度准备度矩阵

| 交付维度 | 当前状态 | 关键事实与边界 |
|---|---|---|
| 核心领域与隔离工作区 | **主线已落地** | `Root`（`ProjectRootDirect`）与 `Child`（`IsolatedGitWorktree` / `IsolatedSnapshotCopy`）、持久工作区授权、`AcceptWorkOutcome` 原子验收与只读 `spawn_agent` 已在 `master` 落地 |
| Linux 原生沙箱与受控联网 | **主线已落地，待最终同包资格实证** | `bwrap` + seccomp、`NativeOsSupportedOnly` fail-closed、`arbor sandbox setup/check` 与 Network V2 代理已在主线落地；仍需在干净检出最终发行物上完成端到端实证 |
| 真实模型 Provider（4 协议族） | **主线已落地，待 L3 实证矩阵归档** | `openai-responses`、`openai-chat-completions`、`anthropic-messages`、`gemini-generate-content` 适配器、首次配置向导与热重载已落地；需在发布候选包上完成每协议族主力模型实证 |
| 独立验证与人工验收闭环 | **主线已落地，待同包真实验收** | `${ARBOR_DATA_DIR}/verification-runs` 临时只读副本隔离验证、只读工具 + 测试 `shell` 约束与 Web Diff 验收已落地；需在同一干净发行物上跑通完整真实模型开发 → 验证 → 验收旅程 |
| 数据备份、恢复与升级 | **备份/恢复已落地；跨版本升级待 `v1.0.0` 后实测** | `arbor backup create/verify/restore` 与 `arbor upgrade` 自动备份机制已落地（见 [`docs/guides/BACKUP_RESTORE.md`](../guides/BACKUP_RESTORE.md)）；`backup.json` vs `backup-manifest.json` 待 `R1-02` 裁决 |
| Web 工作台与 CLI | **主线已落地** | 中英双语、明暗双主题 Web 工作台与完整 `arbor` CLI 已通过 CI（Web 384 项单测 + Playwright UI 套件） |
| CI 与安全门禁 | **已落地并持续运行** | `Arbor CI`（`static` / `build` / 4 分片 `unit` / `web` / 10 分片 `functional` / `functional-ui` / `health`）与 `Arbor CodeQL` 全部接入分支保护 |

---

## 3. 发布前剩余阻断项

1. **同包端到端真实验收**：在干净检出构建的 Linux `x64`/`arm64` 发行包上，不依赖源码目录与 fake Provider，一次性走通“首装环境 → 真实模型配置 → 文件修改/构建/测试/受控联网 → 独立验证 → 人工 Diff 验收 → 重启恢复”全旅程。
2. **四协议族 L3 模型实证**：为 OpenAI、OpenAI 兼容、Anthropic、Gemini 至少各完成 1 个主力模型的真实资格实证并更新公开支持矩阵。
3. **待裁决设计缺口与安全告警收敛**：完成 [`docs/OPEN_QUESTIONS.md`](../OPEN_QUESTIONS.md) 中 `R1-01` / `R1-02` 人工裁决，清零高优先级发布阻断 Issue（见 GitHub Milestones 与 [`docs/KNOWN_PROBLEMS.md`](../KNOWN_PROBLEMS.md) 索引）。
4. **正式打 tag 与发行物发布**：生成带 SHA-256 校验和与完整第三方许可证清单的 Linux `x64`/`arm64` 发行包并发布 `v1.0.0` GitHub Release。
