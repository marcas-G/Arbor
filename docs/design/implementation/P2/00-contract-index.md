# P2 — Contract Index

> [!NOTE]
> **历史阶段档案（Superseded by Design v2.0）**：本目录记录早期分阶段建设时期的契约快照，仅供历史溯源与既有门禁锚点查阅。当前生效的规范契约已统一归并至 [03-detailed-implementation-design.md](../../03-detailed-implementation-design.md)（v2.0）及按领域划分的 [implementation/domains/](../domains/)（总索引见 [implementation/README.md](../README.md)）。

**RAI-DG-01 amendment (DID v1.37 §8.18A.1):** P2 `02`/`05` own the
transaction-scoped exact-Work-revision readmission source query and
authoritative Work-bound admission recheck. It adds no gate table, migration,
WorkWait state or runnable port signature.

**Accepted Blocked WorkEpisode amendment:** P2 `01`/`02`/`04`/`05` own
atomic Blocked settlement, current WorkBlocker ledger writes, exact
Manual+InboxAdvanced Wait registration, and the transaction-scoped blocker
store. It does not infer blockers from legacy rows or add a Work lifecycle.

**Accepted ProviderTurnId V2 codec amendment (DID v1.58):** P2 `01` validates
`failedActionRefs[].providerTurnId` through the closed DID §2.2.1 codec and
binds it to the exact P3 source; P2 `04` preserves the exact value in the
existing TEXT Step key. Legacy UUIDv7 values are read/replay-only. No P2 DDL,
backfill, or identifier rewrite is added.

> **MAC successor (DID v1.31):** generic durable Execution, Lease/Fencing,
> Wait and recovery contracts remain. Active new-write temporary parallel Agent
> semantics and MAC phase gates are owned by `docs/design/implementation/MAC/**`.
> Conflicts resolve in favor of MAC; historical rows remain fail-closed.

**Authority:** DID v1.28 (P2 phase-scoped closure plus EGP supersession). These documents are **not** a
fifth design layer; they are the P2-owned implementation contracts authorized
by DID §13.

## Accepted owner amendment — AH7-DG-03 (2026-10-10)

Decision: `ACCEPT_TOOL_APPROVAL_SETTLEMENT_ATOMICITY`. Accepted proposal SHA-256:
`E818CC208F6A3B233FEF213E54E02AA30A1E96D6147313870C75FDE38DC94CBE`;
source and delegated decision record are
`planning/proposals/AH7-approval-settlement-fixed-decision-draft.md` and
`planning/results/AH7-DG-03-governance-acceptance-and-landing.review.md`.

P2 `03` §3–§4 now identifies P4 intent, approval, effect-admission,
no-effect-settlement and ToolInvocation settlement writes as fenced Worker
mutations, and freezes the independent `stop_requested_at` check at P4 claim
and effect admission. Existing RecoveryController stop/unresolved-side-effect
disposition in P2 `06` is unchanged. This is an additive owner-contract
amendment; DID versions and lease identity semantics are unchanged.

```text
Detailed Implementation Design v1.7 (frozen)
        ↓ delegates phase-scoped closure
docs/design/implementation/P2/**   (these contracts)
```

## Accepted owner amendment — EA-DG-01 (2026-10-11)

Decision `ACCEPT_EXECUTABLE_APPROVAL_ISSUANCE_DECISION_RESUME`, fixed proposal
SHA-256 `E4F1B2935E0397292049BB3FDB1AB5847B02443CCE1B55A9827F823C63F145EB`.
P2 `03` §4.1 freezes the full Worker-fenced issuance transaction and
Stop/issuance commit ordering; `05` uses the existing `HumanIntervention` wake
and `06` recovers a durable ApprovalRequired pause to the same active
Execution after resolution. External Stop retains authenticated P2 command
authority without a Worker-lease requirement. Control/CAPA behavior is
unchanged. Acceptance:
`planning/results/EA-DG-01-governance-acceptance.md`;
landing audit: `planning/results/EA-DG-01-contract-landing.result.md`.

DID §13 points at `docs/design/implementation/P2/**`; a conflict resolves in
favor of the DID.

## Accepted owner amendment — AH10 Submitted DecisionEpisode binding failure (DID v1.42)

Fixed proposal SHA-256:
`10D5A2532810B65DFBD3E397B141F6C0765AD32F4992BDDD0FE17F468975339A`;
acceptance and landing audit:
`planning/results/AH10-submitted-decision-binding-P41-governance-acceptance-and-landing.md`.
P2 `06` forbids ordinary recovery settlement of the exact fact-blocked
DecisionEpisode. After existing authorized StopExecution, it requires a
current full lease, P3/P9 stop-only quiescence, a persisted
`SettlementProposed(Interrupted(StopRequested))`, and the existing unresolved
P4 side-effect gate to be clear before RecoveryController uses the existing
SettleExecution. This frees the active slot without clearing public P9/P10
Attention or replaying the old selection. Migration 0041 remains conditional
on integrated/qualified 0036–0040; this landing authorizes no implementation.

**DID v1.28 EGP supersession:** every P2 statement that admits, persists,
schedules or settles `ExecutionFocus=Coordination` is historical. New writes
use exact `ExecutionEpisodeBinding`; migration 0024 retains the old focus
columns only as migration/audit evidence. Multiple runnable Work that requires
model judgment creates a durable WorkSelectionDecisionRequest and exact
DecisionEpisode. `CoordinationCompleted` is not a valid new settlement.
Implementation migrations 0025/0026 subsequently remove the focus columns from
the current `executions` and `agent_execution_state` schemas; legacy decoding
is compatibility-only and cannot admit or drive a new execution.

P41 does not change the accepted EGP binding, formation, or settlement
semantics; it adds only P2 RecoveryController handling for the exact
fact-blocked Submitted DecisionEpisode case described above.

## Documents

| Doc | Owns |
|---|---|
| `01-command-contracts.md` | P2 command set, runtime authority facts, mutation classes, payload/result/rejection/events |
| `02-port-contracts.md` | P2 ports (ExecutionRepository, Session append/idempotent source write, AgentLoopStepStore, WorkerDispatch, ExecutionDriver, RuntimeSafetyGate, ExecutionScheduler, WorkWaitStore, timers), Effect A/E/R |
| `03-lease-fencing-model.md` | lease lifecycle, generation, fence/stop predicates, quiescence-control admission, recovery authority; AH10 DeliverMessage inherits the existing NormalExecutionMutation fence |
| `04-sqlite-schema.md` | P2 DDL (`executions`, `execution_leases`, `agent_execution_state`, `session_entries`, `work_waits`, `scheduler_timers`) + DID v1.20 `agent_loop_steps`/`agent_loop_step_actions` successor migration, indexes, CAS SQL |
| `05-scheduler-wait.md` | ExecutionScheduler, deterministic re-evaluation trigger, durable WorkWait, wake/timer, lost-wake-up protection |
| `06-recovery-skeleton.md` | recovery order, expired-lease invalidation, unsettled detection, RecoveryController settlement, DurabilityEnvelope |
| `00-contract-index.md` | this index |

## P2 command set

`AdmitExecution`, `StopExecution`, `SettleExecution` (DID §4.3).

`RecordEnvironmentChange` is **P11** (DID v1.7 G2); P2 consumes environment
facts only.

## DID v1.7 governance inputs

| Ruling | Closed by |
|---|---|
| G1 command-specific runtime authority + Normal/Quiescence split | `01` §2–§4, `03` §3–§5 |
| G2 `RecordEnvironmentChange` → P11 | `01` §1 |
| G3 P2 scheduler/WorkWait/wake vs P7 runnability | `02` §6–§8, `05` |
| G4 ExecutionDriverPort + Fake Driver + P2 Runtime Safety gate | `02` §5, `05` §7 |
| G5 exact ExecutionEpisodeBinding admission + binding/session/ID checks | `01` §5, `02` §2, `04` §3.1; EGP v1.28 supersedes WorkspaceMain/ExecutionBound focus-era new writes |

## Phase-scoped closures owned here

| Item | Closed by |
|---|---|
| `RecoveryController` submission origin + `CommandSubmissionContext` evolution | `01` §2, `06` §4 |
| `FenceStopCheck` mutation-class extension | `02` §4, `03` §5 |
| P2/P7 runnable boundary port | `02` §7, `05` §4 |
| durable timer storage | `04` §3.6, `05` §6 |
| `WorkerDispatchPort` semantics + local adapter | `02` §5 |
| `Fake Driver` contract | `02` §5, `05` §7 |
| tool/provider reconciliation boundary (skeleton only) | `06` §5 |
| `AgentExecutionState` persistence | `04` §3.3 |
| DID v1.20 durable AgentLoopStep fencing / idempotent Session source seam | `02` §3/§3A, `04` §3.4/§3.7, `06` §4A |

## Inherited-artifact evolutions (authorized by DID v1.7 G1)

P2 evolves the following P0/P1 artifacts. These are phase-scoped evolutions,
not new design semantics; each requires the P1/P0 source to gain a pointer note
during P2 implementation (no new governance round).

| Artifact | Evolution | Owner |
|---|---|---|
| `CommandSubmissionContext` (P0 `domain`) | add `RecoveryController { principal, causationRef }` | `01` §2.2 |
| `CommandRejection` (P1 `01` §2) | add Application-owned `ExecutionNotFound { executionId }` | `01` §2.1 |
| `CommandGateway.execute` authority parameter (P1 `01` §3) | generalize to `CommandAuthorityFact = VerifiedCommandAuthority \| VerifiedRuntimeCommandAuthority` | `01` §2.3 |
| `FenceStopCheck.check` (P1 `03` §4) | add `stopAdmission` argument; stop gate returns `Pass` for `QuiescenceControl` | `02` §4 |
| `CommandHandler` (P1 `09` application) | add declared `stopAdmission` | `01` §3 |
| `Execution` (P0 `domain`) | add `workspaceId` (R6) and `stopRequestedAt` (R9) | `04` §3.1, `01` §5–§6 |
| P1 `04` §4 fence predicate | add `expires_at > now` (R8; SD v1.3 §10.5 is the higher-authority owner) | `03` §3, `04` §4 |

## P12 TR propagation (documentation reconciliation; no P2 semantics change)

- **TR-8** — `AdmitExecutionAuthority` / `StopExecutionAuthority` `submissionOrigin` widened to include `"External"` (resolver is P12) (`01` §2; R1 above; `P12 02` §4; DID v1.14 G2 / v1.13 G4).
- **TR-9** — `execution_leases.worker_incarnation_id` + `(worker_id, worker_incarnation_id, generation)` fence/CAS; `LeaseRecord` / `ExecutionRepository` / `LeaseService` / `SessionRepository.appendEntry` fence / `FenceStopCheck` carry the triple (`02` §2–§4/§6, `03` §2–§4, `04` §3.2/§4; `P12 06` §3).
- **TR-10** — optional `RuntimeSafetyObservation` third argument on `RuntimeSafetyGate.admitActivity` (additive; two-arg call unchanged) (`02` §5; `P12 08` §7/§7A).

## Review findings (round 1)

| # | Finding | Classification | Resolution |
|---|---|---|---|
| R1 | P2 runtime facts initially admitted `External` origins for Admit/Stop | upstream-consistent correction | restricted to `System` / `ExecutionOrigin` / `RecoveryController`; External human path deferred to the Authority Resolver phase (`01` §2). **P12 TR-8 propagation:** the deferred resolver is P12 (`P12 02` §4; DID v1.14 G2 / v1.13 G4); `AdmitExecutionAuthority` / `StopExecutionAuthority` `submissionOrigin` re-widen to include `"External"` (`01` §2), matching DID §4.1 |
| R2 | `SelectCurrentWork` execution ownership ambiguous (Work-governance, not P2) | P2 phase-scoped closure | P2 computes the §8.18A decision only; execution owned by P6/P7 (`05` §4) |
| R3 | `RuntimeSafetyGate.admitActivity` durability of counters | implementation choice | counters may be in-memory + durable `agent_execution_state` snapshots; Port shape may add `TransactionScope` at implementation |
| R4 | `ExecutionDriverPort.drive` performs short durable writes | P2 phase-scoped closure | driver uses `TransactionPort` for short scoped writes; `drive` itself holds no transaction (`02` §5) |
| R5 | `ExecutionRepositoryError` / `LeaseFencingRejected` exact tags | implementation choice | follow P1 `RepositoryFailure<T>` naming; `LeaseFencingRejected` is a P2 port error |
| R6 | P2 DDL stores `workspace_id NOT NULL` for all binding kinds, but P0 `Execution` carried the workspace only inside `WorkspaceExecution` | phase-scoped domain evolution | add `Execution.workspaceId`; `admitExecution` input gains `workspaceId` (`04` §3.1, `01` §5) |
| R7 | lease `releaseLease` as DELETE + `MAX(generation)+1` resets the generation, letting a stale worker's fence re-validate | phase-scoped contract correction | release is **soft** (expire in place, never DELETE); `02` §6, `04` §4 |
| R8 | frozen P1 hook fence predicate omitted lease expiry, contradicting SD v1.3 §10.5 | inherited P1 fence-contract correction | predicate adds `expires_at > now`; P1 `04` §4 updated, P1 not reopened; P2 `03` §3, `04` §4 |
| R9 | `StopExecution` must return the existing `stopRequestedAt` on idempotent stop | phase-scoped domain evolution | `Execution.stopRequestedAt`; `01` §6, `04` §3.1 |

No open Blocking item after R1/R2. R3–R5 are non-blocking closures.

## Status

FROZEN — P2 phase-scoped contracts; review Blocking = 0 (P2 FORMALLY CLOSED).
`planning/gaps/` once review starts. No P2 planning is generated until
Blocking = 0.

**v1.20 successor:** the AgentLoopStep additions are additive cross-phase design
contracts. They do not reopen P2 completion and do not authorize migration or
runtime implementation.

**v1.22 SCRC successor:** typed Session Timeline append/frontier/checkpoint,
source-key Inbox promotion and checkpoint/epoch recovery are additive
cross-phase design contracts in `02`/`04`/`06`. They do not reopen historical
P2 completion. Migration 0019 and implementation require separate authorization.

## V21 RecoveryBinding Attention compatibility note

P2/04's already-existing EGP `executions.episode_revision` is the direct
expectedEpisodeRevision source; this landing adds no column/migration. P2/05/06
continue the existing HumanIntervention park/wake of the same active
Execution/action/invocation, with no new wait state or execution record. The
V21 P10 binding-failure source remains read-only derived Attention.
