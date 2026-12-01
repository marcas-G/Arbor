# P1 — Contract Index

> [!NOTE]
> **历史阶段档案（Superseded by Design v2.0）**：本目录记录早期分阶段建设时期的契约快照，仅供历史溯源与既有门禁锚点查阅。当前生效的规范契约已统一归并至 [03-detailed-implementation-design.md](../../03-detailed-implementation-design.md)（v2.0）及按领域划分的 [implementation/domains/](../domains/)（总索引见 [implementation/README.md](../README.md)）。

**Authority:** DID v1.6 (phase-scoped closure). These documents are **not** a
fifth design layer; they are the P1-owned implementation contracts authorized
by DID §13.

## Accepted owner amendment — EA-DG-01 (2026-10-11)

Decision `ACCEPT_EXECUTABLE_APPROVAL_ISSUANCE_DECISION_RESUME`, fixed proposal
SHA-256 `E4F1B2935E0397292049BB3FDB1AB5847B02443CCE1B55A9827F823C63F145EB`;
acceptance and landing audit:
`planning/results/EA-DG-01-governance-acceptance.md` and
`planning/results/EA-DG-01-contract-landing.result.md`.

P1 `01`/`03` own the External `ResolveExecutableApproval` command and its
receipt-first, exact-route/revision transaction; `05` owns the durable
`ExecutableApprovalRequested/Resolved` journal-source event transaction;
`04` records forward migration 0038 after 0036 AH7/P36 and 0037 AH10 Deliver.
The 0038 rebuild must recreate 0033's `action_approvals_id_project` composite
UNIQUE key because the existing AssignWork target-binding foreign key depends
on `(approval_id, project_id)`.
P1 does not resolve human authority itself; P12 supplies the trusted decision
fact. The existing Control approval and direct-child AssignWork command
contracts are unchanged.

## Accepted AH7-DG-02 P39 schema/startup amendment (DID v1.40)

Accepted logical proposal SHA-256:
`D0A43BCDF3F95424BE7167B49D2170917B7605EE1E498A2601F2FFFB3DD6940B`;
accepted physical supplement SHA-256:
`D2FF13087BB7A1BC5C9D422B4D5CEDE56689F83E765F96615FE13561CE5D446C`.
P1 `04` owns migration ordering, `user_version` and the explicitly configured
SQLite sidecar-report schema/startup boundary; `06` owns preflight/report,
crash and platform qualification boundaries. P4 owns invocation/attempt/fact
DDL. P39 is the ordered 0039 suffix after accepted P36/P37/P38 owner contracts,
but their real migration implementation/registration is not integrated here.
No claim of Windows, sidecar power-loss, or migration qualification is made.

## Accepted AH7-DG-01 / P39-P40 compatibility owner amendment (DID v1.41)

Accepted hashes: DG01 logical `19EFED54E037D3E2EC6F4D273D917F5249195650E5E41B3DCFF8DEB9784F29CD`;
P40 physical `5B61E0FF922A10D225FD5DAEA00176BD16C5C0B39484D626B7FEF6340516373A`;
P39/P40 compatibility addendum `8B8E5D3C5729CF5619605DA8D8DF34BA00E1F817E80A743555029F331690E830`;
matrix `AD9AB72D0AA51AB84F4194EC2BF4BB90EC957BD062788C480BCBDD39B8E8DD35`.

P1 `04` owns the global `0036→0037→0038→0039→0040` user_version and startup
boundary; `06` owns cumulative-migration recovery/failure cases. P39 may land
as schema, but `user_version=39` is maintenance-only: no Agent/P4 Runtime
startup or release until cumulative P40 commits version 40. P40's runtime
binary must understand the accepted RNO v1 observation branch or refuse schema
40. Cross-process migration serialization, P36–P40 prefix integration and
P39 Windows/sidecar qualification remain gated. P39 sidecar/preflight and
earlier migration bodies are unchanged.

```text
Detailed Implementation Design v1.68 (frozen)
        ↓ delegates phase-scoped closure
docs/design/implementation/P1/**   (these contracts)
```

DID §13 now points at `docs/design/implementation/P1/**`; a conflict resolves
in favor of the DID.

## Documents

| Doc | Owns |
|---|---|
| `03-transaction-model.md` | `TransactionScope` service, single-transaction command resolution, fingerprint comparison, concurrent duplicate protocol, fence/stop split |
| `01-command-contracts.md` | failure vocabulary, generic pipeline, fingerprint algorithm, P1 command payload/result/rejection/event, exact receipt replay for result fields using the closed ProviderTurnId codec |
| `02-port-contracts.md` | P1 repository/port method sets, Effect A/E/R, transaction participation |
| `05-event-journal.md` | sequence scope + durable counter, `eventVersion`, offset/projection boundary, poison handling |
| `04-sqlite-schema.md` | DDL, cyclic FKs, indexes, resource-region encoding, migration, retention |
| `06-recovery-matrix.md` | crash-point matrix, durability, attempt recording |
| `07-agent-loop-step-command-identity.md` | DID v1.20 LogicalActionId/LogicalSettlementId、generation-scoped CommandId、receipt-first takeover eligibility; accepted AH10 direct-child AssignWork and P7 Deliver legacy proof exceptions |
| `00-contract-index.md` | this index |

## Gap closure mapping

| Gap | Status | Closed by |
|---|---|---|
| P1-DG-01 | RESOLVED (DID v1.5) | DID §6A.15 |
| P1-DG-02 | RESOLVED (DID v1.5) | DID §9.9; implemented by 01/03/04 |
| P1-DG-03 | RESOLVED (DID v1.5) | algorithm frozen in 01 §4 |
| P1-DG-04 | RESOLVED (DID v1.5) | DID §9.7; implemented by 03/04 |
| P1-DG-05 | RESOLVED (DID v1.5) | DID §12.11; implemented by 01 |
| P1-DG-06 | **RESOLVED** (phase-scoped) | 05 (+ 04 sequence table) |
| P1-DG-07 | **RESOLVED** (phase-scoped) | 04 |
| P1-DG-08 | **RESOLVED** (phase-scoped) | 04 (+ 02) |
| P1-DG-09 | **RESOLVED** (phase-scoped) | 04 (+ 06) |
| P1-DG-10 | RESOLVED (DID v1.5, port classification) | sub-items closed by 01 (AssignWork, child-workspace, ID generation) and 02 (port ownership) |
| P1-DG-11 | **RESOLVED** (phase-scoped, authority-as-input-fact) | 01 §2A (VerifiedCommandAuthority + exact-match), 03 §3.1 (replay before authority), 02 §4A (boundary input) |

## P1 command set

`CreateProject`, `CreateChildWorkspace`, `AssignWork` (DID §11).

## Status

FROZEN (contracts) — 4-way review rounds 1–4 complete, **Blocking = 0**.
All P1-DG-01…11 are RESOLVED. **P1-DG-11** was resolved by manual governance as
"authority as a trusted Application input fact" (`01` §2A): P1 defines only the
`VerifiedCommandAuthority` shape and a deterministic exact-match rule; it does
not implement a Permission/RBAC/Authority Resolver and has no default-allow.
No frozen DID document was modified while producing these contracts (DID v1.6
was a separate governance patch).

**v1.20 successor:** `07` is an additive cross-phase design contract. It does
not reopen P1 completion and does not authorize AgentLoopStep implementation.

## Native OS Sandbox governance addendum

`ACCEPT_NATIVE_OS_SANDBOX_CONVERGENCE_V1` and
`ACCEPT_NATIVE_OS_SANDBOX_COMMAND_AUTHORITY_AMENDMENT_V3` add the exact
`DecideSandboxPolicy`/`GrantPermission` authority and persistence contracts
to `01`–`06`. P1 owns the command receipts, immutable policy decision,
issuer-provenance row, migration contract, two versioned events and recovery
atomicity. See the landing record for accepted hashes and the file manifest.
The current-main acceptance and schema-48 rebase are recorded in
`planning/results/native-os-sandbox-schema48-design-landing-acceptance.record.md`
and its companion manifest.

## Accepted Native OS Sandbox schema-48 storage amendment

P1 `04` owns migrations `0049_sandbox_policy_and_grant_provenance`
(requires schema 48; exact durable decision/provenance storage) and
`0050_sandbox_provider_unavailable_fact` (requires schema 49; V5 fact,
queue and marker storage). P1 `05` owns the
`SandboxProviderUnavailable(v1)` wake event. P9 owns the immutable source
fact and P10 the retained admission queue/Attention marker. These migrations
are design-only: neither is registered nor activated, and no database is
upgraded.

## V21 RecoveryBinding Attention compatibility note

P1 `01`/`03`/`04`/`05`/`06` own the complete human wire/CAS/fingerprint,
linearized result/receipt/decision/event join, unchanged DDL, and restart
matrix. `executions.episode_revision` is the already existing P2/EGP CAS
source. P1 owns no new RecoveryBinding fact/event/table/schema; the V21
SandboxRecoveryBindingFailure is a non-persisted P10 projection.

## Accepted Native Sandbox producer mapping closure (V3)

P1 `01`/`03` consume the exact P5 SandboxAuthorityBundleV2 and P11 complete
ResourceBoundary producer, bind the existing operatorConfig revision/digest,
and accept only bounded stable audit refs. The established
DecideSandboxPolicy CAS, receipt-first replay, result/digest join and
transaction boundary remain unchanged; no new payload field, fingerprint
input, event or DDL is introduced. Details are in `01`/`03` and the V3
acceptance record/manifest.

## Accepted Sandbox Policy Candidate Read Model V5

P1/01 accepts only the existing DecideSandboxPolicy payload and common full
authority-bundle CAS for both variants; candidate IDs/list/reason are not
command fields. OsEnforced alone retains the registry branch precondition.
Candidate read is P10 projection data, not P1 authority or fingerprint
input. See P1/01 and the V5 acceptance record.

Accepted pre-intent CandidateRead binds its exact P3 Action and P4 Pending
Executable approval through read-only preparation and P1's final
transaction-scoped CAS. Source drift uses the two additive existing-tag stale
safe fields `ActionRevision` and `ExecutableApprovalRevision`; the latter
also covers trusted-time expiry. P1 wire, semantic fingerprint, handler
schema 2, receipt-first replay and SQLite schema remain unchanged. See
P1/01/03/04/06 and the accepted bootstrap manifest.

The internal P4 `SandboxPolicyPreIntentRequirementV1` source tuple is compared
structurally field-by-field and is not serialized, hashed, persisted or added
to the command fingerprint. P1 resolves the pinned action through existing
P11 rules outside the transaction and rechecks only the existing
Workspace/ResourceBoundary/selected-profile handle and P5 source CAS inside;
no target digest is added. See P4/06, P1/03 and the source-proof correction
decision.

## Accepted candidate profile binding digest V6

P1/01 keeps the existing profile-specific
`expectedSandboxHandleBindingDigest` CAS. P13 maps only the selected P10
candidate's digest to that field; candidate ID remains presentation-only.
No P1 wire or persistence contract changes. See the V6 acceptance record.

## Accepted Option A exact provider selector (2026-10-20)

P1/01 adds required OsEnforced `providerVersion` and
`capabilityRevision`, advances only the DecideSandboxPolicy handler schema
to 2, and retains schema 1 for exact prior-receipt replay. P1/03 binds those
fields to one exact Supported row in the verified P5 V2 snapshot; the
existing full-bundle/registry/boundary CAS and schema-50 storage remain
unchanged. No new result version, SQL object, migration, event, rejection
tag, or implementation authorization is introduced. Accepted proposal SHA-256
`02D2687AA87D6E2B08D06090F293961CCBCFDFF884B6348872D42AFAA59B3013`.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

#### 1. 提案目的、版本基线与严格职责边界

本提案将项目负责人最终确认的 `v1.0.0` 后端产品决策 `B1`–`B6`（闭合 `Q-001`–`Q-003`、`Q-005`、`Q-009`–`Q-015` 及 `KP-000`、`KP-002`、`KP-003`、`KP-005`、`KP-013`、`KP-014`、`KP-017`、`KP-018`、`KP-019`、`GAP-TOOL-01`），按 `GOVERNANCE.md` 精确落地到冻结设计链（`01-scenarios.md` v1.13、`02-system-design.md` v1.28、`03-detailed-implementation-design.md` v1.69）及其所属实现子合同。

本提案严格遵守以下边界：
- **前后端并行解耦**：不修改 `P13/**`、`P14/**` 与 `apps/web/**` 组件实现；`@arbor/api-contracts` 在保持既有前端类型与测试锚点兼容的前提下，以 `effect/Schema` 增量导出后端新契约。
- **不直接宣称实现或资格完成**：本提案仅授权并固定 `v1.0.0` 后端目标合同；实际代码实现、单元测试、架构检查与同 commit Linux 发布资格仍须逐项通过门禁验证。
- **历史提案与设计链对齐**：同步将 `docs/proposals/2026-11-15-linux-workspace-network-v2/manifest.json` 的治理状态从历史遗留的 `PREPARED_NOT_ACCEPTED` 对账为 `ACCEPTED_AND_APPLIED`（保留原 `9801a907...` 提案文件与全部历史 SHA-256 记录不变），消除设计文档引用与提案清单之间的状态矛盾。

##### 5.0 P1 合同索引增补（归属 P1/00）

本补充将 `v1.0.0` 后端对齐包（`B1`、`B5`）索引至 P1 子合同：
- `P1/01-command-contracts.md`：增补 `CreateReplacementWork`、`RebindProjectDirectory`、`SetWorkspacePermissionMode`、`ResolveOutcomeUnknownAction` 及 `SealedReadOnly` / 未重绑只读旧 Project 拒止规则；
- `P1/02-port-contracts.md`：增补封存态、目录重绑、Workspace 权限模式与记住规则、`arbor_release_lineage` 存储端口语义；
- `P1/04-sqlite-schema.md`：确定 `v1.0.0` 最终公开 Schema 基线、`arbor_release_lineage`、Work 封存字段、Workspace `permission_mode` 与记住规则表；
- `P1/06-recovery-matrix.md`：补充 `v1.0.0+` 升级前一致性备份、SHA-256 校验与迁移失败无损中止矩阵。
