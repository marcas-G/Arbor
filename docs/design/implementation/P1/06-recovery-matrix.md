# P1 — 06 Recovery Matrix

**Authority:** DID v1.6 §7.4, §12.5, §12.6, §9.1, §9.9, §6A.5, §5.4
**Status:** P1 phase-scoped closure (revised after 4-way review)
**Closes:** the P1 crash-point matrix.

P1 uses **one transaction per semantic command** (no durable `Pending`), with
`BEGIN IMMEDIATE` for write scopes and `PRAGMA synchronous = FULL`
(`04-sqlite-schema.md` §1).

## 1. Command transaction crash points

| # | Crash point | Durable observation | Recovery action | Guarantee |
|---|---|---|---|---|
| C1 | before transaction starts | nothing | caller retries same CommandId | no resolution |
| C2 | after BEGIN, before any write | nothing (rolled back) | retry | no resolution |
| C3 | after canonical writes, before event append | nothing (same tx, rolled back) | retry | atomicity |
| C4 | after event append, before COMMIT | nothing (same tx, rolled back) | retry | atomicity |
| C5 | during COMMIT | WAL: committed **or** not | re-read `commands` row by CommandId | all-or-nothing |
| C6 | after COMMIT, before response | `commands` row (+ state/events if Committed; receipt only if TerminalRejected) | same CommandId retry returns existing Receipt | idempotent replay |
| C7 | concurrent duplicate command | winner commits; loser sees PK conflict or `SQLITE_BUSY` | loser: ROLLBACK → re-read receipt → match/differ per 03 §3.4 | single authoritative resolution |
| C8 | process crash mid-transaction | nothing (WAL rollback on restart) | retry | no partial state |
| C9 | `SQLITE_BUSY` / `BUSY_SNAPSHOT` / rollback | nothing | `TransactionOperationalFailure` → bounded retry / new `CommandAttempt` | non-authoritative |
| C10 | OS/power loss after COMMIT | committed durable (`synchronous = FULL`) | none | durability |
| C11 | crash during WAL checkpoint | prior committed txs durable (FULL) | restart recovery | durability |

Notes:

- "After command registration" is **not** a durable point: the `commands` row
  is written only with its authoritative resolution (DID §9.9).
- C3/C4 cannot produce durable partial state (writes and events share one tx).
- C7: no blind retry after an authoritative conflict (03 §3.4).
- C10/C11 depend on `synchronous = FULL`; deployments may relax it only by
  declaring a weaker `DurabilityEnvelope` (DID §9.1).
- C5 (crash during COMMIT), C10 (OS/power loss), C11 (WAL checkpoint) are not
  reproducible in-process. P1 asserts them via adapter fault injection
  (commit-failure injection + a `synchronous = FULL` durability check) or
  records them as "durability-asserted, not crash-injected" with the exact
  mechanism. They are P1 claims, not deferred to P2.

## 2. Operational failure handling

```text
TransactionOperationalFailure (PersistenceUnavailable, SQLITE_BUSY, BUSY_SNAPSHOT, …):
  - no commands row written/unchanged
  - record command_attempts(outcome = RetryableOperationalFailure) in a
    SEPARATE short transaction after ROLLBACK (may be lost on crash)
  - bounded retry (attempt_no++); same CommandId, unchanged fingerprint
  - changing the semantic request requires a NEW CommandId (DID §4.1)
```

Attempt recording (frozen):

```text
resolving attempt (Committed / TerminalRejected): recorded in the command tx
retryable failure: recorded after ROLLBACK in its own scope
attempt_no allocation: CommandStore assigns the next free
  (command_id, attempt_no) for the same CommandId; concurrent retries
  serialize via BEGIN IMMEDIATE on command_attempts
```

## 3. Consumer / projection crash points

| # | Crash point | Durable observation | Recovery action |
|---|---|---|---|
| P1 | after projection writes, before COMMIT | nothing (offset+projection same tx) | re-deliver batch, re-apply |
| P2 | after COMMIT, before next batch | offset advanced | continue from offset |
| P3 | transient projection error | offset not advanced | retry / catch-up (DID §5.4) |
| P4 | deterministic unprocessable event (poison: unsupported version / bad payload) | dead-letter row + offset advanced past that sequence, same tx | alert; operator reviews; consumer continues (no stall) |

Projection failure never rolls back the domain transaction (DID §5.4).
Consumers must be idempotent (re-apply key `(project_id, sequence)`).

## 4. Resource-ownership transaction

| Crash point | Recovery |
|---|---|
| after resolve, before `BEGIN IMMEDIATE` | re-resolve |
| inside `BEGIN IMMEDIATE`, before COMMIT | rollback; re-resolve; `ResourceResolutionStale` if `environment_revisions.revision` changed |
| after COMMIT | claims durable |

Resolve/canonicalize happens outside the write transaction (DID §9.5).

## 5. Migration

| Crash point | Recovery |
|---|---|
| during additive migration tx | rollback; `PRAGMA user_version` unchanged; re-run |
| during table-rebuild (`foreign_keys=OFF`) | re-run; startup refuses on version mismatch |
| after migration COMMIT | `user_version` advanced |

### P39 active-legacy preflight and report recovery (DID v1.40)

This is a design contract, not migration implementation or durability evidence.
P39 is `0039_ah7_reconciliation_attempts` after P36→P37→P38 owner contracts;
those contracts are integrated in the current governance baseline, but the
0036–0038 migration wiring is not. P39 must not ship or run by itself.

| Boundary | Crash/failure | Required recovery / invariant |
|---|---|---|
| Before primary open | Missing/invalid `--migration-block-report-db`, unknown sidecar schema, alias/path, unsupported filesystem | Typed failure; primary DB has not been opened; no service runtime |
| Sidecar setup | Before initialization COMMIT | No partial accepted sidecar schema; retry exclusive initialization |
| Sidecar setup | After COMMIT, before caller response | Reopen read-only, verify exact app id/version/object schema/digest, then continue |
| P36–P38 preflight | Before `BEGIN IMMEDIATE` | Re-run only with all primary writers still quiesced |
| P36–P38 preflight | Read snapshot, no active unbound `NotAdmitted` | Roll back/close preflight; apply pending ordered 0037→0038→0039 while maintenance mode keeps writers stopped |
| P36–P38 preflight | Active P36 `NotAdmitted` found | Under primary reservation, write/read back exact sidecar report with primary→sidecar lock order; roll back/close primary; exit `P39_LEGACY_DB_ISOLATED` / 78; no DDL, committed primary row or `user_version` changes, no service start |
| Sidecar report insert | Before sidecar COMMIT | Retry same stable key/content only after resolving transaction outcome; primary snapshot still held |
| Sidecar report insert | COMMIT response lost | Reopen/query stable key+content hash; exact row means success then primary rollback/isolation; no row permits bounded identical retry; conflict/corruption/unresolved state fails closed |
| Sidecar report insert | Same key, different hash/bytes | Preserve existing immutable record; typed `P39_REPORT_KEY_CONFLICT`; rollback primary and never run P39 DDL |
| Primary snapshot | Crash before rollback/exit | SQLite rolls back uncommitted snapshot transaction; restart re-evaluates same committed state and idempotently finds/reports same blocker |
| Ordered P39 migration | Failure before COMMIT at any rebuild/backfill/FK stage | Roll back schema, data and `user_version`; approvals/P3 state remain as before; retry only under migration contract |
| Ordered P39 migration | COMMIT result uncertain | Reopen primary and inspect version/schema transactionally; never infer P39 success from process response absence |
| Windows sidecar durability | Kill/I/O fault/VM power-off/reopen | Release remains blocked until actual Node VFS/local-volume matrix plus integrity check passes; WAL `FULL` alone is not qualification |

The active legacy refusal does not settle the old invocation or close human
recovery. It preserves the database/report for future governance. No old
approval is refunded/transferred; no binding is fabricated; no data is deleted.
Readiness is reported by DB cohort. The operator retains the sidecar DB and its
WAL/SHM together and owns backup/retention. Network/unknown filesystem refusal
and Windows durability remain explicit deployment gates.

### P40 cumulative migration and P39-only startup gate (DID v1.41)

P40 `0040_tool_observation_evidence` runs only after P36→P37→P38→P39 has
committed and `user_version=39`. P39 alone is maintenance-only: do not start
Agent/P4 Runtime or release that schema; finish P40 first and start only a
binary that understands the P40 v1 RNO envelope branch. Two OS-process
migration runners must serialize at the cumulative startup boundary; this
property is required but not qualified by the owner design.

| Boundary | Crash/failure | Required recovery / invariant |
|---|---|---|
| Before P40 transaction | process exits | `user_version=39`, no P40 objects/data; maintenance-only, retry cumulative P40. |
| During P40 transaction before COMMIT | process/database failure | All P40 DDL and version bump roll back; prefix stays at 39 and Runtime remains unavailable. |
| COMMIT response uncertain | caller loses response | Reopen and inspect exact P40 schema/version transactionally; version 40 means committed, version 39 permits identical serialized retry; ambiguous/corrupt state refuses service. |
| After P40 COMMIT before service start | process exits | `user_version=40`; supported six-tag decoder starts only after prefix/schema check. |
| Two daemons observe version 39 | concurrent startup | One cumulative runner proceeds; the other waits/re-reads version 40. Current runner serialization remains a qualification gate. |
| P39 RNO terminal before/after P4 transaction kill | partial candidate/commit boundary | Before commit: neither selected-fact terminal update nor P40 Observation survives; after commit: both survive as one immutable winner; P39 fact/selection is never duplicated or rewritten. |

The accepted P39 sidecar preflight/report runs at its existing predecessor
boundary and is not rerun, altered, or reused by P40. P40 performs no
historical-observation backfill. These are owner recovery contracts, not
process-crash, migration or Windows durability evidence.

## 6. Explicitly not covered in P1

- Worker crash / lease expiry / old-worker resurrection (P2, DID §3.4/§9.7).
- Provider disconnect, tool `OutcomeUnknown` reconciliation (P3/P4).
- Projection rebuild at scale (P9/P10).

## Native OS Sandbox accepted recovery rows

| Boundary | Before commit | After commit / restart |
|---|---|---|
| Exact Grant issuance | Crash rolls back Grant/provenance/receipt/event together; no orphan provenance may be visible. | One Committed GrantPermission, immutable issuer provenance and `SandboxPolicyGrantIssued`; retry/restart does not duplicate. Deferred command FK must be satisfied at commit. |
| TerminalRejected GrantPermission | No Grant, provenance or audit event is written. | Exact rejection receipt only; replay remains idempotent. |
| Policy decision | Crash rolls back decision, `SandboxPolicyDecisionRecorded` and receipt together. | Restart rereads the exact durable Execution/Episode/policy revision and Grant provenance; it never reconstructs from event/model/current defaults. |
| Config removal/change/re-add | No stale snapshot is accepted after quiesced restart. | Exact operator-config revision/digest mismatch, missing/corrupt provenance, changed Grant or expired decision yields fail-closed Attention; re-adding an operator cannot revive old Grants and requires a new Grant/decision. |

AgentLoopStep action/settlement takeover reuses this matrix per generated
CommandId. Cross-generation logical eligibility and receipt-first convergence
are owned by `07`; AgentLoopStep state recovery is P9 `07`.

## Accepted pre-intent requirement stale-receipt replay (2026-10-21)

The two additive `StaleSandboxPolicyInputs.safeDetails.field` values
`ActionRevision` and `ExecutableApprovalRevision` use the existing P1
TerminalRejected receipt path. A same CommandId with a committed receipt
replays its exact historical result before P3/P4 requirement source reads;
it never recaptures, repairs or mutates Action/approval proof. A new
CommandId whose captured Action or exact Pending/unconsumed approval source
changed before the final transaction commits only the typed stale receipt,
with no decision/event and no approval consumption. If both sources changed,
the receipt deterministically reports `ActionRevision`. Approval expiry by
time alone reports `ExecutableApprovalRevision` when its stored row revision
has not yet advanced. These are additive decoder literals only; no old
receipt bytes are rewritten and no P9/P10 state or recovery path changes.

## V21 policy decision and binding-recovery cases

| Boundary | Before commit / failure | After commit / restart |
|---|---|---|
| DecideSandboxPolicy preparation before final transaction | Transient read-only P11/P5 preparation failure triggers one final receipt lookup; if still absent, retryable preparation-unavailable with no command/receipt/rejection row. | An already committed same-fingerprint receipt is returned without recapturing source state. |
| Final transaction before decision commit | Crash rolls back decision, command result/receipt and `SandboxPolicyDecisionRecorded` together; no partial decision is authoritative. | Receipt lookup returns the exact committed closed result; P9 verifies `decision_command_id`, variant and policy digest against existing `commands.result_json`. |
| Policy result exceeds 65,536 UTF-8 bytes | Commit only durable `TerminalRejected(SandboxPolicySummaryTooLarge)` receipt; no decision/event and no truncation. | Same CommandId replays the same rejection. |
| Missing/corrupt/mismatched RecoveryBindingV1 proof | No P9/P40 fact/event/marker, lease, P4/Provider call, effect, observation or settlement; invocation remains NotAdmitted/Pending and Step ActionsInProgress. | P10 derives safe Attention by query from existing P4 rows; Stop or invocation terminality clears it. No automatic/manual repair or rebind. |
| Malformed non-NULL binding SHA format or missing/invalid immutable `intent_at` | P10 projection fails closed as Persistence/ProjectionIntegrityFailure, emits no derived row and does not fabricate an identity/timestamp. | Existing corruption Problem/operational handling applies; no persistent Attention marker is created. |

## Accepted Option A receipt compatibility

For the accepted provider-tuple selector (proposal SHA-256
`02D2687AA87D6E2B08D06090F293961CCBCFDFF884B6348872D42AFAA59B3013`),
DecideSandboxPolicy schema-1 receipts and result bytes remain immutable and
replay only through the current handler's explicitly allowed prior-receipt
path with the exact old fingerprint tuple and schema-1 result validator. A
legacy OsEnforced payload with no matching stored receipt is not written
under schema 1; it receives the current schema-2 durable
`SandboxAuthorityUnavailable` rejection with no decision/event. New
OsEnforced receipts use the explicit version/capability selector under schema
2. No recovery rewrite, backfill, migration or old receipt re-interpretation
is permitted.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

##### 5.4 P1 迁移与故障恢复矩阵增补（归属 P1/06）

1. **`v1.0.0+` 启动与 `arbor upgrade` 迁移恢复矩阵**：
   - **Pre-migration Backup**：检测到较低公开版本用户库时，在获得单写者租约后、执行任何 DDL 前，必须对 SQLite 主库（含 WAL 检查点合入后的一致性快照）与 `${ARBOR_DATA_DIR}/.blobs` 完整备份至 `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/`，生成每文件 SHA-256 清单并校验通过。
   - **Failure / Verification Abort（无损中止）**：迁移 SQL 执行失败、约束检查失败、谱系不匹配或升级后完整性校验失败时，严禁覆盖原数据库或伪造成功，必须完整保留原数据库与刚生成的备份目录，阻断守护进程进入就绪态，向 CLI 与 Web 诊断面暴露结构化恢复错误码与回滚路径。
