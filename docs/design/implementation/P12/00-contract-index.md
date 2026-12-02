# P12 — 00 Contract Index

> [!NOTE]
> **历史阶段档案（Superseded by Design v2.0）**：本目录记录早期分阶段建设时期的契约快照，仅供历史溯源与既有门禁锚点查阅。当前生效的规范契约已统一归并至 [03-detailed-implementation-design.md](../../03-detailed-implementation-design.md)（v2.0）及按领域划分的 [implementation/domains/](../domains/)（总索引见 [implementation/README.md](../README.md)）。

> **MAC successor (DID v1.31):** Authority, Permission, ToolRuntime and safety
> ceilings remain. Executable/control exact approvals share the MAC
> `ActionApproval` semantic contract; physical ledger convergence is MAC-P4.
> Owning Effect errors must be typed and active legacy branches isolated. See
> `docs/design/implementation/MAC/**`.

**Authority:** DID v1.14 §11 P12, §2.1, §6.3, §7.2/§7.5/§7.6/§7.9, §8.4/§8.5/§8.16A, §9.1/§9.7, §10.1/§10.2/§10.4.1/§10.5, §12.3/§12.10, §13; v1.13 G4/G6; v1.14 G1–G8; SD v1.3 §6.1/§6.2/§7.7/§8/§8A/§10.2/§10.7/§12/§13/§14; P0–P11 contracts.
**Status:** **FROZEN** — four independent review rounds complete; **Blocking = 0**.

## Accepted owner amendment — EA-DG-01 (DID v1.39)

Fixed proposal SHA-256:
`E4F1B2935E0397292049BB3FDB1AB5847B02443CCE1B55A9827F823C63F145EB`;
acceptance/landing records:
`planning/results/EA-DG-01-governance-acceptance.md` and
`planning/results/EA-DG-01-contract-landing.result.md`.
P12 `02` keeps approval production pure and adds Runtime-owned
Step/LogicalAction/callRef/ToolInvocation identity to exact approval facts;
stable ApprovalId excludes candidate `now`/expiry, while the Application
looks up first and reuses the committed TTL. `ResolveExecutableApproval`
decision authority binds an authenticated human and exact route/project/
workspace/Execution/revision. P12 reads no repository and performs no decision,
mutation or approval consumption.

## P12 scope (DID §11 P12)

```text
Plugin SDK / SPI（PluginId / PluginVersion / PluginSdkApiVersion + compatibility policy）
Project tool explicit registration（content/version-bound trust；project-local 不自动可信）
Authority Resolver production plane（pure/deterministic；只产 trusted facts）
more providers/tools
remote Worker（single-writer control plane；WorkerId + WorkerIncarnationId）
StorageScaleAssessment + DurabilityEnvelope / backup-restore / RPO-RTO / restore drill
observability / health / usage（derived operational state）
Runtime Safety Envelope 六维补全（§8.16A cross-phase closure）
security hardening
performance
```

## Phase state (explicit)

```text
P12 design closure COMPLETE (contracts FROZEN; four-way review Blocking=0)
P12 planning COMPLETE (phase plan + task contracts; planning review Blocking=0)
P12 implementation COMPLETE; P12 FORMALLY CLOSED
```

## P12 completion blockers (must remain explicit throughout closure)

```text
1. region-encoding correctness fix
2. ToolCatalogPort inherited contract correction
3. full §8.16A Runtime Safety closure
4. Authority Resolver production plane
5. SecretStorePort / SecretRef + real adapter
6. observability / health / usage plane
7. StorageScaleAssessment + DurabilityEnvelope
8. Remote Worker transport / identity boundary
9. Plugin SDK / compatibility / trust model
```

## Governance decisions (v1.14 G1–G8) → placement

| G | Decision | Placement |
|---|---|---|
| G1 | Plugin SDK/SPI + `PluginId`/`PluginVersion`/`PluginSdkApiVersion` compatibility; Project tool explicit registration + content/version-bound trust | `01` |
| G2 | Authority Resolver production plane (pure/deterministic; no CommandGateway/mutation/approval/tools); `SecretStorePort` correction | `02`, `03` |
| G3 | §7.6 authoritative: `ToolCatalogPort` resolves model-facing `ToolDefinition` | `07` |
| G4 | P12 owns operational Observability/Health/Usage (derived, non-authoritative; unknown cost ≠ 0) | `04` |
| G5 | SQLite default; `StorageScaleAssessment`; DurabilityEnvelope/backup/RPO-RTO/drill | `05` |
| G6 | Remote Worker; single-writer control plane; `WorkerId`+`WorkerIncarnationId`; no direct DB | `06` |
| G7 | §8.16A six-dimension completion gate | `08` |
| G8 | No `verification-runtime` package; physical catalog corrected (DID). Correction also removes the stale `verification-runtime` entry from `tests/architecture/package-dag.ts` `ALLOWED_EDGES` and reconciles `environment-resolver-local` / `sandbox-worktree` to `adapters/* → domain, ports` (DF-16, F3) | `01` |
| — | region-encoding correctness (P11 convergence C2) | `09` |
| — | transport shells (v1.13 G6); cross-phase daemon/transport deferrals | `10` |
| — | more providers/tools | `12` |
| — | security hardening + performance mechanism | `13` |
| — | performance assessment artifact (measurement / verdict) | `05` |
| — | acceptance / exit criteria / blocker gate | `14` |

## Documents

| Doc | Owns |
|---|---|
| `01-plugin-sdk-spi.md` | Plugin/SPI identity, compatibility policy, plugin categories, Project-tool registration + trust |
| `02-authority-resolver.md` | Authority Resolver production plane; `PermissionGrant` store; External Stop/Admit resolution |
| `03-secret-store.md` | `SecretRef`/`SecretMaterial`, typed failures, adapter, no-leak invariant |
| `04-observability-health-usage.md` | Operational observability/health/usage plane (derived) |
| `05-storage-scale-durability.md` | `StorageScaleAssessment`; SQLite default; DurabilityEnvelope/backup/RPO-RTO/drill |
| `06-remote-worker.md` | Remote Worker transport, identity, single-writer mediation |
| `07-toolcatalog-model-facing.md` | `ToolCatalogPort` model-facing resolution (inherited correction) |
| `08-runtime-safety-completion.md` | §8.16A six dimensions with the eight evidence facets + DID v1.20 AgentLoopStep fenced-transition/schedulability successor |
| `09-region-encoding-convergence.md` | Region encoding correctness (P11 C2) |
| `10-transport-shells.md` | HTTP/WS/CLI/web shell/auth/deployment transport |
| `12-providers-tools.md` | more providers/tools: additional `ProviderPort` / `CanonicalProviderEvent` adapters + tool additions |
| `13-security-performance.md` | security hardening + performance |
| `14-acceptance.md` | P12 acceptance story, exit criteria, blocker gate |
| `00-contract-index.md` | this index |

## Cross-phase deferrals owned by P12

| Deferred surface | Source | Placement |
|---|---|---|
| recovery daemon / composition surface | P9 `00`:43 | `10` |
| consumer-loop daemon wiring (verification/completion, offset-driven) | `planning/results/P8.result.md`:63 | `10` |
| production daemon | P8 `00`:33 | `10` |
| drift-watcher probe trigger | P11 `05` §2 | `10` |
| snapshot pruning / retention policy | P11 `02` §3 (:28) | `05` |
| Search view semantics (P10-owned, unfrozen) — **out-of-v1 deferral**; P12 delivers transport mechanism only, never query/index semantics | P10 `01`:19 | `10` |

## P11 convergence item disposition

| P11 convergence item | Disposition |
|---|---|
| region encoding (C2) | `09` |
| `advanceAnchor` residual exposure | `05` |
| `parseSnapshotBlob` mtime roundtrip | `05` |

## Boundaries (explicitly out of P12)

- Canonical domain semantics (DID-owned); view semantics (P10); dependency coordination (P7); verification verdict/acceptance (P8); P9 runtime fault hardening; new distributed consensus / multi-writer control plane; `verification-runtime` package; changes to frozen P0–P11 command/port semantics beyond the corrections listed in §completion blockers and the tracked P12 contract revisions below.

## Tracked P12 contract revisions (F4, F9, NEW-11)

Revisions P12 explicitly owns against frozen P0–P11 contracts or the frozen DID
§7.2 port catalog. None is an implementation choice; each is contract-visible.

| # | Revision | Frozen surface | Placement |
|---|---|---|---|
| TR-1 | `advanceAnchor` removed from the public `ports` surface (advancement reachable only via the REC internal capability) | P11 `01`; `planning/results/P11.result.md:55` | `05` |
| TR-2 | `parseSnapshotBlob` replaced by a collision-free structured encoding (ISO mtimes containing `:` round-trip exactly) | P11 `02`; `planning/results/P11.result.md:57` | `05` |
| TR-3 | required `ContextFragment.provenance` field (`InformationTrustMetadata`) — source-breaking / MAJOR at the model-context boundary (not additive) | P3 `02` §10 / DID §8.4A | `13` |
| TR-4 | `ProviderFailureKind` **closed** union (add/remove/rename = MAJOR SPI change) + `ModelCapability` optional fields; six frozen tags keep their retry dispositions | P3 `01` §6/§8 | `12` |
| TR-5 | `UsageReq` row `cost` (hardcoded `0`) → `UsageCost` ADT (`Unknown` ≠ `0`) | P10 `05` §1 / SD §7.7 | `04` |
| TR-6 | `HealthPort` added to the frozen DID §7.2 port catalog (P12 addition; declared in `packages/ports`) | DID §7.2 | `04` |
| TR-7 | migration-baseline advance: P12 ordered migrations `0011_lease_worker_incarnation` (`06`), `0012_permission_grants` (`02`), `0013_project_tool_registry` (`01`); `PRAGMA user_version` 10 → **13** (`== max(applied id)`) | P1 `06` §5 / P2 `04` §3.2 | `06`, `02`, `01` |
| TR-8 | `VerifiedRuntimeCommandAuthority` external-origin widening (`AdmitExecutionAuthority` / `StopExecutionAuthority` add `"External"`) | P2 `01` §2 / P2 `00` R1 / DID §4.1 | `02` |
| TR-9 | lease-triple port evolution: `LeaseRecord` + `ExecutionRepository.{tryAcquireLease,renewLease,releaseLease}` + `LeaseService` + `SessionRepository.appendEntry` fence + `FenceStopCheck` gain `worker_incarnation_id` | P2 `02` §3/§6, `03` §2, `04` §3.2 | `06` |
| TR-10 | optional `RuntimeSafetyObservation` channel widening the frozen P2 `RuntimeSafetyGate.admitActivity` (additive third argument) | P2 `02` §5 | `08` |
| TR-11 | `ToolCatalogPortService.definitions()` → `visibleRefs()` + `resolveForModel()` (model-facing resolution; P12 completion blocker #2) | P3 `01` §1/§2; P4 `01` §1 | `07` |
| TR-12 | Host-registered Project Resource Profile catalog and path-free authenticated bootstrap listing; P1 owns the immutable lookup Port; resolver/authority remains unchanged | SD v1.13 §4.5.1; DID v1.36 §4.1C; P1 `02` | `10` |

TR-12 is an additive FT-DG-01 bootstrap contract. It does not reopen the other
P12 phase closures and does not claim F21 qualification or FT-DG-01 completion.

### DID v1.20 successor (not a historical P12 reopen)

`08` additionally records the AgentLoopStep write/scheduling obligations adopted by
DID v1.20: every durable handoff transition validates the full lease-holder
triple; long immediately-ready loops yield so TTL/3 renewal can commit; durable
AgentLoopStep monotone progression remains durable P9 recovery evidence but
does not by itself set the P12-DG-01 shared D2/D4 `durableProgress` signal. This
is a cross-phase successor contract, not implementation authorization and not
a reopening of P12's historical completion.

### Accepted P12-DG-01 — D2/D4 shared progress signal (2026-10-24)

Under `ACCEPT_P12_DG_01_D2_D4_PROGRESS_CONVERGENCE` (accepted fixed-package
SHA-256 `8E737E2F0E4C423D7A4AAD05B3F44CAA3E9C618DA1E451F3AB7F5C8F60AA5E71`),
P2's existing `durableProgress` observation is the shared D2/D4 reset signal.
P3 reports true only for a newly committed successful terminal sourced
AgentAction outcome or an attributable authoritative application/canonical
mutation. Typed unsuccessful outcomes remain model-visible but do not reset
either safety history. Provider result/ModelOutput-only commits, Session text,
AgentLoopStep state/cursor progression, and P9 replay/handoff bookkeeping do
not count by themselves. P2 retains its existing counter algorithms, P3
producer ownership and the existing observation-port shape. The exact owner
semantics and acceptance evidence are recorded in
`planning/results/P12-DG-01-d2-d4-progress-convergence-acceptance-and-landing.record.md`.

Implementation authorization is separate and conditional on a post-landing
review reporting Blocking = 0. No implementation or P12 closure is implied by
this design landing.

**Propagation status (B-2 reconciliation).** TR-1/2/5/6/8/9/10/11 are propagated
back to their owning frozen contracts as documentation reconciliation (no
semantic change): TR-6 → DID §7.2; TR-8 → P2 `01` §2 / P2 `00` R1; TR-9 → P2
`02` §2–§4/§6, `03` §2–§4, `04` §3.2/§4, `01` §7; TR-10 → P2 `02` §5; TR-11 →
P4 `01` §1 / P4 `00` F2; TR-5 → P10 `05` §1; TR-1 → P11 `01`; TR-2 → P11 `02`.
Each site carries a short `P12 TR-n propagation` note. (TR-3/4/7 own other
surfaces and are out of this B-2 scope.)

## Recorded clarifications (review dispositions)

| # | Clarification |
|---|---|
| P12 cross-contract completeness correction | `01` §5.2 / `07` §2: add the committed-read enumeration seam `ProjectToolRegistry.listRegisteredToolDefinitions(projectId)` (no `TransactionScope`) and freeze `CataloguedTools = Builtins ∪ CommittedRegisteredProjectToolDefinitions` for `visibleRefs`/`resolveForModel`. `project_tool_registry` becomes project-scoped (`project_id` from the envelope) and one registration may contribute `definitions: ReadonlyArray<ToolDefinition>`. Registry identity `(pluginId, pluginVersion, contentHash)` and `ToolDefinitionRef(name, version, hash)` remain intentionally distinct. Governance-approved targeted correction; no DID change, no closure reopen. |


| # | Clarification |
|---|---|
| NEW-9 | DID §9.1 `multiRuntimeConcurrentWrite` is **retained as a trigger candidate, non-v1**: it is not in the v1 actionable trigger union (`05` §3 `DbHa` / `SqliteWriteContention` only) and is governance-gated — a future multi-writer deployment is a DID control-plane governance change, not a P12 implementation option. |
| NEW-11 | The `HealthPort` catalog addition (TR-6) and the migration-baseline advance (TR-7) are explicit P12 contract revisions, not silent implementation choices. |
| F1 | Search view semantics are **P10-owned and unfrozen** (`P10 01`:19). P12 records Search as an **out-of-v1 deferral** (cross-phase table above) — **not** a Design Gap — and implements no Search surface; supplies the transport binding only if/when P10 freezes a Search view contract. `10` §2 records the same disposition ("not a Design Gap"; see `14` §1 item 11 / EC-11). |

## Exit-criterion / architecture-test mapping (F3, F10)

| Target | Owner | Test file | Assertion |
|---|---|---|---|
| allow-list reconciliation (G8/DF-16): remove stale `verification-runtime`; reconcile `environment-resolver-local` / `sandbox-worktree` application edges | `01` | `tests/architecture/package-dag.test.ts` | no `verification-runtime` entry; `adapters/*` edges are `domain, ports` only (DID §10.4.1) |
| observability boundaries (G4) | `04` | `tests/architecture/p12-observability-boundaries.test.ts` | no scheduler/tool-admission import of the observability module; R channels exclude telemetry |
| package-DAG + closure invariants | `14` | `tests/architecture/package-dag.test.ts`; `tests/architecture/p12-closure.test.ts` | package DAG holds; CI-1..CI-7 asserted; every `planning/gaps/P12-*.md` absent or `CLOSED` |
| P11 residual amendments (TR-1 + G8/DF-16) | `05`, `01` | `tests/architecture/p11-closure.test.ts` (amended) | `advanceAnchor` absent from the ports public surface; adapter edges reconciled |

## Cross-phase closure invariants (review targets)

```text
CI-1  domain semantic mutation only via CommandGateway; runtime operational writes
      only via fenced Runtime ports (no resolver / observability / worker path
      mutates canonical domain state directly)
CI-2  no secret material reaches prompt / session / event / log / artifact
CI-3  no operational (metrics/log/health/usage) value is treated as authoritative
CI-4  every §8.16A safety dimension has mechanism + state + reset + rule + policy
      + violation action + durability + tests
CI-5  every P12 completion blocker is mechanically evidenced before P12 closes
CI-6  no tool placeholder in PortableModelRequest.toolDefinitions; the model-facing
      ToolDefinition is resolved via ToolCatalogPort (`07`)
CI-7  region encoding at every producer matches the frozen object encoding; narrow
      invalidation is reachable and tested end-to-end (`09`)
```

## Contract review (independent, four-way)

| Round | Scope | Result |
|---|---|---|
| 1 | four-way (fidelity / coverage / executability / risk) | 9 Blocking + materials — repaired |
| 2 | four-way re-review | 5 Blocking + materials — repaired |
| 3 | four-way re-review | 3 Blocking + materials — repaired |
| 4 | blockers + consistency | **0 Blocking** (materials/lows repaired) |

**Blocking = 0.**

## Status

**FROZEN.** Four independent four-way review rounds complete; **Blocking = 0**.
P12 planning is COMPLETE (`planning/phases/P12.md` + 13 task contracts; planning
review Blocking = 0). P12 implementation COMPLETE; P12 FORMALLY CLOSED.

DID v1.20 AgentLoopStep successor design is FROZEN / implementation AUTHORIZED
by DID v1.21 ALS-I1.

DID v1.22 SCRC adds compaction-loop safety and provider qualification surfaces
in `08`/`12`. These are additive successor contracts; migration 0019 and SCRC
implementation remain unauthorized and do not reopen historical P12 closure.

## Accepted Native OS Sandbox addenda

P12 `02` owns the exact CAPA sandbox command/provenance resolution; `10` only
transports the human command and P10-owned status/unavailable contracts;
`13` owns provider capability/security/performance requirements and `14`
owns the conformance matrix. These addenda change no unrelated P12 auth,
authority submission order, or worker identity contract. Runtime/provider
implementation remains separately authorized.

## Accepted full-chain Native Sandbox P12 scope (V21)

P12/02 resolves exact CAPA grant/provenance against P5's closed protected
bundle; P12/09 maps existing CanonicalResourceRegion only; P12/10 transports
P10's existing POST/Problem DTO, including non-persisted AttentionSource and
exact transient 503; P12/13 owns exact T2/T3 network/provider primitives and
evidence; P12/14 owns the per-tuple conformance matrix. No new endpoint,
Problem category, authority permission, persistence or migration is added.

## Accepted Native Sandbox producer mapping closure (V3)

P12/09 is a cross-reference only and does not change canonical region
encoding. P12/13 owns the exact
`FreshPerResolutionAndConnection` broker-control literal and T3 evidence
binding for configured limits; P12/14 owns the producer-mapping known-answer
and qualification acceptance cases. See P12/09/13/14 and the V3 acceptance
record/manifest.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

#### 1. 提案目的、版本基线与严格职责边界

本提案将项目负责人最终确认的 `v1.0.0` 后端产品决策 `B1`–`B6`（闭合 `Q-001`–`Q-003`、`Q-005`、`Q-009`–`Q-015` 及 `KP-000`、`KP-002`、`KP-003`、`KP-005`、`KP-013`、`KP-014`、`KP-017`、`KP-018`、`KP-019`、`GAP-TOOL-01`），按 `GOVERNANCE.md` 精确落地到冻结设计链（`01-scenarios.md` v1.13、`02-system-design.md` v1.28、`03-detailed-implementation-design.md` v1.69）及其所属实现子合同。

本提案严格遵守以下边界：
- **前后端并行解耦**：不修改 `P13/**`、`P14/**` 与 `apps/web/**` 组件实现；`@arbor/api-contracts` 在保持既有前端类型与测试锚点兼容的前提下，以 `effect/Schema` 增量导出后端新契约。
- **不直接宣称实现或资格完成**：本提案仅授权并固定 `v1.0.0` 后端目标合同；实际代码实现、单元测试、架构检查与同 commit Linux 发布资格仍须逐项通过门禁验证。
- **历史提案与设计链对齐**：同步将 `docs/proposals/2026-11-15-linux-workspace-network-v2/manifest.json` 的治理状态从历史遗留的 `PREPARED_NOT_ACCEPTED` 对账为 `ACCEPTED_AND_APPLIED`（保留原 `9801a907...` 提案文件与全部历史 SHA-256 记录不变），消除设计文档引用与提案清单之间的状态矛盾。

##### 9.0 P12 合同索引增补（归属 P12/00）

本补充将 `v1.0.0` 后端产品决策 `B1`–`B6` 索引至 `P12` 子合同：`01`（`GAP-TOOL-01` 与扩展边界）、`02`（新增命令纯解析器）、`04`（零默认遥测）、`05`（`v1.0.0` 自动备份与升级基线）、`07`（工具目录运行时过滤）、`10`（`/api/v1/*` 表面、热管理与 CLI 交付）、`12`（4 原生 Provider 与 12 工具）、`13`（Network V2.1 与权限安全规则）、`14`（双架构发行与全量验收）。
