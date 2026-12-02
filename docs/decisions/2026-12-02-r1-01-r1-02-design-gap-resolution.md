# 设计缺口裁决记录：R1-01 与 R1-02（v2.0 设计链对齐）

- **决策日期**：2026-12-02
- **裁决人**：项目负责人（Manual Governor）
- **基线范围**：`docs/design/03-detailed-implementation-design.md`（v2.0）与 `docs/design/v2-baseline-manifest.json`

## 裁决结论

1. **R1-01（`DeliverableId` 前缀与活跃内部 ID 集合）—— 采纳方案 A**：
   - 将 `docs/design/03-detailed-implementation-design.md` §2.1 中的 `DeliverableId` 前缀由 `dlv_` 对齐为生产代码与已持久化记录使用的 `del_`（`packages/domain/src/ids.ts`），零破坏、无需数据迁移。
   - 在 §2.1 中显式补齐活跃内部事件与证据标识符集合：`MessageId`（`msg_`）、`ProviderTurnId`（`ptn_`）、`ToolInvocationId`（`tin_`）、`EventId`（`evt_`）、`EvidenceId`（`evd_`）、`ArtifactId`（`art_`）、`DecisionId`（`dec_`）、`PermissionGrantId`（`pgr_`）。
2. **R1-02（自动备份清单文件名）—— 采纳方案 A**：
   - 将 `docs/design/03-detailed-implementation-design.md` §7.2 中的自动备份清单文件名由 `backup-manifest.json` 对齐为生产代码（`apps/single-workspace/src/maintenance/backup-manager.ts`）与运维指南（`docs/guides/BACKUP_RESTORE.md`）统一使用的 `backup.json`。

## 一致性与基线更新

- 同步更新 `docs/design/v2-baseline-manifest.json` 中 `docs/design/03-detailed-implementation-design.md` 的 SHA-256 摘要及最新决策记录引用，并通过 `node scripts/governance/check-design-chain.mjs` 完整性校验。
- 在 `docs/OPEN_QUESTIONS.md`、`docs/CURRENT_STATE.md` 与 `docs/reports/RELEASE_PROGRESS.md` 中将 `R1-01` 与 `R1-02` 标记为已裁决闭合。
