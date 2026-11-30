# Arbor System Design Specification

**Version:** 1.28

**Status:** FROZEN — Minimal Architecture Convergence, Native OS Sandbox, S2-RDG-01, RAI-DG-02, and S3 canonical ownership carve-out governance addenda

**Supersedes:** v1.27

**Date:** 2026-11-29

**Depends on:** `Arbor Problem Definition & Goals v1.4` + `Arbor Scenarios S1–S4 v1.13`
**Owns:** 领域模型、组织/执行语义、权限治理、Verification、恢复语义、Environment/UI Projection、Runtime 组件边界与系统不变量

**Does not own:** P1–P8/G1–G8 的定义、S1–S4 行为正文、最终 TypeScript/Effect API、数据库表结构、包目录或具体基础设施选型

**2026-11-11 accepted host-directory admission supplement:** Under the user's
“继续接入”, recorded in
`docs/decisions/2026-11-11-project-directory-selection.md`, a local human may
select a new canonical host directory at runtime. Host bootstrap validates and
durably registers that exact choice before Application creates its persisted
Workspace resource boundary. A directory registration is not a permission or
ownership claim; it does not expose a model control to widen boundaries.
Application remains filesystem-I/O-free inside command transactions. Existing
root-directory bindings are checked inside the creating transaction so
competing dynamic registrations cannot create duplicate Projects for the same
directory. Reopening resolves the existing Project, including read-only
archived history. Creation retries preserve the existing receipt-first rule;
post-commit ownership activation and failure Attention remain authoritative.
The bound path is read from persistent Workspace state for display and is not
inferred from current host defaults. The supplement is local-single-user only;
multi-principal directory visibility and preserved-database upgrades remain
unsupported. Exact interface/storage rules are owned by DID §4.1D.
**Scope:** 把上游问题、目标和场景落实为稳定的系统语义与组件责任；只保留必要的上游追踪，不重复上游正文。

**Governance changes (v1.24 → v1.25): accepted canonical ownership carve-outs**

Accepted under `ACCEPT_S3_CANONICAL_OWNERSHIP_CARVEOUTS_V1` on 2026-10-26;
fixed supplement SHA-256
`CEC99E498129189BD166703154A1FFD1E6DDA1CE93BE3C88C8CA9B51C7380B3D`.
Canonical write ownership is represented as an `OwnershipRegion` containing
one resolver-produced `allow` region and a finite set of canonical
`exclusions`; its effective set is `allow` minus those exclusions. An
exclusion is a strict canonical descendant in the same resource space and
region kind. The normalized exclusion list is sorted, unique, and an
antichain. Active claims must have a nonempty effective set. Delegating a
child scope adds an exact Parent exclusion and creates the Child claim in the
same atomic ownership change. Effective owned sets, rather than allow
envelopes, determine global overlap. Exclusions do not confer ownership; the
Child receives ownership only through its explicit claim. Equality-only region
kinds allow only exact carve-out/reclaim. Reclaim/Child retirement matches
the exact delegated canonical region and provenance/revision, removes only
that Parent exclusion, and preserves every unrelated exclusion in normalized
antichain form in the full atomic Parent/Child post-image and event. Unprovable
set operations fail closed; arbitrary geometric subtraction and dynamic
exclusions are outside v1.

The same accepted contract extends P4 admission to validate effective-set
containment and global effective-set disjointness. It remains validate-only.
The proposal fixes schema migration 0053 after schema-52 recheck; existing
claims receive empty exclusions without inferred child ownership. Exact
physical field/codec names remain phase-contract details.

**Governance changes (v1.23 → v1.24): accepted S3 child resource ownership and Native OS Sandbox first-release boundary**

- `ACCEPT_S3_CHILD_WORKSPACE_RESOURCE_OWNERSHIP_DELEGATION_V1` (proposal
  SHA-256
  `397A56BF13042D32EF0D062146F4A34AF703738A288B4881A5FF48C6DDFE52A2`)
  freezes explicit Parent delegation as the only source of Child write
  ownership. Each claim is within both the Child ResourceBoundary and the
  Parent's active ownership. PermissionGrant cannot widen either limit.
  Ownership uses resolved canonical regions, preserves global no-overlap,
  and requires atomic Parent narrowing/splitting when a Child carves a region.
  Activation/revocation recheck revisions and canonical mapping in one
  ownership transaction; stale or ambiguous mapping fails closed. Reclaim
  requires Child quiescence or the existing typed recovery path. P4 remains
  validate-only. Historical Child ownership is never inferred.
- `ACCEPT_NATIVE_OS_SANDBOX_FIRST_RELEASE_BOUNDARY_V1` (proposal SHA-256
  `8A5FC8FED5DCED9B6E944397675738F94B43591B23F85869A2D5FA96D6CB32E8`)
  freezes the first-release process mode as `Disabled | NativeOsSupportedOnly`.
  Missing, malformed, unknown-version, unreadable, or contradictory setting
  means Disabled. The startup snapshot is immutable for that daemon. Disabled
  removes shell from the model catalog and independently blocks process
  actions before spawn; bounded in-process Read/List/Patch remain available.
  Native mode requires the exact currently qualified provider/version/
  capability/OS-build/profile/network tuple and trust evidence; the Windows
  candidate is only `ReadOnly × Disabled`. No fallback to TrustedLocal,
  FullAccess, another provider, or weaker enforcement is permitted. Mode
  changes require controlled restart; rollback disables new process admission
  while preserving monotone trust/authority evidence. Approval and sandbox
  policy remain independent.
- Both acceptances authorize these owner-document changes only. They do not
  change Problem & Goals v1.3 or authorize implementation, migration
  activation, database upgrade, deployment, or release qualification.

**Governance changes (v1.23 → v1.24): accepted RAI-DG-02 all-Stop Provider failure hold**

Accepted under the owner decision recorded in
`planning/results/RAI-DG-02-all-terminal-provider-failure-hold-acceptance-20261125.md`
for proposal
`planning/proposals/2026-11-25-terminal-provider-failure-all-stop-readmission-hold.md`
with raw SHA-256
`1d9a44ce4e726105250c08ddb51875e537ded00853090ce54097ba222e7ccf46`.
The exact terminal Provider hold now covers every non-cancelled Provider
failure whose complete Execution/AgentLoopStep/ProviderTurn/final-Attempt/
Manifest chain ends in `TerminalFailure + Stop`, including retryable failure
kinds that stop after unsafe evidence, budget exhaustion or deadline
exhaustion. `Cancelled` remains on the controlled-interruption path. Work
remains Open and only an authorized revision-advancing `SteerWork` releases
the old revision. The gate and P10 remain query-derived and authoritative only
at P2/P7 admission; no automatic retry, timer, WorkWait or migration is added.

**Governance changes (v1.22 → v1.23): accepted RAI-DG-02 terminal Provider failure hold**

Accepted under `ACCEPT_RAI_DG_02_TERMINAL_PROVIDER_FAILURE_HOLD_V2` on
2026-10-25; fixed proposal raw SHA-256
`FA1AFC6675E040698F69E5EE29C67DE92EA10D54228D476A6DA27E2A98B8FA93`.
An exact terminal non-retryable Provider failure
with a complete
Execution/AgentLoopStep/ProviderTurn/final-Attempt/Manifest chain creates a
query-derived hold for the exact Open Work revision. Historical repeated
Executions are valid individually proven sources and deduplicate for
presentation. The Work remains Open; only authorized revision-advancing
`SteerWork` resumes execution, while an authorized terminal Work transition
makes retry-oriented presentation inactive without deleting evidence. P10 is
read-only and query-derived; no Attention row, ACK, timer, backoff, config
reload or telemetry becomes scheduler authority. Partial, retryable,
cross-scope or malformed evidence never produces a guessed hold.

**Governance changes (v1.21 → v1.22): accepted S2-RDG-01 Work contract revision**

Accepted under `ACCEPT_S2_STEER_WORK_REVISION_CONTRACT_V1` on 2026-10-24;
fixed proposal SHA-256
`C878BBF615F92ED43125C79EFDC0F021F062FEE97BF740795889B65B44394088`.
The original responsibility unit remains in place when a human updates a
Work's normative Goal/Constraint/Outcome contract. Direction guidance is
non-normative; a contract amendment is an explicit human-authored complete
replacement bound to the exact current Work revision. Contract revisions have
immutable, complete history semantics; unavailable legacy history is not
reconstructed. Verification remains exact-revision-bound. Normal/Critical
change only interruption timing, not authoring, contract, history, or
Verification semantics. This acceptance authorizes this owner-contract landing
only; implementation, DDL, API, UI, migration, and database actions remain
separately gated.

**Governance changes (v1.18 → v1.19): AH19 Conversation checkpoint owner × P17 Job authority reconciliation**

- Work Session Timeline remains complete and append-only. Before its first
  typed `CompactionCheckpoint`, the Work provider projection considers only the
  latest 64 persisted Timeline rows by Session-local sequence; current pinned
  input and canonical Work/control facts are independent of that row cap.
  Existing P3 filtering does not refill the window, and a considered row that
  is skipped is not represented or checkpoint-covered. After a checkpoint,
  the frontier is that exact checkpoint followed by every unsummarized typed
  entry; budget pressure invokes explicit compaction.
- Root Workspace conversation continuity has a distinct owner keyed by exact
  `RootWorkspaceId`, independent of message, ResponseJob revision, Attempt,
  Execution, ConversationResponseEpisode and the Work Session. The immutable
  HumanMessage supplies only message identity, project/root, `created_at`
  ordering and `bodyRef`; its legacy lifecycle/claim/response columns are not
  answer or scheduler truth. Coverage is the contiguous FIFO prefix whose
  exact ResponseJob is `Answered` and whose unique ConversationAttempt and
  terminal ConversationResponseEpisode Execution prove the same
  `(messageId, attemptNo, executionId)` successful response with
  `Completed(ConversationResponseProduced(messageId))`. The exact current
  `Running` Job is pinned once only with its matching active Attempt, exact
  Episode/Execution and current lease fence; its immutable HumanMessage body
  remains uncovered until the Job becomes Answered. Any earlier non-Answered,
  malformed or other-episode Running Job blocks later coverage. Work
  history/checkpoints are excluded.
- ProviderNative Conversation checkpoints cross episodes only under an exact
  complete `ResolvedModelBinding` fingerprint; otherwise rebuild a portable
  Summary from the retained owner prefix. HumanMessages and live referenced
  checkpoint evidence remain durable. No checkpoint ownership is inferred
  from old Workspace Session checkpoints.
- Accepted packages and independent landing reviews are recorded separately:
  Work token `ACCEPT_AH19_WORK_PRECHECKPOINT_BOUNDED_FRONTIER_V1`, raw SHA-256
  `4692895A2C9CF92DB1308507F29ED288FD3149F944AAC4F3D8BAE23635F5D663`, and
  Conversation token `ACCEPT_AH19_CONVERSATION_CHECKPOINT_OWNER_V1`, raw
  SHA-256 `9B562095B653B84C0518050BC7E6374D1C3710BF464A7BAB556D4F399D604E89`;
  both accepted 2026-10-17. Their P17 authority reconciliation is accepted
  under `RECONCILE_AH19_CONVERSATION_OWNER_WITH_P17_JOB_AUTHORITY`, proposal
  raw SHA-256
  `92EF668AFFBE3A5D1C651107C33006C7CB987E7021FFFC02037B3603FD276B75`, on
  2026-10-18. See
  `planning/results/AH19-conversation-owner-p17-authority-reconciliation-acceptance-and-landing.record.md`
  and the package-specific post-landing review under `planning/results/`.
- These are design-only decisions. Conversation storage shape and migration
  ID, and any changes to production behavior or tests, require separate
  implementation authorization. Existing P2 Session storage is not assigned
  a new Conversation owner by inference.

**Governance changes (v1.16 → v1.17): Blocked WorkEpisode and explicit verifier-orphan governance**

- `Blocked` is an explicit stable result of a WorkEpisode, not a Work lifecycle
  status. It requires exact denied-action evidence and an explicit bounded
  request for human/Parent help; the Work remains Open and cannot be treated
  as verified, accepted, or complete. Ordinary Manual waiting and Plan state
  do not imply Blocked.
- An active blocker is tied to the exact Work revision. The owning Workspace
  sees Action Required; Work Detail explains the safe failure category and
  requested resolution; child Work is delivered as actionable input only to
  its direct Parent. Exact successful action evidence or an authorized Work
  revision/terminal transition resolves/supersedes it. Viewing Attention does
  not mutate or resume Work.
- P8 G8 orphan recovery is reachable only through an explicit authenticated
  human `RetryVerification`: Root-local human governance for Root Work, or
  authenticated human governance of the exact Parent Workspace for child
  Work. The command concludes the old exact Open Verification as
  `Unknown(Orphaned)` and creates one successor atomically. A later orphan is
  a new human decision; no scheduler, Agent grant, recovery policy, or
  Attention projection may retry or dismiss it.
- These changes preserve the existing Work lifecycle and Verification truth;
  accepted owner contract and decision provenance are recorded in
  `planning/results/2026-10-12-combined-governance-acceptance-and-implementation-authorization.record.md`.

**Governance changes (v1.9 → v1.10): FT-DG-02 — Completed Work public view**

- Add a distinct read-only Work Detail inspection surface. It reads canonical
  Work, Acceptance, and the Acceptance-bound PASS Verification; it does not
  redefine Work lifecycle, Current Work, or Workspace Detail.
- Absent and out-of-project/workspace Work identities share the same typed
  NotFound/404 result and reveal no target existence or contents.
- Accepted proposal: `ACCEPT_COMPLETED_WORK_PUBLIC_VIEW`, SHA-256
  `6E9D25F8EFCAB0722456A750F002D88297B21E7B41E4E08AD5D51E6187842BB8`.
  Supplemental 2026-10-08 decision selects the shared NotFound/404 behavior.
  Exact landing package SHA-256:
  `266884FC5B8858CA631DC87EFA1EA29B6BFD7265FB93C324F0A5F65FF8C68433`;
  audit: `planning/results/FT-DG-02-governance-acceptance-and-landing.review.md`.
- This additive view does not change scenarios, lifecycle ownership, commands,
  events, persistence, authorization, or transport.

**Governance changes (v1.10 → v1.11): AH10 direct-child AssignWork receipt binding**

- System Design §4.11 is the sole semantic owner for exact-target binding,
  lifecycle-at-commit, and recovery disposition for a direct-child AssignWork
  whose Command committed before its Action/Observation handoff completed.
- A proof-complete immutable binding permits receipt-first convergence of the
  same action without re-resolving a now-stale opaque selector. Missing or
  inconsistent evidence fails closed and cannot select a sibling, issue a new
  Command, or append an Observation.
- Active lifecycle is required at the original effect boundary. Later
  retirement does not invalidate a proven committed effect; a target already
  Retired before commit is rejected.
- Exact CAPA PermissionGrant or ActionApproval evidence is checked at commit;
  recovery validates the stored evidence without re-authorizing or consuming
  approval again. CAPA scope and resource boundaries are unchanged.
- Accepted proposal SHA-256:
  `E71285B4908DE221D10A3AA7720DEB74ABDFBD99992640AD6152F534666B0DD9`.
  Landing decision and file audit:
  `planning/results/AH10-direct-child-assign-work-target-binding-governance.md`.

**Governance changes (v1.11 → v1.12): FT-DG-03 external command input trust**

- System Design §8A.1 establishes that externally supplied command data must
  pass the strict registered wire-v1 codec before it can be considered by the
  Authority Resolver or Command Gateway. Malformed input is a data-format
  failure, not a business rejection, and codec validity grants no authority.
- Historical malformed branded IDs remain unchanged and do not become valid
  through replay, reinterpretation, or migration.
- Accepted proposal `ACCEPT_EXTERNAL_COMMAND_RUNTIME_CODEC`, SHA-256
  `DD24C9550BFE253D94DE7236255E5E8E710A7E612A57607E474E8A90653529FC`;
  decision and landing record:
  `planning/results/FT-DG-03-governance-acceptance-and-landing.md`.
- This acceptance and landing authorize design only. Runtime implementation
  requires separate authorization. AH10 §4.11 is unchanged.

**Governance changes (v1.12 → v1.13): FT-DG-01 host resource admission**

- Root Project bootstrap may select only a host-registered FileTree Profile or
  explicitly choose ConversationOnly. The Profile ref/version is a selection
  identifier, not authority or a client-supplied path.
- The server constructs and atomically persists the root Workspace's canonical
  ResourceBoundary. The persisted boundary is the execution/ownership truth;
  ownership activation must re-read it and cannot fall back to a new path.
- Profile selection does not create a GitWorktree and does not alter Child
  Workspace resource-ceiling semantics.
- CreateProject's existing ProjectCreated v1 event remains unchanged. Durable
  source attribution for the selected Profile is OPEN-1; no EventVersion=2 is
  introduced by this landing. Legacy v1 CreateProject receipts remain
  preserve-only under F23; OPEN-2 and post-commit activation signal OPEN-3
  remain explicit.
- Functional-scope candidate SHA-256:
  `274885C110E3B277753B49F6BAD023619ADFCF52D866CC86F01F27F7FDA85DD0`.
  This landing does not claim full FT-DG-01 closure or qualification.

**Governance changes (v1.13 → v1.14): EA-DG-01 — Executable approval handoff**

- Approval-required Executable calls resolve through the shared MAC
  ActionApproval lifecycle and a route-specific `Executable` human decision
  path. Pending approval pauses the same active Execution/AgentLoopStep and
  exact action; it is not a PermissionGrant or a widening of Sandbox or
  ResourceBoundary.
- The approval binds the Runtime-owned Step/LogicalAction/callRef/
  ToolInvocation identity, tool/version, normalized arguments, canonical
  resources, ControlBasis and first-commit expiry. Approval/rejection/expiry/
  cancellation never changes current authorization or consumes a Control
  ActionApproval.
- Accepted proposal SHA-256:
  `E4F1B2935E0397292049BB3FDB1AB5847B02443CCE1B55A9827F823C63F145EB`;
  acceptance record: `planning/results/EA-DG-01-governance-acceptance.md`.
- This is a design-contract landing only. Production implementation and
  qualification remain separately gated.

**Governance changes (v1.14 → v1.15): AH7-DG-02 — Reconcilable reality proof**

- Unrestricted `shell@3` is `NonIdempotent`; historical `shell@2` retains its
  exact stored definition and is never reclassified by a new catalog. Only a
  version/hash-bound constrained tool with stable effect identity, an
  authoritative reality source, and proof that stale effects cannot complete
  late may be `Reconcilable`.
- Recovery of `MayHaveStarted` first records one of `NotOccurred`, `Occurred`,
  or `StillUnknown` from the P4-owned reconciliation port. Unknown is not
  successful reconciliation and never permits replay. `Occurred` settles only
  with reconstructable canonical result/observation evidence; only a definitive
  `NotOccurred` can permit one exact-invocation replay after fresh authority,
  approval, resource, stop and lease checks.
- P4 owns immutable recovery binding, per-attempt admission, append-only
  reconciliation facts, selected-fact terminal provenance and P4/P38 approval
  verification. P3 owns ProviderTurn/Step/Action/callRef identity and sourced
  ToolResult/Action/cursor convergence. Stop blocks new attempt admission but
  does not discard known in-flight facts or prevent their settlement under the
  current full Worker fence.
- P9 owns the existing `ReconciliationEscalated` fact/event; P10 owns its
  ActionRequired Attention projection, deduplication, offset and rebuild. The
  visible Attention guarantee ends at the existing journal retention horizon.
- P39 (`0039_ah7_reconciliation_attempts`) is ordered after accepted P36,
  P37 and P38 owner contracts. Those owner contracts are integrated here; their
  real migration wiring is not. P39 preflight/sidecar durability and affected
  legacy-database isolation remain release gates, not a blanket readiness
  claim.
- Accepted logical proposal SHA-256:
  `D0A43BCDF3F95424BE7167B49D2170917B7605EE1E498A2601F2FFFB3DD6940B`;
  accepted P39 physical supplement SHA-256:
  `D2FF13087BB7A1BC5C9D422B4D5CEDE56689F83E765F96615FE13561CE5D446C`.
  Decision, review and landing hashes are recorded in
  `planning/results/AH7-DG-02-P39-design-landing.result.md`.

**Governance changes (v1.15 → v1.16): AH7-DG-01 — terminal ToolObservation replay**

- A terminal P4 invocation and its exact first-returned bounded
  `CanonicalToolObservation` form one durable immutable outcome. Same-action
  re-entry under the same trusted invocation replays that outcome; it never
  re-runs Executor to reconstruct text or downgrades known Success,
  ExpectedFailure, RuntimeFailure or P39 `ReconciledNoEffect` to
  `OutcomeUnknown` because P40 observation evidence is absent.
- A valid current Worker fence is checked before terminal evidence reads.
  Missing/conflicting evidence under a valid fence blocks that Action and
  escalates a source-specific P9 fact/event to P10 Action Required. An
  expired/superseded fence is ownership loss only: it reads/projects no winner
  Observation and creates no replay-evidence Attention.
- DG03 no-effect `Denied/NotAdmitted` keeps its closed reason code and existing
  deterministic projection, has no DG01/P40 observation envelope or Artifact
  result ref, and is never translated to ExpectedFailure. Approval consumption
  and the four `SideEffectSemantics` recovery rules are unchanged.
- Accepted logical SHA-256 `19EFED54E037D3E2EC6F4D273D917F5249195650E5E41B3DCFF8DEB9784F29CD`;
  accepted P40 physical SHA-256
  `5B61E0FF922A10D225FD5DAEA00176BD16C5C0B39484D626B7FEF6340516373A`;
  accepted P39/P40 compatibility addendum SHA-256
  `8B8E5D3C5729CF5619605DA8D8DF34BA00E1F817E80A743555029F331690E830` and
  matrix SHA-256
  `AD9AB72D0AA51AB84F4194EC2BF4BB90EC957BD062788C480BCBDD39B8E8DD35`.
  Acceptance: `planning/results/AH7-DG-01-P39-P40-compatibility-addendum-acceptance.record.md`.
- This design landing authorizes no production implementation or migration
  execution. P36–P40 prefix, serialized migration runner, P39 Windows/sidecar
  durability and AH7 phase closure remain unqualified.

**Governance changes (v1.8 → v1.9): Minimal Architecture Convergence
(`ACCEPT_MINIMAL_ARCHITECTURE_CONVERGENCE`)**

- MAC-1: active product/domain vocabulary is reduced to Project, Workspace,
  Work, Artifact, Verification, Acceptance and Permission. Runtime durability
  records remain internal and do not become user organization concepts.
- MAC-2: Workspace is the durable responsible identity; Agent is a cognitive
  execution role. There is no durable Agent entity/AgentId or permanently live
  Agent process.
- MAC-3: Plan is optional Workspace-local cognition for one exact Work
  revision. It has no scheduling, authority, action, formation, dependency,
  verification or completion edge.
- MAC-4: Workspace long-term knowledge is a provenance-preserving,
  deterministic view of accepted outcomes, current decisions, artifacts and
  canonical responsibility facts. Raw Session/model text is not knowledge
  truth and cannot self-promote.
- MAC-5: `Specialist` is superseded as active product/domain vocabulary.
  Optional temporary parallel cognition is a Runtime `spawn_agent` action
  backed by child Execution and is never required for core correctness.
- MAC-6: the model emits one typed ActionCall protocol. Executable, internal
  control and optional subagent are internal routes sharing visibility,
  authorization and exact-intent approval semantics while retaining their
  route-specific safety handlers.
- MAC-7: standing PermissionGrant stays distinct from one-time ActionApproval;
  executable/control exact approvals share one semantic lifecycle and binding
  contract. Physical store convergence is a later forward migration.
- MAC-8: every asynchronously applied decision separates Decision state,
  Application fulfillment state and Result state. Approval alone never means
  applied or completed.
- MAC-9: delivery order is single Workspace correctness, long-term
  responsibility, cross-Work deliverables, then optional subagent parallelism.
  Later phases cannot be correctness dependencies of earlier phases.
- MAC-10: Dependency may be model-visible only when declare, produce, deliver,
  deterministic satisfy and exact wake ship as one reachable path.
- MAC-11: owning Application/consumer/recovery Effect error channels are narrow
  typed unions; operational failure cannot disappear into `unknown`, `orDie`
  or console-only handling.
- MAC-12: historical formats remain readable through migration/archive
  boundaries but are never advertised or selected for a new write/turn.

Accepted proposal SHA-256:
`44B549EA81E21B3D4BE5D545EA446B544D50CCA0061C83E6FC40CDC2ADCCA932`.
Exact implementation contracts:
`docs/design/implementation/MAC/**`.

**Governance changes (v1.2 → v1.3):**

- DG-01: replaced an undefined Dependency-producer term with `ProducerBinding` semantics.
- DG-02: froze the deterministic Dependency/Deliverable matching boundary as a system principle.
- DG-05: constrained Workspace to a responsibility-bound agent binding.

`Problem & Goals` and `Scenarios` are unchanged: these gaps closed System/DID-level
semantics only and did not change WHY or user-visible behavior.

**Governance changes (v1.3 → v1.4):**

- SCRC-1/2/12: Session is an append-only durable cognitive/execution timeline;
  the active model window is a lossy projection. Canonical control state remains
  outside Session and is freshly snapshotted/reinjected.
- SCRC-3/4: model/provider interaction preserves typed Message, ToolCall,
  ToolResult, ContextUpdate, AttachmentRef and CompactionCheckpoint semantics;
  every ToolResult is paired to a stable callRef.
- SCRC-5/6: Inbox delivery becomes a one-time durable promotion into Session;
  Steer and Queue have distinct safe-boundary delivery semantics.
- SCRC-7: every sampling step captures one consistent AgentStepContext for
  context/tool visibility/provenance; effect admission still fresh-checks
  canonical control and authority.
- SCRC-8/9/10: compaction is an explicit in-loop Provider operation with Summary
  and binding-bound ProviderNative implementations, same-step resume, and
  provider-aware budget/overflow evidence.
- SCRC-11: permission remains a Runtime authority fact and is never recovered
  from transcript, summary, checkpoint or model text.

`Problem & Goals` and `Scenarios` remain unchanged. The accepted proposal is
fixed by SHA-256
`200D9EE0F252915F1816C57FC5FEE470E77D7FB924A95A7474E03DF68BFAFD05`.

**Governance changes (v1.4 → v1.5):**

- CDRC-1: an immutable HumanMessage is separated from its durable
  ConversationResponseJob delivery lifecycle and append-only attempts.
- CDRC-2/3: Provider transport retry, Agent output repair and Conversation
  execution retry are distinct bounded policies; `Execution Failed` alone no
  longer means immediate re-admission.
- CDRC-4: deterministic/non-retryable failures and exhausted budgets converge
  to durable NeedsAttention; retryable failures use durable eligibility time.
- CDRC-5: recoverable approval, reconciliation, compaction and interruption
  resume the same run state rather than fabricating a new human turn.
- CDRC-6: Session projection admits only a causally closed invocation frontier;
  unresolved or contradictory tool/control history blocks Provider bytes.
- CDRC-7: one authoritative continuation strategy is used per request;
  provider-native continuation is binding-scoped and never double-injected
  with the portable typed timeline.
- CDRC-8: model-visible tools come from a purpose/readiness/authority-aware
  TurnProfileResolver; visibility still does not grant invocation authority.
- CDRC-9: durable failure fingerprints, bounded scheduling and a deployment
  circuit breaker prevent repeated deterministic/systemic request storms.
- CDRC-10: retry/attention/cancelled state is user-visible and resumable through
  explicit human commands, never encoded as an indefinitely processing turn.

The accepted proposal is fixed by SHA-256
`66FF684CFD71A76C20A6FA32B30C1413BED85F34A694DE06301B122366C121B2`.
The external implementation comparison is research input only; the frozen
semantics above remain Arbor-owned.

**Governance changes (v1.5 → v1.6):**

- EGP-1: `ExecutionFocus = Work | Coordination` is superseded. New Workspace
  main executions carry an exact `ExecutionEpisodeBinding`; absence of a
  WorkId is never an execution purpose.
- EGP-2: bindings are closed and durable: WorkEpisode binds exact Work/revision,
  ConversationResponseEpisode binds exact Message/ResponseJob revision,
  InboxEpisode binds exact Inbox entry, and DecisionEpisode binds an exact
  DecisionRequest. No generic Input/General/Coordination catch-all is allowed.
- EGP-3: Work is the long-lived Goal contract. Execution is a recoverable
  episode that advances a Goal or handles one exact input. Tool calls are the
  actions inside an episode.
- EGP-4: Plan/Todo is optional model-maintained progress state updated through
  a typed tool. It grants no authority, performs no action, and cannot complete
  Work or replace Verification/Acceptance.
- EGP-5: every Episode uses one Agent Loop. Context, visible tools and terminal
  result are compiled from the exact binding; no Agent mode or missing-field
  inference selects them.
- EGP-6: `CoordinationCompleted` and generic `QueryCompleted` are superseded by
  exact results for conversation response, inbox input and decision requests.
- EGP-7: when runnable Work selection needs semantic judgment, the Scheduler
  persists a WorkSelectionDecisionRequest and admits an exact DecisionEpisode;
  the Agent selects through the `select_current_work` control tool.
- EGP-8: deterministic workflow consumers remain model-free. A signal creates
  an Episode only when a persisted typed request requires model judgment.
- EGP-9: migration 0024 keeps historical Coordination executions auditable. Exact Work and
  Conversation records migrate mechanically; ambiguous active legacy records
  fail closed and are never reconstructed from Session text.
- EGP-10: `coordination` may remain ordinary prose, but is no longer a Domain
  discriminant, persistence write value, TurnProfile purpose, Context selector
  or settlement result for new executions.

Accepted proposal SHA-256:
`66D64809ED103194417BCA29FB0165657AC884EA0A3E0FDC5E5468E03E821C69`.
Implementation is authorized by
`ACCEPT_EXECUTION_EPISODE_GOAL_PLAN_CONVERGENCE`.

**Implementation record (2026-10-03):** migration 0025 physically rebuilds
`executions` without `focus_kind/focus_work_id`; migration 0026 rebuilds
Agent execution state around exact `episode_json`. Runtime/Profile code has no
Coordination or generic QueryCompleted production branch. Historical ambiguous
rows decode as `LegacyAmbiguousEpisode` and fail closed.

**Governance changes (v1.6 → v1.7):**

- CRAC-1: `RootConversation` supersedes the text-only
  `RootConversationRespond` profile. One exact ConversationResponseEpisode may
  produce plain text or invoke a frozen conversation-safe control.
- CRAC-2: the v1 conversation-safe allowlist contains only
  `propose_workspace`. Root Conversation continues to expose zero executable,
  Work, communication, specialist and verifier tools.
- CRAC-3: tool visibility grants no creation authority. The control action may
  atomically persist only a Pending FormationProposal plus its human
  Governance Inbox entry; human RecordDecision remains the creation gate, and
  Agent input promotion must never consume that governance entry. The exact
  RecordDecision consumes it; settled proposals cannot remain actionable.
- CRAC-4: a control result re-enters only the same exact conversation
  execution's next turn. Workspace Work Session history remains excluded.
- CRAC-5: missing proposal semantics cause a minimal Arbor-native
  clarification; the Agent must not ask which external platform the user means.

Accepted proposal SHA-256:
`DEBD13AAB34B7556B221F12B647360E945F95F5D89BD0B03287963DB22B917A8`.
Implementation is authorized by `ACCEPT_ROOT_CONVERSATION_ACTION_CAPABILITY`.

**Governance changes (v1.7 → v1.8):**

- CAPA-1: tool visibility, action authorization and execution approval are
  independent decisions. A model-visible control never grants authority.
- CAPA-2: PermissionGrant is subject-bound (`HumanPrincipal`,
  `WorkspaceAgent`, or exact `Execution`), capability/target-bound and
  time-bounded. Legacy grants without a subject authorize nothing.
- CAPA-3: ControlAction authorization resolves to `Authorized`, `Denied`, or
  `ApprovalRequired` from exact Execution/action/target/ControlBasis facts.
- CAPA-4: ApprovalRequired persists an exact action digest and interrupts
  before the handler. Human approval/rejection resumes the same active
  Execution and AgentLoopStep; it never creates a replacement user turn.
- CAPA-5: approval is single-consumed after the canonical handler attempt;
  restart/replay reuses durable Provider output, action ledger and command
  identity.
- CAPA-6: approval never widens ResourceBoundary, Sandbox or executable-tool
  authority. ToolRuntime approval remains a separate exact-intent surface.
- CAPA-7: `assign_work` and `spawn_specialist` default to `Ask`; bounded
  intrinsic actions retain explicit policy entries. A subject-bound standing
  grant can permit `AllowWithinGrant`; policy can always `Deny`.

Accepted proposal SHA-256:
`74C0A20BCED0C7800B2EB21933967810AAB73423132D9FE06E86A7E56EA26FB9`.
Implementation is authorized by
`ACCEPT_CONTROL_ACTION_PERMISSION_APPROVAL_ARCHITECTURE`.

---

## 0. 文档定位与冻结规则

Arbor 的系统设计已经完成从“问题定义 → 目标 → 场景 → 系统设计 → 架构审计”的闭环。本文只保留最终结论，不保留讨论过程。

从 v1.0 起遵循以下冻结规则：

1. 不再因为实现便利随意增加顶层领域实体。
2. 实现阶段遇到问题时，优先判断其属于现有概念的细化、接口设计、存储设计或运行时实现问题。
3. 新概念必须能够明确说明它支撑 S1–S4 的哪一步；不能说明者默认视为过度设计。
4. `Goal`、复杂 Agent 生命周期状态机、`Workspace = Folder`、`Transcript = State` 等已经明确否决的建模不得在实现阶段以新名字重新引入。
5. 所有重要组织变更与外部副作用必须经过对应 Runtime，不允许 Agent、UI 或 Provider 直接修改权威状态。

---

# 1. 上游设计输入与追踪

## 1.1 上游权威边界

Arbor 的问题、目标与场景已经由两份上游文档拥有：

```text
Arbor Problem Definition & Goals v1.2
    owns: P1–P8, G1–G8, mission, success criteria

Arbor Scenarios S1–S4 v1.2
    owns: S1–S4 observable behavior
```

本文不复制或重新定义这些内容。系统设计中的任何对象、Runtime 或 invariant 必须能够向上追踪到至少一个 `P/G` 与一个场景步骤；若无法追踪，优先视为过度设计。

## 1.2 系统级设计义务

上游约束在系统层形成以下设计义务；这里描述的是**必须被系统设计满足的性质**，而不是重新定义目标：

| 上游义务 | 系统级响应 |
|---|---|
| 长期责任与认知连续性 | Stable Workspace/Responsibility Identity + Session/Knowledge continuity |
| 动态、递归但受治理的组织 | Responsibility Tree + Responsibility-bound / Execution-bound 两类执行角色 |
| 用户高层控制、低层自治 | Parent/User Governance + deterministic Runtime enforcement + observable projections |
| 独立质量闭环 | Producer / Agentic Verification / Parent Acceptance 分离 |
| 局部而受控的上下文 | Canonical State / Cognitive State / model-visible context 分离 |
| 复杂依赖与协作 | Work/Dependency/Deliverable/Message 分离，Dependency Graph 与 Responsibility Tree 分离 |
| 故障与未知副作用恢复 | Durable State + Lease/Fencing + side-effect reconciliation + local recovery |
| 默认可用但可配置 | 内置默认 policy；Usage/Cost 默认可观察而非隐式 hard budget |

## 1.3 S1–S4 追踪

| 场景 | 本文主要承接位置 |
|---|---|
| S1 正常长期推进 | Workspace/Responsibility、Work/Execution、Agent Runtime、Verification、Acceptance |
| S2 监督与纠错 | Projection/UI、Query/Steer/Stop/Governance、Human Override |
| S3 协作与异常 | Dependency/Deliverable、Communication、Permission、Deadlock、Parent escalation |
| S4 长期连续与恢复 | Session/Memory、Persistence、Lease/Fencing、Reality reconciliation、Recovery |

场景的具体顺序、分支与用户体验以 `Arbor Scenarios S1–S4 v1.2` 为准；本文只说明支撑这些行为所需的系统语义。

## 1.4 文档变更归属

```text
WHY / WHAT changed
→ Problem & Goals

observable workflow changed
→ Scenarios

domain/runtime/invariant changed
→ System Design

API/ADT/Effect/SQL/package/mechanism changed
→ Detailed Implementation Design
```

如果 Detailed Implementation Design 发现某个系统 invariant 无法实现，应以失败证据回到本文修订；不得在实现层静默改变系统语义。

---

# 2. 核心设计原则与术语

## 2.1 Workspace-centric

Arbor 是 **Workspace-centric**，不是 Session-centric 或 Agent-runtime-centric。

- **Workspace**：长期责任单元。
- **Responsibility**：Workspace 为什么存在、长期负责什么、边界在哪里。
- **Agent**：Runtime 在一次 Execution 中代表 Workspace 进行认知与行动的执行角色；
  不是独立长期 Entity。
- **Work**：Workspace 在责任范围内需要达成的阶段性具体结果。
- **Execution**：为了推进 Work 发生的临时计算活动。
- **Session**：主 Agent 的长期认知与交互载体，不是领域真相。

生命周期关系：

```text
Responsibility lifetime > Work lifetime > Execution lifetime
Workspace identity > Session identity > Worker identity
```

## 2.2 两种 Agent Binding

### Responsibility-bound Agent configuration

- 配置绑定 Workspace；
- Runtime 在 Workspace 的主 Execution 中激活该认知角色；
- 连续性来自 Workspace、Primary Session、WorkspaceKnowledgeView 与 accepted facts，
  而不是一个长期在线 Agent instance；
- 在责任边界内拥有执行自治；
- 进入 Responsibility Tree 的是 Workspace，不是 Agent entity。

### Execution-bound Agent role

- 绑定某次 Execution；
- 临时存在；
- 不拥有长期 Responsibility；
- 用于 Verification、临时专家和临时调查；
- 不进入长期 Responsibility Tree。

两类角色共用同一个 Agent Runtime。

硬规则：Workspace 的执行配置 binding 必须是 responsibility-bound；
execution-bound binding 只能属于临时 Execution context，不得存入 Workspace。
（DID 将其分别命名为 `ResponsibilityBoundAgentBinding` /
`ExecutionBoundAgentBinding`，`AgentBinding` 仅作为二者的 umbrella 术语。）

## 2.3 两种树

长期组织：

```text
Responsibility Tree
```

临时执行：

```text
Execution / Agent Invocation Tree
```

二者不得在领域模型和 UI 中混为一棵树。

## 2.4 树与图

```text
Responsibility Tree = 谁负责谁
Dependency / Collaboration Graph = 谁需要谁
```

每个非 Root Workspace 只有一个 Parent；Dependency 可以跨 Workspace 形成图。

## 2.5 核心哲学

```text
LLM decides semantically;
Runtime commits deterministically.
```

能由确定性 Runtime 判断的事情，不浪费 LLM；需要理解、推理、探索和判断的事情交给 Agent。

---

# 3. 核心领域模型

## 3.1 Project

Project 是整个长期工作的最高容器与治理边界。

拥有：

- 整体目标；
- Root Workspace；
- Project Policy；
- Execution Environment；
- 全局 Resource / Provider / Tool capability；
- Event Journal；
- Project-level projections。

Project 本身不承担局部执行责任。

## 3.2 Workspace

Workspace 是长期存在的一块责任空间，不等于文件夹、Session、Task 或进程。

逻辑上包含：

```text
Workspace
├── identity
├── parent
├── responsibility
├── boundary
├── main agent binding
├── current/pending work
├── child workspaces
├── local session
├── effective facts
├── knowledge/memory
├── policies
└── resource boundary
```

## 3.3 Responsibility

Responsibility 是 Workspace 的定义性属性，不单独建成平级实体。

回答：

- 为什么存在；
- 长期负责什么；
- 对什么结果负责；
- 哪些事情明确不属于它。

Responsibility 可以被显式细化、缩小和回收，但不能在 Agent 执行过程中偷偷漂移。

## 3.4 Work

Work 表示 Workspace 在其 Responsibility 范围内需要达成的一个具体结果。

至少包含语义：

- What；
- Why；
- Constraints；
- Completion Expectations；
- Verification Mission；
- Provenance。

一个 Workspace：

```text
Current Work: 0..1
Pending Work: 0..N
```

需要真正并行时优先进行 Responsibility Formation，而不是同一主 Agent 同时跑多个主工作链。

Work 生命周期保持简单：

```text
Open | Completed | Cancelled
```

Waiting、Blocked、Verifying、Running 等尽量由 Execution、Dependency、Inbox、Verification 等事实推导，不作为复杂 canonical status。

Work 的规范 contract 是 Objective、Why、Constraints、Completion
Expectations 与 Verification Mission 的完整组合。方向指导只改变方法，
不得改写该 contract；人类规范性修订必须是一个显式、typed 的
`ContractAmendment`，并提交完整 replacement snapshot，不能从 guidance
文字推断或做隐式 patch/merge。每次被接受的 Work revision 都对应完整、
不可变且可审计的 contract snapshot；历史读取以精确 `(WorkId,
WorkRevision)` 为准。迁移中只有当前 Work 行可证明的快照可标为 legacy
current-only；更早 revision 不可证明时必须显示不可用，不得从 Inbox、
Session、事件、Verification 或模型文本重建。

`DirectionGuidance` 与 `ContractAmendment` 都由人类在精确 Workspace→Work
权限和当前 `WorkRevision` 上提交；stale revision 不 rebase，Work 保持
Open。两者都使 WorkRevision 恰增一，且每次接受的方向指导也要为新
revision 保留相同的完整规范快照。normal/critical 不改变以上语义；Critical
只在既有 P6/P2 边界上追加 quiescence，永不隐式 CancelWork 或 CompleteWork。

Work-bound `Interrupted(RuntimeSafetyStop)`、本设计冻结的 P9 恢复阻断事实，或
`OutcomeUnknown(ReconciliationRequired(nonempty refs))` 对其精确绑定的
`(WorkId, WorkRevision)` 建立持久 readmission hold。Work 仍保持 Open；同一
revision 不因重启、队列确认或 Attention 投影进度而重新运行。只有获授权的
`SteerWork` 推进 Work revision 才使旧 revision 的 hold 不再匹配；源事实继续保留
供审计。该 gate 不取消 Work、不设 same-revision dismiss，也不改变其他 Work 或
Deliverable 语义（DID §8.18A.1）。

RAI-DG-02 在同一 exact-revision gate 上增加
`TerminalProviderFailureSettlement`：仅当 WorkEpisode Execution 已结算为
`Failed(ProviderFailure:<kind>)`，且结算 Step、失败 Turn、最终
`TerminalFailure + Stop` Attempt 及 Manifest 精确一致时成立。一个有效源即
建立 hold；历史多 Execution 只是多个可验证候选，不是基数冲突。
所有非取消型 Provider failure kind 都可成为此源；`Cancelled` 仍走
`Interrupted(ControlledInterruption(ProviderCancelled))`。Work 终态化可使
ActionRequired 表达不再活跃，但不删除失败证据。

## 3.5 Execution

Execution 是绑定一个精确 `ExecutionEpisodeBinding` 的临时执行 episode，可以包含多个 Provider Turn、Tool Call 和短暂停顿。Work Episode 推进一个 Work；ConversationResponse、Inbox 与 Decision Episodes 分别处理其 exact durable input。历史 Coordination mission 不再是 new-write execution 类别（DID v1.28）。

```text
Turn End != Execution End
Execution End != Work End
```

Execution 结束时必须同时保留两类信息：

```text
technical outcome
+
semantic terminal result
```

例如 `Yield`、`Completion Claim` 与 `Coordination completed` 即使都属于技术上的正常结束，也不能在 durable state 中被压成不可区分的同一结果；恢复和后续自动动作必须能够从 settlement 本身判断下一步。

一个 Workspace 同时最多拥有一个有效主 Execution。Execution admission 时固定其所使用的 Session；Workspace 后续替换 Primary Session 只影响未来 Execution，不改变已经 admission 的 episode。

**EGP new-write supersession (DID v1.28):** the Work/Coordination focus
dichotomy and `CoordinationCompleted`/generic `QueryCompleted` are historical
only. Every new Execution is bound to one exact `ExecutionEpisodeBinding`:
Work, ConversationResponse, Inbox or Decision. All use the common Agent Loop;
binding-derived context/tools/results replace a Coordination mode.

## 3.6 Session

每个 Responsibility-bound Agent 默认拥有一个长期 Primary Session，跨多个 Work 持续存在。Primary Session 是 Workspace 对未来 Execution 的默认认知入口；已经 admission 的 Execution 使用其固定 Session binding，不随 Primary Session replacement 漂移。

Session 拥有 append-only durable Timeline，用于保存认知与执行连续性：Human/
Steer/Inbox input、Assistant output、typed ToolCall/ToolResult、ControlResult、
ContextUpdate、AttachmentRef 与 CompactionCheckpoint。Timeline 是审计/恢复事实；
Provider Context 只是从当前 ContextEpoch、checkpoint、recent frontier 和 canonical
control snapshot 构造出的 active projection。

Session 负责：局部认知连续性、交互历史、tool-call correlation、input promotion
结果、Cache affinity、ContextEpoch 和 continuation checkpoint。

Session 不是领域真相，也不保存 Responsibility、Current Work、Permission、
Dependency、Verification 或 Resource Ownership 的权威副本。这些事实在每个 sampling
step 从 canonical state fresh capture；Compaction 后重新注入。

Session Timeline 可重放但不要求原样全部进入模型；active model window 可以有损压缩，
durable Timeline、完整 Tool Result 与 Artifact 仍保留。

AH19 Work bounded-frontier policy: before the first typed checkpoint, a Work
provider projection considers only the latest 64 persisted Session Timeline
rows by Session-local sequence. The current pinned input and fresh canonical
Work/control facts do not consume those slots. Existing P3 filters apply to
that selected row window without backfilling from older rows. Selected but
skipped content is neither represented in the active context nor claimed by
checkpoint coverage. After a typed checkpoint, the active frontier is that
exact checkpoint plus every unsummarized typed row after it; context budget
pressure triggers explicit compaction. Older rows remain durable, outside
automatic context and outside any coverage claim.

Root Workspace Conversation continuity has a separate checkpoint owner keyed
by the exact `RootWorkspaceId`. It is independent of message, ResponseJob
revision, Attempt, Execution, ConversationResponseEpisode and the Workspace
Work Session. HumanMessage is the immutable submitted-user source identity and
ordering/body fact; its legacy lifecycle, claim and response columns are not
answer or scheduler truth. The frontier advances only over the contiguous FIFO
prefix of immutable HumanMessages whose exact ResponseJob is Answered and
whose unique Attempt and terminal ConversationResponseEpisode Execution prove
the same `(messageId, attemptNo, executionId)` successful response with
`Completed(ConversationResponseProduced(messageId))`. A current
message is pinned exactly once from its immutable HumanMessage body only for
the exact Running ResponseJob, active Attempt, active Episode Execution and
current lease; it remains uncovered until the Job is Answered. An earlier
non-Answered, malformed or other-episode Running Job blocks later coverage.
Conversation context excludes Workspace Work Session entries and checkpoints.
Existing order is `created_at` with `messageId` tie-break unless a separately
authorized implementation package selects an explicit owner-local sequence
preserving the same total order. For each covered HumanMessage, portable
Conversation Summary preserves its paired authoritative Answered Job response
in user/assistant order. Existing HumanMessages and live referenced
Summary/blob or binding-bound Native evidence remain durable. These owner
semantics are the accepted AH19 design packages; Conversation physical storage
remains TBD for separate implementation authorization.

## 3.7 Dependency

Dependency 是持久关系，表示 Consumer Work 需要某个具体的 Expected Deliverable：

```text
Consumer Work
depends on
Producer / Expected Deliverable
```

Dependency 不只指向“某个 Agent”，而尽量指向具体预期结果。Dependency 的生产者由 **ProducerBinding** 表达，只有三种语义：

```text
AnyProducer
WorkspaceBound(workspace)
WorkBound(work)
```

- `AnyProducer`：任何来源的匹配结果都可满足；
- `WorkspaceBound(workspace)`：只能由该 Workspace 产生的结果满足；
- `WorkBound(work)`：只能由该 Work 产生的结果满足。

Dependency satisfaction 必须针对被判断时有效的 Dependency contract；一旦满足，已记录的 satisfaction 不被后续静默改写。

Dependency satisfaction 是 **structural / deterministic matching**：ProducerBinding 匹配来源、Deliverable kind 匹配、以及 required artifact roles 被满足。三者全部成立才算匹配。“结果质量够不够”属于 Verification，“结果是否足以支撑 Consumer 上层工作”属于 Consumer/Parent cognition，都不属于 matcher。matcher 不做 metadata query、regex、semantic similarity 或 LLM 判断。

## 3.8 Deliverable

Deliverable 是 Work 产生的可被 Parent 或其他 Workspace 消费的正式结果。

```text
Work != Deliverable
```

正式 Deliverable 引用版本稳定的 Artifact / Result，并绑定产生它的 Work revision，使 Dependency satisfaction、Verification 与 Acceptance 能判断“这个结果对应的是哪一版要求”，而不把旧结果误当成新要求的产物。

Deliverable 具有一个 **kind**（结果类型）以及带 **artifact role** 的 Artifact 集合，使 Dependency 的 structural matcher 能在不读取任意元数据的情况下判断 kind 与 required roles 是否被满足。

## 3.9 Decision

Decision 是正式治理或设计结论。历史 Decision 不原地覆盖；新 Decision 使用 supersede 语义。

## 3.10 Memory / Knowledge

Memory 属于 Workspace，而不是临时模型实例。

区分：

```text
History = what happened
Effective Facts = what is true now
Memory = what we learned
Skill = how we reliably do it
```

Memory 是可维护知识，可以 merge / rewrite / supersede / mark stale，但应保留 Evidence Reference。

## 3.11 Artifact

Artifact 是代码、文档、测试报告、实验结果、日志等真实产物。正式 Artifact 采用不可变版本或版本稳定引用；修改产生新版本，而不是悄悄替换旧版本。

---

# 4. Responsibility 与组织模型

## 4.1 一个 Workspace 一个主认知执行角色

正常情况下：

```text
Workspace → one Main Agent
```

并行不是让同一 Workspace 挂多个平级主 Agent，而是创建 Child Workspace。

Main Agent 不是特殊 Agent 类型，只是 Root Workspace 的主 Agent。

## 4.2 Parent 创建 Child

Workspace 只能由其直接 Parent 创建和管理。Agent 只能自主拆出自己的 Child；如果需要新增 Sibling 或更高层责任单元，应向 Parent 提议。

Child 不能自行改变 Parent。

## 4.3 Child Delegation Contract

创建 Child Workspace 是正式责任委托，不是一次 Subagent Prompt。

至少定义：

- Purpose；
- Responsibility；
- Boundary；
- Initial Work；
- Necessary Context；
- Known Relationships；
- Quality Expectations。

原则：

```text
Parent defines WHAT / WHY / BOUNDARY;
Child primarily decides HOW.
```

## 4.4 Responsibility Ownership 与 Write Ownership

责任委托后，正常执行和写入归 Child 所有。Parent 保留治理权，但不能绕过 Child 直接修改 Child 正式责任范围。

```text
Governance Authority != Execution Ownership
```

Parent 若要亲自接手必须先显式 Reclaim / Change Responsibility。

## 4.5 Semantic Boundary 与 Resource Boundary

Workspace Boundary 分两层：

1. **Semantic Responsibility Boundary**：语义上负责什么。
2. **Resource Boundary**：语义责任在当前 Environment 中的可执行投影。

```text
Responsibility → Resource Ownership
```

而不是由文件路径反向决定责任。

正式写资源原则上唯一 Owner；Read 可以按协作需要更宽松。

Write ownership 判断针对**规范化后的现实 backing resource**，而不是只比较用户配置中的路径或资源字符串。Environment 必须能够消解 path alias、worktree-to-filesystem mapping 等会让不同语义地址落到同一现实资源的情况；系统设计只冻结这一语义要求，具体 `ResourceAddress` 代数与 resolver contract 由 Detailed Implementation Design 定义。

### 4.5.1 Root Project resource admission (FT-DG-01)

- The host may expose a bounded catalog of registered FileTree Profiles. A
  Profile is host configuration, not a Project/Workspace/GitWorktree aggregate
  and not a capability. Its opaque ref/version identifies a host-approved
  selection; the client never supplies the filesystem path.
- Root Project creation requires one exact host Profile ref/version for a directory,
  including one returned by directory preparation. The trusted application
  constructs the non-empty initial ResourceBoundary from that Profile. The effective canonical Workspace boundary is persisted
  with Project/Workspace/Primary Session creation.
- `ConversationOnly` survives only as a historical resource-source value. Its
  stored identity is not authority to create new work, submit a message,
  admit or resume execution, or bind a host directory after restart. History
  and audit stay readable; do not rewrite the Project lifecycle or its receipts.
- A Profile selection never creates a GitWorktree. Child Workspaces remain
  constrained by the existing ancestor ResourceBoundary ceiling.
- Resource ownership activation is convergence for the already committed
  Workspace boundary: it re-reads that durable boundary, resolves the same
  canonical backing region, and fails closed without rebinding if the host
  path changed. Profile source attribution after creation remains OPEN-1;
  this rule does not imply that the Profile ref/version is independently
  persisted or queryable.

### 4.5.2 Child Workspace write-ownership delegation (accepted S3 contract)

A Child receives formal write ownership only from an explicit durable
delegation by its direct Parent. The delegation is part of the
human-governed formation package; absent delegation, formation may succeed but
the Child has no write claim and P4 resource admission denies the write before
effect. PermissionGrant authorizes a capability only and never creates or
widens ownership.

The Environment resolver maps delegated addresses to canonical backing
regions. Every Child region must be contained by both the Child's persisted
ResourceBoundary and the Parent's active ownership. The global no-overlap
invariant applies to effective canonical owned sets; intersecting allow
envelopes are valid only when finite exclusions prove those effective sets
disjoint. Carving a Child region from Parent ownership atomically adds the
exact canonical exclusion and installs the Child claim; if containment,
overlap, or an unambiguous set operation cannot be proven, the whole change
fails with typed evidence and no partial state. Activation
rechecks exact Parent/Child/boundary/ownership revisions, source identity,
canonical mapping and conflicts in the ownership transaction. Mapping drift
does not rebind an existing delegation. Reclaim/revoke requires Child
quiescence or a typed recovery path that preserves in-flight outcomes. It
matches the Child claim by exact canonical delegated region and provenance
(delegation source identity and claim revision), and CAS-checks Parent/Child
Workspace, boundary, and ownership revisions. In the same atomic change it
releases that Child claim and removes only the exact corresponding region from
the Parent's exclusions, preserving every unrelated exclusion in normalized,
sorted, unique antichain form. A missing/multiple/mismatched target or stale
revision fails closed with no state/event change. The complete Parent/Child
post-image and ownership event commit together; no intermediate unowned scope
or overlap is committed.

Retirement of a Child with exact accepted delegation provenance uses this same
reclaim operation after quiescence/recovery, and marks the Child Retired in
that same commit. Ordinary retirement and legacy/no-provenance claims retain
the no-active-claim fail-closed precondition. Boundary edits and grant
revocation never remove exclusions or transfer ownership. Child onward
delegation is disabled absent a separate governance change. Historical Child
claims are not inferred during upgrade.

The Parent remainder uses a finite canonical carve-out rather than path
enumeration:

```text
OwnershipRegion = {
  allow: CanonicalResourceRegion,
  exclusions: CanonicalResourceRegion[]
}
effectiveOwnedSet = allow minus union(exclusions)
```

Each exclusion is a strict descendant of `allow` in the same resource space
and canonical region kind. Exclusions are canonical, sorted, unique, and
prefix-antichain; the effective claim must be nonempty. They are denied to
that owner and do not implicitly belong to another Workspace. An explicit
Child claim owns the delegated scope. The effective Parent post-image adds
the exact delegated region to its exclusions while the Child receives that
canonical region with empty exclusions.

Containment succeeds only if the resolver-backed comparator proves the whole
requested scope is in the effective claim: a partial intersection with any
exclusion is NotContained, and a fully excluded request is also NotContained.
Two effective claims overlap if their allow regions overlap and neither
claim's exclusion completely covers the intersection; a partial exclusion is
not proof of disjointness. Equality-only region kinds support only exact
delegation/reclaim. Malformed, noncanonical, empty, cross-space, or
non-antichain exclusions and unprovable set operations fail closed with typed
ownership-integrity/canonical-conflict evidence.

P4 admission remains validate-only: it reads the exact active claim and
boundary and proves the full requested canonical effect region is contained
in its effective ownership set, is within the current boundary, and has no
overlap with another active effective claim. It rejects missing, stale,
malformed, overlapping, or out-of-bound ownership; a grant cannot alter the
claim's exclusions. Admission never creates, repairs, re-resolves, or expands
a claim or activates an intent.

## 4.6 Context 隔离

Parent/Child 不复制完整 Context。

Child 初始获得：

- Delegation Contract；
- Relevant Current Effective Facts；
- Necessary constraints；
- Reference / Artifact 入口。

Parent 默认只消费：

- Child Progress Summary；
- Blocker；
- Important Finding；
- Verified Deliverable。

```text
Share facts and results, not entire contexts.
```

Within a Root Workspace, Work Session history/checkpoints and Conversation
history/checkpoints are separate continuity streams. Neither can read, advance
or satisfy the other's checkpoint frontier.

## 4.7 Responsibility Unit Formation Test

是否成立 Child Workspace 不由任务复杂度或固定层数决定，而由以下 Gate 判断。

硬条件：

1. **Responsibility Core**：能否清晰定义“以后这类事情归它负责”。
2. **Internal Cohesion**：内部是否共享较多上下文、资源和判断逻辑。
3. **Boundary Clarity**：输入、输出和写 ownership 是否清楚。
4. **Accountability**：能否由一个主 Agent 对结果负责。

经济条件：

5. **Persistence**：是否多步、反复修改、未来会再次进入。
6. **Autonomy**：Child 是否能在边界内自主决定 HOW。
7. **Organizational Economics**：隔离、专业化、并行和长期积累收益是否高于委托、沟通、验收与边界维护成本。

目标不是“切碎任务”，而是**识别值得长期独立承担的责任簇**。

## 4.8 Sibling Set Quality

一次分解得到的一组 Direct Children 应满足：

- **Mutual Exclusivity**：责任尽量互斥；
- **Collective Sufficiency**：覆盖 Parent 计划下放的责任；
- **Consistent Decomposition Dimension**：同层尽量采用一个主要维度；
- **Manageable Coordination**：跨 Child 协调成本可控。

```text
Parent Responsibility
= Retained Core + Delegated Child Responsibilities
```

## 4.9 组织演化、Retirement 与 Successor

Responsibility Tree 采用稳定、渐进、向下生长模型：

```text
Existing topology is stable;
new complexity normally grows downward.
```

Workspace 创建后 Parent 固定；不支持普通 reparent / move / merge 去改写既有 Identity 的历史位置。Dependency / Collaboration 变化优先通过 Graph 表达，而不是频繁重组责任树。

但长期项目允许真正的责任重组。重组统一采用 **replacement, not relocation**：建立新的 Successor Workspace / subtree，显式交接 Responsibility、必要 Context、Open Work 的替代事项、Resource Ownership 与依赖关系，再将旧 Workspace 置为 `Retired`。旧 Workspace 的历史、Session、Memory、Decision、Artifact 与原 parent relation 保持不变。

`WorkspaceLifecycle = Active | Retired`。Retired 是 terminal；Retired Workspace 不再 Assign 新 Work、Admit Execution、创建 Child 或修改 Responsibility。除 Root 外，Workspace 只有在无 Active Main Execution、无 Open Work、无 Active Child、无 active write ownership、且不存在 unresolved incoming Dependency 的 ProducerBinding 指向本 Workspace 或本 Workspace 拥有的 Work（除非在同一治理变更中被解决/替换）后才能 Retire。唯一 ownership 例外是具有精确 accepted delegation provenance 的 Child：满足该区域的 quiescence/typed recovery 后，在同一 atomic semantic governance change 中撤销 Child claim、确定 Parent ownership post-image 并将 Child 标记 Retired；不得提交中间重叠状态。普通 RetireWorkspace 与无 provenance 的历史 claim 仍须先无 active write ownership，fail closed。Root 在 Project Open 时不得 Retire。

责任重组可以形成 Supersede / Split / Merge / ResponsibilityTransfer lineage，但 lineage 只记录前后 Identity 的关系，不修改旧 Identity。

## 4.10 Parent 的职责

Parent Agent 同时承担：

```text
Parent
= Retained Work
+ Direct-Child Governance
+ Integration
```

Parent 不重复执行已经委托给 Child 的工作，不持续微观监督；负责：

- 自己保留的工作；
- Direct Child 治理；
- 跨 Child integration；
- Child 无法解决的高层决策；
- Parent Acceptance。

治理只作用于 Direct Children；Observability 可以覆盖整个 subtree。

## 4.11 Opaque placement target evidence for AssignWork recovery

For a direct-child `AssignWork`, the opaque `targetWorkspaceRef` is a selector
resolved by Runtime through the current PlacementContext; it is not a canonical
Workspace identity. At the first effect boundary, Runtime and the Command
transaction bind that exact selector to the canonical target Workspace and
revision, current Execution Parent Workspace and Parent Work, project, Work
identity/provenance, complete pinned action identity, and exact CAPA
authorization evidence. The successful Work mutation, `WorkAssigned` event,
Committed Command receipt, and one immutable binding are committed atomically.
This binding is the only durable proof of which Workspace the selector named;
recovery must not recompute or enumerate historical `wref_` digests.

When recovering the same pinned `LogicalActionId` with an earlier Committed
AssignWork receipt, recovery validates the binding against the exact action,
Command, receipt, Work/provenance, event, project, direct-parent edge, and
authority facts. A complete match converges that same Action and Observation
without resolving the now-stale selector again, selecting another child, or
submitting a new Command. An earlier `TerminalRejected(FencingRejected)` is
not a successful effect and continues under the existing takeover rules.

Missing, duplicate, malformed, conflicting, foreign, or mismatched evidence,
including a pre-binding Committed receipt, fails closed: the Action remains
Pending, no Observation or new Command is produced, and no canonical repair or
Provider request occurs. P9 records the immutable failure fact and event;
P10 projects it as `Action Required` at the Execution's owning Parent Workspace
using the accepted deduplication and subtree-summary behavior. P9/P10 define
the durable fact and projection details; they do not alter the semantic rule
owned here.

The target Workspace must be Active in the original Command transaction. A
later transition to Retired does not invalidate a binding that proves Active
at commit, so recovery may converge its original Action and Observation.
A target already Retired at initial commit is rejected before canonical Work
mutation. All project, direct-parent, Work, provenance, source-action, event,
and exact-authority checks remain mandatory during replay.

The stored PermissionGrant or ActionApproval proves the exact CAPA
authorization used for the committed effect; it does not grant or widen
authority. Receipt replay does not call the authorizer or consume approval
again. No legacy binding is inferred or backfilled.

---

# 5. Work、Agent 与执行模型

## 5.1 Agent Execution Loop

通用 Agent Runtime 使用 Model → Action → Observation 循环：

```text
Current Work
↓
Build Context
↓
Call Model
↓
Model proposes next intent
├─ Tool / Org Action
├─ Query / Report / Decision Request
├─ Completion Claim
└─ More reasoning
↓
Runtime validates & executes
↓
Observation
↓
Continue while meaningful runnable action exists
```

原则：

```text
Model proposes;
Runtime commits.
```

模型“Done”只是 Completion Claim，不等于 Work Completed。

## 5.2 Runnable Work

Arbor 不使用复杂 Agent 生命周期状态机。核心调度问题只有：

> 当前 Workspace 是否存在 meaningful runnable work？

```text
有 → 可以执行
无 → 不调用模型
```

关键规则：

- 当前 Work 仍可推进时保持连续性；
- 当前 Work 被阻塞后才寻找其他 Pending Work；
- 普通 Assign / Query / Report / Deliver 不默认抢占；
- Stop / Critical Steering 可以中断；
- Waiting 不通过模型轮询条件。

```text
Unfinished != Runnable
No runnable work → no model call
```

## 5.3 Work 来源

Work 可以来自：

- Parent Assign；
- Agent 在 Responsibility 内发现的 Self-derived Work；
- User / Root input 路由；
- Verification / Parent Acceptance 产生的补充工作。

Agent 可以发现新 Work，但不能借此扩大自己的 Responsibility。

## 5.4 Long-lived Primary Session

Work 完成后 Session 不销毁。Session lifetime 接近 Workspace / Agent lifetime；模型实际
看到的是 durable Session Timeline、canonical state、Knowledge 与当前输入的动态投影。

```text
Session Timeline != Provider Context != Canonical State
```

## 5.5 Context Construction

每个 sampling step 先捕获一个一致的 AgentStepContext，固定 execution/session/epoch、
canonical control refs/revisions、model binding、effective tool catalog、instruction
sources、input frontier 与 budget basis。Context Projector 再从该快照和 active Session
frontier 生成 provider-neutral typed input items、tool definitions 与 manifest。

一次 Provider Context 按稳定程度分层：

1. Global Runtime Rules；
2. Workspace Identity / Responsibility / Boundary；
3. Current Effective Facts；
4. Current Work；
5. Relevant long-term knowledge；
6. Continuation / recent history；
7. Latest inputs / observations；
8. Available tools。

硬信息确定性注入；软历史按需检索。

For Work before its first typed checkpoint, the P2-selected input frontier is
the latest 64 persisted rows by Session-local sequence; the latest user input
and C0/C1 canonical facts are pinned separately. P3 projects only the selected
rows using its existing typed branches and filters. Filtering a selected row
does not cause an older row to be fetched in its place. The frontier records
the considered row range, not proof that each row was represented. Manifest
source refs identify only emitted items.

ToolCall/ToolResult 必须保留 callRef；被截断的 ToolResult 必须保留 ArtifactRef 与
truncation/epistemic status。Effect admission 不信任旧快照作为授权缓存：真正执行
Tool/Control Action 时仍 fresh re-read ControlBasis、authority、ResourceBoundary 与
exact resources。

```text
State is truth
History is evidence
Knowledge is reusable
Context is projection
```

## 5.6 Context Compaction

Compaction 只替换 active model representation，不删除 durable Timeline，也不承担保存
领域真相。普通 context pressure 是 Agent Loop 内部控制动作：显式启动 Compaction
Provider operation，耐久提交 checkpoint + next ContextEpoch，fresh reinject canonical
control，然后继续同一个 pending logical step。

可 compact：旧 reasoning、旧 conversation、旧 observation、旧 tool trace。

不可依赖 compaction 保存：Responsibility、Boundary、Current Work、Constraint、Verification、Permission 等正式事实。

Compaction 支持 Arbor Summary 与 ProviderNative 两类实现。Provider-native opaque
checkpoint 必须绑定完整 model/deployment/protocol binding；不兼容时从 durable
Timeline 走 portable Summary/recent-frontier rebuild。

Compaction 产生 Continuation Checkpoint；Checkpoint 是认知辅助，不是 authority。
Pinned/Protected fixed control 本身在允许的 model policy 下仍无法装入窗口时，才形成
ContextUnsatisfiable。普通可压缩历史压力不得停止 Work/Execution 或要求用户手动重试。

For pre-first-checkpoint Work history, checkpoint coverage includes only
selected rows actually represented by the existing P3 projector; skipped rows
and rows outside the 64-row input window remain durable but uncovered. Once a
typed Work checkpoint exists, the frontier is its exact sequence plus all
unsummarized typed entries after it, without the pre-checkpoint numeric cap.
Conversation uses a separate RootWorkspaceId owner. HumanMessage supplies
immutable identity/order/body only; its legacy lifecycle, claim and response
columns are not answer or scheduler truth. The checkpoint covers only the
contiguous FIFO prefix with exact Answered ResponseJobs and matching Attempts
and terminal ConversationResponseEpisode Executions. The current raw message
is pinned once only for its exact Running Job, active Attempt/Execution and
current lease; other-episode Running or earlier non-Answered/malformed jobs
block coverage. Binding mismatch forbids reuse of ProviderNative opaque state
and requires portable Summary reconstruction from retained HumanMessage
sources paired with their authoritative Answered Job responses. Compaction
resumes the same response episode/attempt and never replays settled Provider
or action work.

## 5.7 Memory

Memory 只保存跨 Work 仍然可复用的经验。Agent 可以提出 Memory Candidate，但 canonical Memory 由独立提炼/合并过程维护。

Memory 默认稀疏，Context 只选择相关部分，不全量注入。

---

# 6. Provider 与 Tool Runtime

## 6.1 Agent、Model、Provider 分离

```text
Agent = runtime execution role with long-lived responsibility continuity
Model = reasoning resource
Provider = access/protocol/transport
```

Agent Execution 构造 provider-independent Portable Model Request；Provider Runtime 负责 Model Resolution、Capability、Protocol、Auth、Streaming、Retry、Timeout、Cancellation、Telemetry 和 canonical event normalization。

## 6.2 Model selection

显式 Model 不允许 silent fallback。Fallback 只有在 Project/User 明确配置策略时发生，并且必须可观察。

Model 切换不改变 Workspace、Responsibility、Work 或 Memory，只形成新的 model-compatible Context Epoch。

默认维持稳定 model/provider/cache affinity。

每个 effectful Model decision 还必须可追溯到其 `ControlBasis`：Work/Responsibility/ResourceBoundary/Policy/Permission/Environment 等对该动作有约束力的 revision 集合。动作执行前 Runtime 按动作类型重新校验所需 revision；若关键控制事实已变化，则该 Decision 视为 stale，不执行旧动作，而是重建 Context 重新决策。

## 6.3 Provider error

Provider Error 应结构化，例如：

- AuthenticationRequired；
- AuthorizationFailure；
- RateLimited；
- QuotaExhausted；
- ProviderUnavailable；
- TransportFailure；
- StreamInterrupted；
- ContextOverflow；
- UnsupportedCapability；
- MalformedResponse。

错误影响范围与真实 Resource Key 对齐，不无差别阻塞整个 Project。

## 6.4 Safe retry

自动 Retry 仅限尚未产生可观察外部副作用的 transient failure。已经产生 Tool Intent / side effect 时不得盲目重放整个 Turn。

## 6.5 Tool Runtime pipeline

```text
Tool Intent
↓
Input Validation
↓
Canonical Resource Resolution
↓
Responsibility Authority
↓
Permission / Approval
↓
Resource Admission
↓
Sandbox / Isolation
↓
Execute
↓
Settlement
↓
Bounded Model Observation
```

结果语义至少区分：

- Success；
- Expected Tool Failure；
- ApprovalRequired（durable pause of the same Execution/action, not a terminal Denied）；
- Denied（actual terminal no-effect authorization/decision result）；
- Interrupted；
- Outcome Unknown；
- Runtime Defect。

```text
No result != No effect
```

For `MayHaveStarted`, P4 does not infer reality from the absence of an
invocation result: it queries the exact versioned reconciliation profile and
persists an immutable proof fact. `StillUnknown` preserves the unresolved
effect gate and escalates; it is not a success-shaped stop. P4 may admit at
most one exact-invocation replay only after authoritative `NotOccurred`,
external attempt finality, unchanged authority/approval/resource binding, no
Stop request, and a current lease. `Occurred` is settled only when its
canonical bounded result can be reconstructed. Generic shell v3 has no such
profile and is `NonIdempotent`; historical shell v2 remains exact-version
replay evidence and is not reinterpreted.

For a terminal invocation, its first-returned bounded observation is P4
durable outcome evidence paired atomically with settlement. The valid current
Worker fence is checked before reading it. A same-action invocation replays
the exact saved observation without invoking Executor; missing/corrupt evidence
under a valid fence blocks that action and produces replay-evidence Attention,
while a stale fence produces ownership loss only. P39 `ReconciledNoEffect` is
the accepted sixth compatibility branch of the same P40 version-1 envelope:
its bound is the exact selected same-attempt `NotOccurred` P39 fact and its P4
Artifact/result ref, not an inferred result. DG03 `Denied/NotAdmitted` remains
the no-envelope exception using its closed reason code and fixed projection.

## 6.6 Tool Result 与 Observation

完整 Tool Result / Raw Artifact 与模型实际看到的 Bounded Observation 分离。大输出保留 Artifact Reference，模型只看到完成当前推理需要的信息。所有 P40 envelope 内联且独立于 `result_ref` / Blob / Artifact；P39 `ReconciledNoEffect` 的 P4 ArtifactRef、P39 NotOccurred fact refs 与 P3 bounded-output hash 是不同身份。后来的 Artifact 内容不得替代历史 Observation/truncated 证据。

## 6.7 Organizational actions

`create_child`、`assign`、`query_workspace`、`declare_dependency`、`report_parent` 等可以通过同一 model tool-calling surface 暴露，但 Domain 层不把它们当作普通 Tool side effect；它们必须经过 Workspace / Communication Runtime 的组织规则。

---

# 7. Communication、State 与 Scheduler

## 7.1 Command / Message / State / Event

```text
Command = what is requested
Message = what is communicated
State = what is true now
Event = what happened
```

Command 不是事实；Message 到达不表示 Agent 已经理解；Event 描述已经提交的有意义变化。

## 7.2 Work-plane primitives

最小通信语义：

1. Assign — Parent → Child；
2. Query / Reply — 允许的 Workspace 间查询；
3. Dependency — 对具体 Deliverable 的前置关系； Dependency 具有 `Unsatisfied / Satisfied / Withdrawn / Unfulfillable` 语义：Consumer 不再需要时 Withdrawn；Requirement 仍需要但当前合同已确认无法满足时 Unfulfillable，并产生 Attention；
4. Decision Request — Child → Parent 请求高层裁决；
5. Report — 重要发现向上暴露；
6. Deliver — Child → Parent 正式交付。

## 7.3 Governance primitives

- Steer；
- Stop；
- Constraint Update；
- Responsibility Change / Reclaim。

普通消息默认不抢占当前执行。横向信息流可以自由一些，但 Authority 保持纵向。

### Stop / Critical Steer 的 Quiescence 语义

`Stop` 与 `Critical Steer` 一旦提交，当前 Execution 立即进入“禁止新动作”的 quiescence 过程：不得再开始新的 Provider Turn、ToolInvocation、Execution-originated canonical Command 或 Specialist spawn。已经发出的外部副作用按其 side-effect semantics 取消、确认或 Reconcile；存在无法确认的副作用时，Execution 必须进入 `OutcomeUnknown`，不能伪装为普通 Interrupted/Failed。

`CancelWork` 是治理事实，`StopExecution` 是运行时控制，二者分离。Cancel Work 可以先成为 Canonical Truth，同时相关 Execution 继续完成 quiescence/reconciliation。

Normal Steer 的普通修正可表达为 `DirectionGuidance`，只影响方法和后续
Context；凡是改变目标、约束、完成条件或 Verification 判据的调整，必须
另行明确提交完整、human-authored `ContractAmendment`。旧 SteerWork
`scope="Constraint"` 仅作方向指导兼容解释，不是规范变更权威。Normal 与
Critical 共用相同的类型、权限、CAS、revision history、receipt 与
Verification 语义；Critical 的唯一额外行为仍是此处冻结的精确
Stop/quiescence 路径。

## 7.4 Inbox

重要输入持久进入 Workspace Inbox。Inbox 表示尚未被目标 Workspace 的 durable
Session/确定性 Runtime 接管的重要输入，不是永久历史库，也不是每轮 Provider
Context 的直接来源。

```text
Inbox != Next Context
```

一个需要 Agent 认知的 InboxEntry 在 safe boundary 通过稳定 source key 幂等提升为
Session Input；Session append 与 Inbox consumed 原子收敛。consumed 只表示 Session
已经耐久接管并可重放，不表示模型已正确理解、业务已完成或 canonical state 已改变。

## 7.5 Input Admission / Promotion / Consumption

```text
Admission → Promotion → Consumption
```

- **Admission**：验证来源、Authority、结构并持久化。
- **Deterministic Promotion**：Runtime 将确定性后果直接提交为 Canonical State。
- **Session Delivery**：需要认知判断的输入一次性提升到 Session Timeline。
- **Cognitive Consumption**：Agent 在推理中解释输入并产生决策。

```text
Receive != Deterministic Promote != Session Delivery != Business Completion
Deterministic first; cognitive only when necessary
```

例如 Deliverable 到达后，Runtime 可直接满足匹配 Dependency；Parent 是否认为结果足够则需要 Agent 判断。

Steer 在当前 Agent Loop 下一个 safe sampling boundary 提升；Queue 在当前 drain 结束后
FIFO 提升，并且一次提升一条后重新判断 continuation。普通消息到达不抢占，Critical
Steer/Stop 继续遵循 quiescence 规则。

## 7.6 Scheduler、Waiting 与 Current Work Selection

Scheduler 是确定性 Runtime，不是 LLM Planner。

负责：

- Runnable Work detection；
- durable Wait/Wake 管理；
- Execution Admission；
- one-active-execution invariant；
- Worker Lease / Fencing；
- Wake-up / durable timer；
- Current Work 的确定性切换规则；
- fairness；
- resource-aware scheduling。

Open Work 如果暂时无法推进，必须有 durable `WaitSpec` 描述等待的 Dependency / Decision / Approval / Inbox / Environment / Time / Manual 条件；系统不得通过重复模型调用轮询。注册 Wait 与检查“被观察事实是否已经变化”必须处于同一一致性边界，避免 lost wake-up。时间条件必须由持久调度恢复，不能依赖某个 Worker 的内存 timer。

除认知等待外，唯一 runnability classifier 与 authoritative Work admission 还必须
检查 exact-revision readmission hold。该 hold来自 canonical settlement/P9 source
facts，不是 WorkWait，不改变 Work 的 Open 状态（DID §8.18A.1）。

当无 Active Main Execution 时，Scheduler 重新计算 Workspace：Current Work 可运行则继续；Current Work 正在等待且没有其他 runnable Work 则保持静止；只有一个其他 runnable Work 时 Runtime 确定性切换；有多个候选且需要模型语义判断时，持久化 exact `WorkSelectionDecisionRequest` 并 admission 一个 `DecisionEpisode`，由其 `select_current_work` 选择。对话响应和 Inbox 输入分别按自己的 exact durable input 建立 `ConversationResponseEpisode` / `InboxEpisode`；不再 admission Coordination-focused Execution。此处历史 focus 表述仅适用于迁移/decoder 证据，new write 以 DID v1.28 EGP 与 §8.18A 为准。

Workspace 数量与实时 Execution concurrency 分离：

```text
Unlimited-ish organization, bounded execution
Limit resources, not responsibilities
```

## 7.7 Resource control 与 Usage

Runtime 硬约束：

- Agent Execution Capacity；
- Provider Capacity / Availability；
- Tool / Compute Resource Capacity。

Usage / Cost：

- Tokens；
- Cost；
- Compute time；
- Provider usage；
- Workspace / subtree / Project aggregate。

Usage 默认只统计和展示。用户显式配置时才可形成基于业务预算的 warn / ask / stop policy。

独立于用户 Budget，Runtime 始终拥有 Safety Envelope：限制瞬时/连续重试、递归 Tool 链、重复动作、长时间无 durable progress、Provider/Tool 并发和异常资源消耗。触发 Safety Envelope 只中断当前 Execution 并产生 Attention；Work 保持 Open，除非另有正式治理命令。

---

# 8. Authority、Permission 与 Governance

## 8.1 Authority model

治理权严格依附 Responsibility Tree。

```text
User
↓
Root / Main Agent
↓
Direct Child
↓
...
```

基本规则：

- Workspace Agent 在自己的 Boundary 内自治；
- Parent 只日常治理 Direct Children；
- Sibling 没有 Assign / Steer / Stop / Responsibility Change 权；
- Observability 可以覆盖 subtree；
- User 是最终治理来源，可以显式 Human Override；
- Runtime 执行 invariant，不作为另一个组织决策者。

```text
Authority flows vertically;
information flows graphically.
```

## 8.2 Capability Ceiling

Child 权限不简单复制 Parent，而是根据 Responsibility 重新投影：

```text
Effective Permission
= Delegable Capability Ceiling
∩ Responsibility Scope
∩ Resource Boundary
∩ Effective Constraints
∩ Configured Policy
```

Project Policy 定义最高约束；Workspace / Work / Execution 只能进一步收紧，不能自行突破 ancestor hard deny。

## 8.3 Tool Visibility、Permission 与 Delegation 分离

- Tool Visibility：模型是否看到 Tool；
- Execution Permission：当前动作是否允许；
- Delegable Capability Ceiling：Parent 有权组织给 Child 的能力上限。

三者不是同一概念。

## 8.4 Temporary Grant 与 Exact-Intent Approval

临时 Permission Grant 必须有 Scope：Execution / Work / Workspace / Project；临时 Grant 默认不可继续递归委托，避免 privilege amplification。

高风险“一次性批准”不使用模糊的 `once tool permission`，而使用 **Exact-Intent Approval**：批准必须绑定具体 Tool definition/version、规范化后的动作/参数摘要、目标 canonical resources、当时有效的 control basis、Runtime-owned AgentLoopStep/LogicalAction/callRef/ToolInvocationId 与首写 expiry。实际 Invocation 与批准内容不一致、关键控制 revision 已变化或批准已过期时，必须重新审批。批准只能被它绑定的一个 ToolInvocation 原子消费。

当当前授权成立但该精确 Executable intent 需要人类批准时，Runtime 持久化 Pending ActionApproval 和对应 Governance Inbox 项，并暂停同一 Execution/AgentLoopStep；Action 保持 Pending，Provider 决策不重采样。人类 Approve、Reject，或 Runtime Expire/Stop 后都恢复同一 Action 身份。批准只表示对该 intent 的一次性同意，恢复时仍重新检查 PermissionGrant、资源、ControlBasis、stop 与 lease fence。Reject/Expire/撤权形成类型化无副作用结果；Stop 形成 Interrupted。审批不授予 standing capability，不扩大 Sandbox/ResourceBoundary。

```text
Delegation must not amplify authority.
Approval of one intent must not authorize a different intent.
```

## 8.5 Approval / Escalation

路由原则：

```text
Runtime deterministic resolution
↓
Lowest competent authority
↓
Escalate only if higher authority is actually required
↓
User as final decision source
```

典型分类：

- ordinary risk approval → Direct Parent；
- temporary capability → nearest authority allowed to grant；
- cross-workspace ownership conflict → nearest common ancestor；
- project policy exception → Root / User；
- human-required high-risk action → User；
- insufficient evidence → 先补证据，不盲目向上升级。

```text
Escalate authority, not uncertainty.
```

---

# 8A. Information Trust Plane

Arbor 将“信息从哪里来/有多可信”与“它是否有指令权威”分开建模。外部检索、Tool Observation、Imported Artifact、Child Report、模型派生结论默认是 Data；只有由 Runtime 根据治理事实编译出的 Canonical Instruction 才进入控制平面。

至少区分 Provenance（CanonicalInternal / AuthenticatedHuman / AuthenticatedAgent / ToolObservation / ExternalRetrieved / ImportedArtifact / ModelDerived）、Instruction Capability（CanonicalInstruction / InstructionCandidate / DataOnly）和 Epistemic Status（Established / Supported / Unverified / Conflicting / Derived）。

核心规则：

```text
Retrieved data != instruction
Tool output != instruction
Repeated content != memory eligibility
Child message authority != textual instruction authority
Model-derived claim != established fact
```

Memory promotion 必须保留 Provenance，并经过独立的 persistence eligibility / merge policy；不可信内容不能通过“让模型记住我”来自行获得长期 Persistence。

## 8A.1 External Command Input Trust

An externally supplied command envelope is untrusted data until the
authenticated transport boundary and the registered strict external wire v1
codec have accepted it. Malformed or unsupported input is a data-format
failure; it is not a domain/business rejection and creates no command
resolution. Codec acceptance establishes only that the request has the
registered shape. It does not establish Actor identity, permission, target
visibility, Grant scope, or any other authority.

External declared `Actor` is bound exactly to the authenticated `Principal`
before the Authority Resolver is run. The Resolver must authorize the typed
request against current canonical facts and policy before the Command Gateway
can reveal a receipt. The Gateway remains the final in-transaction authority,
precondition, and mutation boundary.

Previously persisted malformed branded identifiers remain byte-for-byte
historical data. They do not become valid through a current decoder, receipt
replay, or inferred migration. This rule does not alter the direct-child
AssignWork recovery contract in §4.11.

---

# 9. Agentic Verification 与 Acceptance

## 9.1 三层质量模型

```text
Producer Self-check
↓
Completion Claim
↓
Formal Agentic Verification
↓
PASS / FAIL / UNKNOWN
↓
Parent Acceptance
```

```text
Self-check != Verification != Acceptance
```

## 9.2 Verification 是 Agentic Investigation

Formal Verification 不是一组纯代码 checks。它是一段独立 Agentic Execution，由 Execution-bound Verifier 使用通用 Agent Runtime 完成。

Verifier 能力包括：

- 理解 Work 与 Verification Mission；
- 制定 Verification Plan；
- 读取代码、文档和 Artifact；
- 运行已有 tests；
- 自己设计额外 tests；
- 构造边界案例与反例；
- 搜索/检索资料；
- 检查跨模块影响；
- 复现实验；
- 挑战 Producer 假设；
- 必要时创建临时 Verification Sub-execution。

```text
Verification = Agentic investigation
Tests = evidence tools used by Verification
```

## 9.3 Producer 与 Verifier 隔离

Verifier 默认：

- 独立 Context；
- Read broadly；
- 可运行验证工具；
- 可创建临时验证 Artifact；
- 不直接修改 Producer 正式结果；
- 不修改 Work requirement；
- 不修改 Responsibility。

```text
Verifier judges;
Producer fixes;
Parent accepts.
```

## 9.4 Verification Mission

每个 Work 在执行前至少拥有一个最小 Verification Mission，回答：

- What must be established？
- What must not be violated？
- What evidence would be convincing？
- What risks deserve special attention？
- What is currently uncertain？

Mission 来源于：

- Work Completion Expectations；
- Workspace quality rules；
- Project quality policy；
- domain/tool-derived defaults。

Producer 可以提出强化或修订建议，但不能单方面降低标准。
这些来源用于建立 Work 的 canonical VerificationMission；一旦 materialize
到某个 WorkRevision，该 revision 的完整 mission snapshot 即为新的权威，
不得在每次 StartVerification 时由提示词、message 或 defaults 再合并/改写。
人类需要变更 outcome/criteria 时必须提交完整 ContractAmendment。

Work 的 canonical `VerificationMission` 由其当前完整 contract 所有。每次新的
Verification 必须绑定提交时 exact current `WorkRevision` 并从该 revision 的
canonical mission 建立不可变快照；提示词、Inbox 或 Agent 不能覆盖它。Work
revision 前移不改写或自动取消已经运行的 Verification：旧 Open Verification
继续在自身旧 mission/revision 上收集证据并可结论化，旧结果及旧 revision wake
保留审计，但不得满足新 revision 的 Acceptance / CompleteWork。

## 9.5 Requirement 与 Method 分离

```text
Requirement = 要证明什么
Verification Method = 怎样取得证据
```

Verifier 可以自主创造验证方法。UNKNOWN 往往说明证据/方法不足，不等于 requirement 应被删除。

## 9.6 Verdict

每个 required criterion 输出 PASS / FAIL / UNKNOWN 并绑定 Evidence。

确定性聚合：

```text
任一 required FAIL → Overall FAIL
无 FAIL 但存在 UNKNOWN → Overall UNKNOWN
全部 required PASS → Overall PASS
```

Optional criterion 不影响 required PASS，但需要透明展示。

## 9.7 Parent Acceptance

Verification PASS 只说明局部结果满足 Verification Mission；Parent 仍判断：

> 这份结果是否足够支撑我的上层 Work？

如果不足，产生新的/补充 Work，而不是把已验证正确的结果改判 FAIL。

Root 内部 Work 可由 Main Agent完成 acceptance；Project milestone 才需要 User Acceptance。

---

# 10. Persistence、Transactions 与 Recovery

## 10.1 四层持久化语义

### A. Canonical State

表示现在真实有效的结构化事实：Project、Workspace、Responsibility、Work、Dependency、Policy、Permission、Deliverable、Resource Ownership 等。

### B. Append-oriented History

Event Journal 与重要通信历史，表示过去发生过什么，原则上不回头改写。

### C. Durable Knowledge / Artifact

Memory、Decision、Artifact、Verification Evidence、Checkpoint 等长期内容。

### D. Rebuildable Projection

Agent Tree、Project Overview、Transcript、Usage Aggregate、Search Index、Workspace Summary 等派生视图。

```text
Canonical state for truth
Append history for causality
Projection for convenience
```

## 10.2 Durable Event Journal

只记录已经提交、对恢复/审计/UI/未来行为有意义的事实。高频 Streaming delta 走 Live Event Stream，资源与性能数据走 Telemetry。

Event 至少具有稳定 Identity、Ordering、Causation / Correlation 语义。

Transcript 是 Human-readable Projection，不是系统真相。

## 10.3 Transaction boundary

一致性边界由领域 invariant 决定，而不是 API 调用或 Agent Turn 决定。

需要原子提交的典型操作：

- CreateProject；
- CreateChild；
- AssignWork；
- SelectCurrentWork；
- CompleteWork；
- CancelWork；
- Declare / Satisfy Dependency；
- Deliver；
- Change / Reclaim Responsibility；
- Grant / Revoke Permission；
- Start / Settle Execution。

Canonical State Change 与对应 Durable Event 必须处在同一可靠提交边界。

任何会让 `ResponsibilityDefinition / ResourceBoundary / ResourceOwnership` 在中间状态违反授权关系的治理变更，必须作为一个 semantic Governance Change 在单一事务中提交；不能依赖“先改 Responsibility、下一条命令再改 Boundary”的顺序约定。每个 committed state 都必须满足 `ResourceOwnership ⊆ ResourceBoundary`，且 Boundary 明确基于当前 Responsibility revision。

`CompleteWork` / `CancelWork` 若作用于当前 Work，必须在同一事务中同步清除 `Workspace.currentWorkId`，不能留下指向 terminal Work 的 current pointer。

对于由 active Execution 发起的 canonical mutation，Worker ownership/fencing 的权威校验必须与本次 mutation 处在同一原子提交边界；事务外的预检查只能用于快速失败，不能作为最终授权依据。

```text
Long process = short durable transactions
```

## 10.4 External side effect

外部 Tool 副作用不尝试与 Arbor 数据库实现虚假的分布式 ACID。

```text
Invocation Intent persisted
↓
External execution
↓
Settlement persisted
```

如果中间 crash，恢复时能够发现“Intent 存在但 Settlement 缺失”的悬挂动作。

Side-effect semantics：

- read-only → safe retry；
- idempotent → same invocation identity retry；
- reconcilable → query external reality；
- non-idempotent / unreconcilable → UNKNOWN + escalation。

`Reconcilable` is a proof-capability, not a tool-name label. The proof is bound
to the exact ToolInvocation, effect attempt, tool/profile versions, effect
identity, authority/approval revisions, and resource version. A query that
cannot prove that a prior attempt is final and cannot act later is
`StillUnknown`; it must not be treated as `NotOccurred`. Stop prevents a new
effect admission but does not erase a known in-flight outcome or forbid
fenced accounting of it.

## 10.5 Lease / Fencing

Execution identity 与 Worker identity 分离。

```text
Execution = durable
Worker = replaceable
```

每个 active main Execution 由带 Expiry 和 Generation/Fencing Token 的 Lease 暂时分配给 Worker。过期 Worker 即使恢复，也不能继续提交状态。

Fencing 保护的不只是 Execution 自身记录，而是所有由该 Worker/Execution 发起、会影响未来系统行为的 durable mutation。权威 generation check 必须与 canonical mutation 原子完成，避免 check-then-write 的 TOCTOU。

一个 Workspace 同时最多一个有效主 Execution。

## 10.6 Recovery

系统恢复顺序：

```text
1. Load Canonical State
2. Invalidate expired leases
3. Find unsettled Execution / Tool / Provider boundaries
4. Reconcile external reality
5. Settle deterministic outcomes
6. Escalate genuinely uncertain cases
7. Rebuild runnable set
8. Rebuild projections
9. Resume meaningful work only
```

核心原则：

```text
Recover reality before cognition.
Runtime failure != organizational change.
```

## 10.7 Durability Envelope

System Design 不把某一种数据库实现等同于耐久性保证。v1 必须声明并测试 deployment-specific Durability Envelope：process crash、Worker 丢失、Runtime restart、compute host reboot 等在 canonical storage 完整时可恢复；storage-media loss、region loss 等能力由部署的 backup/restore、复制策略和明确的 RPO/RTO 决定。超出已声明 envelope 的故障必须如实报告，不能承诺“自动恢复”。


---

# 11. Project Execution Environment

## 11.1 Workspace 与 Environment 分离

Workspace 是 Responsibility Space；Project Environment 是真实世界载体。

Project Environment 可以包含：

- filesystem / repository；
- Git；
- database；
- artifact store；
- compute / GPU；
- external services；
- credentials。

```text
Workspace != Directory
```

## 11.2 Environment View

```text
Responsibility
→ Resource Boundary
→ Workspace Environment View
→ Work Constraints
→ Execution Sandbox
```

Workspace 获得责任相关的 Environment View，Execution 再基于 View 和当前约束构造技术 Sandbox。

## 11.3 Git / Worktree

Git/worktree 只是 coding 场景的隔离策略，不是 Workspace identity 或 Arbor state source。

支持：

- Shared Repository Mode；
- Isolated Worktree Mode。

Child 创建不自动复制仓库；只有获得正式写责任、并发隔离确有价值时才需要独立 working environment。

## 11.4 Integration

Child 对局部正确性负责；Parent 对组合正确性负责。Coding 场景下 merge / rebase / integration verification 属于 Parent integration，而不是 Parent 越过 Child 直接修改其责任范围。

## 11.5 External Change Detection

用户/外部系统可能绕过 Arbor 修改真实 Environment。系统应将重要变化映射为 Resource Change，并执行：

```text
EnvironmentChanged
→ Impact Analysis
→ relevant Workspace update
→ Context update / new Work / Verification invalidation
```

Verification verdict 必须绑定具体 Artifact / Environment Version。

### 11.6 First-release process execution mode (accepted Native boundary)

The first release has one closed, startup-loaded process mode:

```text
Disabled | NativeOsSupportedOnly
```

Missing, unreadable, malformed, unknown-version, or contradictory setting
resolves to `Disabled`. The mode is immutable during a daemon lifetime; a
change takes effect only after controlled restart and fresh composition and
qualification. In Disabled mode, shell is absent from the model-facing tool
catalog and P4 independently rejects any process-capable action before spawn,
including stale/replayed actions. The existing same-Execution blocked or
unavailable path remains visible for already durable actions. Bounded
in-process Read/List/Patch are unaffected.

NativeOsSupportedOnly is available only for the exact fully qualified
provider/version/capability revision/OS build/profile/network tuple and its
matching trust and evidence. The initial Windows candidate is
`windows-restricted-appcontainer-job`, `ReadOnly × Disabled`; this is not a
claim for WorkspaceWrite, Restricted, or Enabled. Missing or invalid Native
materials mean unavailable and no spawn. There is no TrustedLocal, FullAccess,
alternate provider, or weaker-enforcement fallback in this first-release
shell path. Human approval remains independent and cannot enable process mode
or widen sandbox policy.

Rollback stops new process admissions, settles or Stops active trees through
existing interruption semantics, switches the mode to Disabled, and restarts
the daemon. Monotone trust/authority high-water state and signed evidence are
preserved; returning to Native requires a fresh current snapshot and every
qualification gate. The mode itself adds no database mode state or authority
source. The accepted durable no-effect V2 supplement's only schema change is
the P40 Denied-code guard migration specified in DID v1.65.

---

# 12. Projection 与 UI

## 12.1 Responsibility Tree 是主视图

用户全局默认看到：

- Workspace Name；
- Responsibility summary；
- Current Work；
- key Dependency；
- Verification summary；
- Usage summary；
- subtree Attention。

树回答“谁负责谁”，Dependency View 回答“谁需要谁”，Transcript 用于按需检查实际执行。

```text
Tree for governance;
graph for dependency;
transcript for inspection.
```

## 12.2 Status 是 Projection，不是领域状态

UI 可根据事实投影：正在执行、等待、可执行但未 admission、当前无事等标签，不反向要求 Domain 增加复杂 enum。

## 12.3 Attention

用户真正需要的是 Attention，而不是所有活动。

最少三级：

- Normal；
- Attention；
- Action Required。

深层 Attention 向上冒泡为 subtree summary，但不复制底层上下文。

Work-bound Runtime Safety Envelope、ReconciliationEscalated、AssignWork binding
failure 与 Deliver replay failure 的 active Attention 仅适用于来源 Execution
绑定的 Work revision 仍等于 canonical Work revision。查询在同一 read snapshot
校验来源 Execution、Work Episode 与当前 Work；Steer 推进 revision 后，旧 revision
的 Attention 离开 active set 和 subtree summary，但 settlement 与 P9 fact/event
仍留在审计时间线。Attention 投影及其 ACK 不是 readmission gate（DID §8.18A.1）。

典型 Action Required：

- human-required approval；
- unreconcilable side effect；
- Root-level Responsibility conflict；
- 系统无法在现有 Authority 下继续。

## 12.4 Workspace Detail

下钻 Workspace 后优先展示：

1. Responsibility / Boundary；
2. Current / Pending Work；
3. Current Execution summary；
4. Dependencies / Communication / Governance items；
5. Verification Mission / Verdict / Evidence；
6. Decisions / Memory / Artifact / Audit Timeline。

Transcript 作为按需调试视图，不作为 Workspace 首页。

**Work Detail** 是单独的只读检查面，使用精确的 Project / Workspace / Work
身份读取 canonical Work。它展示 `Open`、`Completed` 或 `Cancelled` 的规范生命周期、
Work 目标与 revision；只有同一 Work/revision 的 canonical Acceptance 及其精确绑定的
已结论 PASS Verification 才能作为 accepted result 展示。Acceptance 本身不代表
Work 已 Completed；accepted-but-open 仍显示为 `Open`。Work Detail 不改变
Workspace Detail 的 Current/Pending Work，也不改变 Current Work view。

Work Detail 及相关的 Verification / Inbox 展示应能识别当前 contract revision、
其完整快照是否可用，以及旧 Verification/Acceptance 绑定的 revision；不可证明
的 legacy 历史必须明确不可用。具体查询路由和 DTO 由 P10/P13/P14 owning contracts
确定，不从 Session 或事件推测历史 contract。

不存在的 Work 与不属于请求 project/workspace 的 Work 返回同一 typed
NotFound/404，不泄漏目标是否存在或其任何 Work、Acceptance、Verification 内容。

## 12.5 User actions

UI 明确区分：

```text
Query | Steer | Stop | Governance Change
```

不使用一个模糊“给 Agent 发消息”入口承载所有控制语义。

---

# 13. Runtime Component Architecture

Arbor 采用：

```text
Stable Domain Core
+
Deterministic Runtimes
+
One Generic Agent Runtime
```

## 13.1 Domain Core

定义：

- Project；
- Workspace；
- Responsibility；
- Work；
- Dependency；
- Deliverable；
- Execution；
- Verification；
- Permission / Constraint；
- 核心 invariant。

不调用 LLM、不执行 Tool、不实现 Scheduler。

## 13.2 Workspace Runtime

负责：

- Create Child；
- Responsibility / Boundary；
- Work lifecycle；
- Parent / Child governance；
- Inbox / Effective Facts；
- Reclaim / Change Responsibility。

## 13.3 Agent Runtime

所有 Responsibility-bound 与 Execution-bound Agent 共用：

- Agent identity / binding；
- Context Construction；
- Model → Action → Observation loop；
- Tool / Organizational Intent；
- Completion Claim；
- Query / Report / Decision Request。
- safe-boundary input drain 与 Steer/Queue 区分；
- AgentStepContext capture；
- typed ToolCall/ToolResult continuation；
- 同一 pending logical step 内的 Compaction orchestration。

```text
One Agent Runtime; many controlled execution contexts.
```

## 13.4 Scheduler / Execution Runtime

负责 Runnable、Admission、one-active-execution、Lease、Fencing、Wake-up、fairness 和 worker coordination。

## 13.5 Communication Runtime

负责 Assign / Query / Report / Deliver / Dependency / Governance command 的可靠路由、Admission、Promotion、Inbox、Correlation 和 Causation；与 Application/Session persistence 共同完成 source-key input promotion。

## 13.6 Tool Runtime

负责 Resource Resolution、Authority、Permission、Admission、Sandbox、Side-effect execution、Settlement 和 Recovery。

## 13.7 Provider Runtime

负责 Model Catalog / Resolution、Provider Adapter、Auth、Streaming、Retry、Timeout、Cancellation、Canonical Provider Event 与 Usage Telemetry；同时拥有 Inference/Summary/ProviderNative operation lowering、usage/overflow evidence 与 opaque checkpoint binding。

## 13.8 Verification Runtime

负责构造 Verification Mission、创建 Execution-bound Verifier、配置独立 Context / Tool、收集 Evidence、管理 Verification sub-execution 并产出 PASS / FAIL / UNKNOWN。

底层推理仍调用通用 Agent Runtime。

## 13.9 Persistence / Projection Runtime

Persistence 保存 Canonical State、Transactions、Event Journal、Artifact metadata、完整 Session Timeline、Execution、Lease 与 History。Projection/Context Projector 不删除或反向修改 Timeline。

Projection 消费 State + Events，生成 Agent Tree、Overview、Dependency View、Transcript、Usage、Search、Workspace Summary 和 Attention。

## 13.10 组件关系

```text
                         User / UI
                            │
                            ▼
                     Projection Layer
                            │
                      Commands / Query
                            │
                            ▼
┌──────────────────────────────────────────────────┐
│                 Workspace Runtime                │
│ Responsibility / Work / Parent-Child / Inbox    │
└──────────────┬───────────────────────┬───────────┘
               │                       │
               ▼                       ▼
      Communication Runtime          Scheduler
               │                       │
               │                       ▼
               │                Execution Runtime
               │                       │
               └──────────────→ Agent Runtime
                                       │
                         ┌─────────────┼─────────────┐
                         ▼             ▼             ▼
                  Provider Runtime  Tool Runtime  Verification Runtime
                                                    │
                                                    └→ Agent Runtime
                                                       (Verifier)

All runtimes depend on:
Domain Core + Persistence/Event Journal
```

组件约束：

- Agent Runtime 不直接修改 Workspace Tree；
- Agent Runtime 不绕过 Tool Runtime 产生外部副作用；
- Scheduler 不解析长文本决定业务语义；
- Provider Runtime 不决定 Work 是否完成；
- Verification Runtime 不修改 Producer 正式结果；
- UI 只发 Command，不直接写数据库。

---

# 14. 系统不变量（System Invariants）

以下不变量属于 Arbor v1.1 的系统级冻结约束。

1. 一个 Project 默认只有一个 Root Workspace。
2. 每个非 Root Workspace 有且只有一个 Parent。
3. Main Agent 只是 Root Workspace 的 Responsibility-bound Agent，不是特殊 Agent 类型。
4. 一个 Workspace 正常情况下只有一个 Responsibility-bound 主 Agent。
5. Responsibility Tree 与 Dependency Graph 分离。
6. Workspace Parent 创建后不作为日常操作改变。
7. Child 不能自行修改自己的 Parent。
8. Parent 只能日常治理 Direct Children；Observability 可以覆盖整个 subtree。
9. Sibling 没有相互治理权。
10. 正式 writable responsibility/resource 原则上只有一个 Owner。
11. Parent governance authority 不等于 Child execution/write ownership。
12. 每个 committed state 必须满足 ResourceOwnership ⊆ ResourceBoundary，且 ResourceBoundary 明确基于当前 Responsibility revision；语义耦合的 Responsibility/Boundary/Ownership 变化必须原子提交，不能通过临时权限或危险中间状态改变长期责任。
13. Child delegation 不得放大 ancestor 没有的治理权。
14. 临时 Permission Grant 默认不可继续递归委托。
15. 一个 Workspace 同时最多存在一个有效主 Execution。
16. Execution identity 与 Worker identity 分离；Worker ownership 使用 Lease + Fencing。
17. Work 可以跨多次 Execution 持续存在。
18. 一个 Workspace 同时最多一个 Current Work；其余为 Pending Work。
19. Turn End 不等于 Execution End；Execution End 不等于 Work End。
20. No Runnable Work → No Model Call。
21. Message arrival 不等于 execution preemption。
22. Completion Claim 不等于 Work Completed。
23. Self-check、Formal Verification、Parent Acceptance 三者分离。
24. Verification PASS 不等于 Parent 一定有足够信息完成上层 Work。
25. Verifier 默认不修改 Producer 正式结果。
26. Verification verdict 必须绑定 Evidence 和特定 Artifact/Environment Version。
27. UNKNOWN 是一等 Verification 结果。
28. Session 不是领域 authority；必要时可重建。
29. Context 是 State/History/Knowledge 的投影，不是无限增长 Transcript。
30. Compaction 不承担保存领域真相。
31. Memory 属于 Workspace，不属于临时 Worker/Model instance。
32. Tool Visibility 不等于 Tool invocation authorization。
33. Permission 不得覆盖 Responsibility Ownership invariant。
34. External side effect 不与本地 DB 假装组成分布式 ACID。
35. Outcome Unknown 的 side effect 不盲目 replay。
36. Canonical state change 与对应 durable event 处于同一可靠提交边界。
37. Projection failure 不回滚已提交的 Domain transaction。
38. Scheduler / Projection / UI 不是事实源。
39. Runtime failure 不自动引起 Responsibility Tree 变化。
40. User Human Override 必须作为正式治理事实记录；跨层干预向治理祖先传播 Intervention Summary。
41. Responsibility-bound Agent 进入长期组织树；Execution-bound Agent 只进入临时 Execution Tree。
42. Dependency cycle + no runnable work 必须产生 Deadlock Attention，而不是永久静默等待。
43. Workspace 不等于 Folder、Git branch、Worktree 或 Sandbox。
44. Verification 不是纯 deterministic checks；checks 是 Agentic Verifier 的证据工具。
45. Usage / Cost 默认只观察，不默认形成执行 Budget hard limit。
46. Execution settlement 必须保留 technical outcome 与 semantic terminal result；`Yield`、`CompletionClaim`、Coordination completion 不得 durable 地混为同一不可区分结果。
47. Execution admission 固定 Session binding；Primary Session replacement 只影响未来 Execution。
48. Worker-originated canonical mutation 的 fencing validation 与 mutation 必须处于同一原子提交边界。
49. Deliverable 必须可追溯到 source Work revision；Acceptance 必须绑定 target Work revision + Verification。
50. Write ownership 以 canonical backing resource 的 overlap 为准，不以未解析的语法地址是否相同为准。
51. Workspace Parent immutable；跨父级责任重组通过 Successor/Lineage + Retirement 完成，不移动既有 Workspace Identity。
52. Retired Workspace 是 terminal，不能拥有 Active Child、Open Work、Active Main Execution 或 active write ownership。
53. Open Work 因外部条件暂停时必须有 durable WaitSpec；等待期间禁止模型轮询，Wait 注册必须防 lost wake-up。
54. Stop/Critical Steer 提交后禁止该 Execution 开始新的 effectful action；未解决副作用必须 Reconcile 或使 Execution 进入 OutcomeUnknown。
55. Dependency 除 Satisfied 外还可终结为 Withdrawn 或 Unfulfillable；不能让已知不可能满足的依赖静默永久等待。
56. Effectful Model decision 必须绑定 ControlBasis；关键控制 revision 已变化时旧决策不得执行。
57. 一次性高风险 Approval 必须绑定 exact normalized intent 与 Runtime-owned action/invocation identity，并在 fenced claim 中原子消费；参数/资源/控制基准变化后不得复用旧批准。
58. Runtime Safety Envelope 与用户 Cost Budget 分离；前者始终存在但不得自行 Cancel Work。
59. CompleteWork/CancelWork 若结束 Current Work，必须在同一事务清除 currentWorkId。
60. Durability guarantee 以声明的 failure envelope、backup 与 RPO/RTO 为准，不由具体数据库名称隐式推出。
61. Durable Session Timeline 与 active model window 分离；Compaction/截断只改变后者。
62. 每个模型 ToolResult 必须稳定关联一个 ToolCall；不得产生无 callRef 的新结果。
63. 同一 InboxEntry 最多一次提升为目标 Session Input；promotion 与 consumed 原子收敛。
64. Steer 与 Queue 使用不同 safe-boundary 语义；普通未消费 Inbox 不得每轮重复注入。
65. NeedsCompaction 不直接 settle Execution；完成 checkpoint 后继续同一 pending logical step。
66. Provider-native checkpoint 只在兼容 ResolvedModelBinding 下使用；不兼容时 portable rebuild。
67. Permission/Authority 不从 Session、summary、checkpoint、Tool text 或模型声明恢复。
68. Provider overflow recovery 有界；任何已产生 durable assistant/tool effect 的 logical step 不得通过全步 replay 恢复。
69. HumanMessage 是不可变用户事实；回复调度、attempt、retry 与 attention 由独立 ConversationResponseJob 拥有。
70. 一个 ConversationResponseJob 同时最多一个 Running attempt，且最多提交一个 authoritative Assistant response。
71. Provider transport retry、Agent output repair、Conversation execution retry 是三个独立有界预算；任何一层不得隐式创建或重置另一层预算。
72. Failed/OutcomeUnknown 不自动等于重新排队；只有明确 classified transient failure 可进入带 durable nextEligibleAt 的 RetryScheduled。
73. 任何 Provider inference request 只能包含 causally closed ToolCall/ToolResult 或 ControlResult pair；dangling/contradictory frontier 必须先 reconcile 或进入 Attention。
74. Approval、reconciliation、compaction 与可恢复 interruption 属于同一 run 的 pause/resume，不得伪装成新 HumanMessage 或新 Conversation attempt。
75. Model-visible tool surface 必须由 Execution purpose、exact registration readiness、capability 与当前 control facts 解析；静态 catalog 或布尔开关不是最终资格判定。
76. 同一确定性 failure fingerprint 或 deployment systemic failure 达到 policy 阈值后必须停止 Provider bytes 并形成 durable Attention/circuit state。
77. ApprovalRequired 是同一 run 的 durable pause，不是 P4 terminal Denied；首写 TTL 不因重放延长，批准后只允许绑定的 ToolInvocation 通过 fenced claim 消费。
78. `MayHaveStarted` 的外部 reality 只能由绑定确切 attempt/profile/effect identity 的证据建立；`StillUnknown` 不授权重放，`Occurred` 必须可重建 canonical 结果，且 terminal reconciliation settlement 必须指向同 invocation/attempt 的不可变 fact。
79. Stop 禁止新的 effect-attempt admission，但当前完整且未过期 Worker lease 下的已知事实、settlement 与 escalation 必须能够落账；旧 generation 不得提交。
80. P4 evidence-bearing terminal settlement 与首次返回的 bounded `CanonicalToolObservation` 必须原子、不可变配对；有效 lease 下重入只回放该事实或 fail closed，不重做 Executor、不降级已知结果。P39 `ReconciledNoEffect` 必须与同 invocation/attempt 的 selected `NotOccurred` fact、P4 ArtifactRef 和精确 Observation 配对。无效 lease 不读/投影赢家证据或写 replay-evidence Attention；DG03 `Denied/NotAdmitted` 保持封闭原因码投影且豁免 P40 evidence fields。
81. Work-bound RuntimeSafetyStop settlement、封闭 P9 recovery-blocking source，或 `OutcomeUnknown(ReconciliationRequired(nonempty refs))` 必须阻止同一 `(WorkId, WorkRevision)` 的新 Work Execution admission；只有获授权的 revision-advancing Steer 解除旧 revision 的 hold，且不得通过 Attention 投影/ACK 解析。

---

# 15. S1–S4 架构审计结论

## 15.1 S1 正常推进

已覆盖：

- 用户与 Main Agent 高层讨论；
- 第一层责任划分；
- Responsibility Formation；
- Child Workspace 创建；
- Runnable 调度；
- Agent Loop；
- Context / Memory；
- Agentic Verification；
- Parent Acceptance；
- Integration / Deliver upward；
- Root milestone 与 User Acceptance 分离。

无结构性断链。

## 15.2 S2 用户监督与纠错

已覆盖：

- Responsibility Tree；
- subtree Attention；
- Workspace Detail；
- Query / Steer / Stop / Governance Change；
- Human Override；
- Intervention Summary 向治理祖先传播；
- 人类可分别给出只改变方法的 DirectionGuidance，或显式提交完整
  ContractAmendment；普通文字与旧 `scope="Constraint"` 不隐式更改 canonical
  VerificationMission；
- Normal/Critical 的 Work contract、CAS、revision history 和 Verification 语义相同；
  Critical 仅追加既有 exact Stop/quiescence 行为；
- 干预后 Agent 恢复自治；旧 revision Verification 不应用于新 Work revision。

无结构性断链。

## 15.3 S3 Agent 协作与异常

已覆盖：

- Parent / Child；
- Sibling Query / Dependency；
- Deliverable satisfaction；
- Permission / Responsibility conflict；
- Decision Request；
- Verification FAIL → 原 Producer 返工；
- repeated failure → Parent intervention / Reclaim；
- Dependency Deadlock Detection。

无结构性断链。

## 15.4 S4 长期连续与恢复

已覆盖：

- Workspace 长期静止；
- 旧责任再次进入；
- Session / Context Epoch；
- Worker Lease / Fencing；
- unsettled Tool Intent；
- Reality reconciliation；
- model/provider change；
- external Environment change；
- 局部恢复；
- Verification Execution 恢复。

无结构性断链。

## 15.5 审计补丁

系统设计最终额外冻结八条：

- **A1**：Root 普通内部 Work 由 Main Agent在 Verification 后接受；Project milestone 才要求 User Acceptance。
- **A2**：User 跨层 Human Override 向相关治理祖先传播 Intervention Summary。
- **A3**：Dependency Runtime 增加 cycle / deadlock detection。
- **A4**：长期 Responsibility Tree 与临时 Execution-bound Agent Tree 明确分离。
- **A5**：Execution settlement durable 保留 semantic terminal result，避免正常结束语义在 crash recovery 中丢失。
- **A6**：Execution admission 固定 Session binding；Primary Session replacement 不改变 active episode。
- **A7**：Worker-originated canonical mutation 的 fencing check 与 mutation 原子化。
- **A8**：Deliverable/Acceptance 增加 Work revision binding；write ownership 按 canonical backing resource 判断 overlap。

---

# 16. 下一阶段：详细实现设计

System Design v1.1 冻结后，下一阶段不再继续新增顶层概念，而应依次产出：

```text
System Design Specification
        ↓
Domain ADT / Entity / Value Object
        ↓
Command / Event / Service API
        ↓
Persistence Schema
        ↓
Module / Package Boundary
        ↓
Runtime Interfaces
        ↓
Development Phases
        ↓
Implementation
```

建议详细设计优先顺序：

1. Domain ADT 与不变量；
2. Command / Event 模型；
3. Workspace / Work / Execution API；
4. Transaction 与 Persistence Schema；
5. Scheduler / Lease / Fencing；
6. Agent Runtime Port；
7. Provider Runtime / Tool Runtime Port；
8. Verification Runtime；
9. Projection / UI Read Model；
10. 实施阶段与自举验证计划。

**System Design v1.1 到此冻结。**

## Governance addendum — Native OS Sandbox (v1.20)

The accepted Native OS Sandbox contract separates logical Workspace mounting
from operating-system process isolation. A Git Worktree or SandboxHandle is
not itself a security boundary. Untrusted shell/script/build/test/package-
manager code and its full descendant process tree require the neutral
execution-scoped `SandboxProcessPort`; executors may not spawn directly.
In-process Read/List/Patch remain bounded by logical mount/target rules and
are not claimed as OS isolation. Only the fixed, registered P39 host-probe
allowlist is outside the ordinary executor spawn path.

The provider enforces the selected profile, exact admitted filesystem mounts,
process-tree lifecycle, network, environment and resource limits. The
profiles are `ReadOnly`, `WorkspaceWrite` and explicit `FullAccess`;
`FullAccess` is never an automatic fallback. Network modes are
`Disabled`, `Restricted`, and `Enabled`; Restricted/Enabled require exact
human authority and enforce DNS/IP/redirect/bypass boundaries. If a required
capability is unavailable or unverifiable, no process starts and the same
Execution remains blocked and human-visible. A weaker TrustedLocal path is
only an explicit, accurately disclosed choice.

The threat model treats model output, Workspace content, dependencies and
executable inputs as hostile; it protects host files, Arbor control data,
credentials, disallowed network and host resources. Kernel/provider compromise,
privileged administrator bypass, hardware side channels and deliberate
out-of-band host disclosure are excluded and must be documented. Approval
authorizes only the exact action and never widens sandbox policy; a sandbox
decision never supplies approval. Durable policy decisions bind the exact
Execution/Episode, monotone policy revision and CAPA-v2 human authority. A
distinct configured human operator issues only the exact Grant; immutable
provenance binds Grant, issuer and operator-config revision/digest. Recovery
never reconstructs authority or policy from model text, current defaults,
events or Worktree state. P1/P4/P5/P9/P10/P12/P13 own executable contracts.

## Accepted Native OS Sandbox V21 RecoveryBinding projection

For a pending process-capable invocation whose existing immutable P4
RecoveryBinding proof is missing, corrupt or mismatched, P9 classifies the
condition read-only from the durable invocation and binding rows. It writes
no ToolObservationReplay fact, event or marker and does not acquire/renew a
lease, invoke P4, dispatch a Provider, or admit an effect. The Action remains
Pending and the AgentLoopStep remains ActionsInProgress. P10 derives the
ActionRequired SandboxRecoveryBindingFailure Attention directly from those
rows; this is a non-persisted projection, not a reuse of P40 facts. It has the
fixed safe summary and immutable occurredAt from tool_invocations.intent_at.
Missing/invalid timestamps or malformed non-NULL binding hashes fail closed
through the existing corruption path and produce no derived Attention.
Binding SHA identity uses JSON null for SQL NULL and the exact stored
lowercase 64-hex text when syntactically valid, even if its content hash does
not match. The binding is immutable in v1; only invocation terminality or
Execution Stop clears the derived Attention. Existing policy-required
interruption and provider-unavailable fact behavior are unchanged.


## Accepted full-chain Native OS Sandbox system contract (V1–V21)

A process-capable action executes only under a committed, exact
Execution/Episode policy. For the ordinary qualified Linux Workspace path,
that policy is derived from the system-initialized Workspace baseline; an
explicit human-selected policy is required only for a capability/boundary
change, weaker isolation or another explicitly governed override. Approval
and sandbox policy remain independent.
ReadOnly/WorkspaceWrite are OS-enforced candidates; FullAccess is only the
explicit human pair TrustedLocal+FullAccess/Unconfined and is never fallback
or advertised as isolation. Policy binds exact canonical episode revision,
Workspace/resource boundary, original targets/mount access, provider/operator
authority basis and monotone policy revision. It does not depend on ordinary
workspace content, dirty state, mtime or P11 EnvironmentRevision.

OS-enforced outbound networking is broker-only under the closed Disabled /
Restricted / Enabled HTTPS-origin policy. Local/private/reserved, loopback,
raw-IP, direct DNS/network, UDP and bypass routes are denied. Provider support
is an exact operator-qualified provider/version/capability/OS build/profile×
network-mode tuple with rule-set and evidence digest; unsupported controls
mean no spawn. Linux/macOS/Windows primitive sets and T3 qualification remain
exactly as owned by P4/P12; a Git worktree is not an OS boundary.

Before effect admission, policy absence/staleness parks the same verified
NotAdmitted invocation on the same active Execution via existing
HumanIntervention. RecoveryBindingV1 is immutable proof; no re-resolve/rebind,
new Step state, retry invocation or P40 fact is created. P9 materializes only
actual provider failures from a durable P4 no-effect observation, atomically
with the existing fact/queue/wake contract, and never re-probes on restart.
P10 derives NeedsDecision, provider-Unavailable and V21 binding-integrity
Attention from their distinct existing sources. V21 binding Attention is
read-only, sanitized, keyed by exact canonical binding hash/null identity and
uses immutable intent_at; corrupt identity/time fails closed through the
existing corruption path. No new persistence/migration is added; 0049/0050,
complete schema 50 and existing 0043/0044 prefix remain unchanged.

## Linux workspace networking V2 governance supplement

Accepted under `ACCEPT_LINUX_WORKSPACE_NETWORK_V2`; proposal SHA-256 `9801a907a540a7ea2ec5a68e2ac197105c4bf5a1b00191c3801e888dded59111`.

This supplement owns only the Linux V2 changes assigned to this document. For V2 it supersedes the conflicting first-release Windows-only, blanket loopback-denial, V1 broker and discovery clauses; V1/Windows/historical evidence retain their original meaning. It creates no Supported result, migration execution, preserved-database upgrade or release claim. Service registration, cross-command service reuse and preview still require their separate exact contract and acceptance; the full product goal is not reduced. DID 1.66 owns the closed technical definitions.

#### 2. 明确替换的旧要求

仅对新 Linux 执行规则使用下列合同；旧版本、Windows 和历史资格保持原义：

| 旧条款 | 新 Linux 合同 |
| --- | --- |
| 首发候选仅 Windows `ReadOnly × Disabled` | Linux 可对精确的 `WorkspaceWrite × Enabled`、`WorkspaceWrite × Restricted` 及所需只读组合独立资格；不得推导笛卡尔积 |
| 所有 loopback 均禁止 | 允许同工作区隔离网络空间内 TCP；宿主、其他工作区、内网连接仍被隔离 |
| broker 解密并核对每个 TLS SNI/Host/HTTP 跳转 | 标准 CONNECT；客户端端到端验证 TLS，broker 授权并固定每条出站连接的目标地址 |
| 每条连接必须取得独立的 NoDns64/Pref64 资格 | 新通道只拨数值 IPv4；检查完整 A/AAAA 答案及特殊地址，但不拨 AAAA，也不宣称证明网络不存在 DNS64 |
| broker 识别全部 DoH/加密隧道、正文与业务副作用 | 不作这种保证；出站连接不产生对其他工作区或宿主的直接路由，动作权限和副作用恢复仍由原 Tool Runtime 处理 |

IPv4 出站是该版本可验证的实现范围，不是把 IPv6-only 主机假报为支持。
在只有 IPv6 出站的主机上明确不可用；未来支持须使用不同规则与独立证据。
本包不要求负责人选择网络库、内部 ID 或资格术语。

#### 3. 执行和通信边界

- 复用 bubblewrap 的 user/mount/PID/IPC/UTS/network namespaces，以及 systemd
  用户 cgroup 的进程树、内存、CPU、进程数、超时和停止管理。工具链只读；项目
  资源继续来自现有精确 admission/ownership。所有工具使用一致的工作区资源边界。
- 不把整个 HOME、Arbor 数据、主机网络、任意宿主 Unix socket 或模型密钥挂入工作区。
  主机工具环境只按既有名称 allowlist 投影。专用代理通过显式私有 IPC 接入；
  helper 及其固定启动配置属于受信产物，项目不能替换它们。
- 隔离必须覆盖共享挂载中的 pathname socket 及 namespace/进程逃逸路径；不能只
  测 abstract socket 或把只读挂载等同于禁止 socket 连接。可复用成熟 seccomp
  组件限制未授权 socket/namespace 操作；是否采用其他等效控制由工程和证据决定。
  缺少有效控制时不得签发 Supported。
- 工作区运行载体是工程对象，不新增 Agent 或组织实体，不代替 Work/Session。
  载体必须精确绑定 Workspace 和当前资源/策略身份；权限缩窄或停止时按既有
  quiescence 结束失效进程，不能让旧环境继续访问过期挂载。
- 同一工作区的后续命令与服务复用、预览入口是独立必验项。浏览器预览只映射明确
  登记的工作区服务，不透传 Arbor 控制凭据；HTTP 和 WebSocket 指向相同工作区。
  本包不凭网络通道新增永久端口或隐式服务。服务登记/预览的独立合同尚未闭合，
  必须另行闭合后实现；这不阻止本包精确限定的联网命令实现，也不减少总交付目标。

#### 4. 公网通道的精确语义

通道只接受规范 `CONNECT <lowercase-IDNA-DNS-name>:443`，拒绝 IP literal、
userinfo、非规范域名及其他端口。Restricted 检查现有精确 HTTPS origin 清单；
Enabled 允许公共目标；Disabled 不启动外部通道，但同工作区内部 TCP 不因此失效。
Restricted 限制的是代理请求的 CONNECT 目标；不检查加密 TLS 内部的 SNI/Host，
不承诺阻止公共服务器的域名前置或应用层转发。这是相较旧严格域名合同的明确取舍。

受信侧每条连接重新查询全部 A/AAAA；任一答案命中既有冻结特殊地址 deny-set 时
整体拒绝，IPv4-mapped IPv6 先归一化。只选择已验证的 A 记录，以数值 IPv4 拨号，
不让系统重新解析目标，不连接 AAAA、不复用旧已解析路线。没有可用 A、DNS 错误、
地址被拒绝或通道失效均产生可读失败。

HTTP CONNECT 由标准 Node HTTP/net/stream 实现；TLS 字节原样转发，客户端使用
自己的普通受信根验证目标。Arbor 不生成 CA、不关闭证书验证、不声称检查了加密
HTTP 的 Host/方法/正文。HTTPS 跳转由客户端处理，每条新 CONNECT 重新授权；
它不是 broker 内的五跳下载器，也不声明限制了所有客户端的重定向总次数。
未来内置 fetch 的逐跳、大小、来源与取消由其独立工具合同负责。

保留有限建连期限、空闲期限、取消、背压和有界资源使用；停止等待通道及进程树
清理确认。网络可达不等于发布/部署获准，执行审批不自动扩大后续工具能力。


## 2026-11-16 Workspace permission continuity supplement

Product authorization: the user explicitly accepted persistent Workspace
permissions across tasks/restarts and explicit direct-Parent distribution within
its existing ceiling. Decision:
`docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`.
Engineering landing package: `docs/proposals/2026-11-16-workspace-permission-continuity.md`;
SHA-256 `d0049ca9e8e4e1c9246813be633b381b2458040741fdb58497d8c0a29ad6ac5f`. Product acceptance is not implementation or release qualification.

This supplement owns the distinction between persistent Workspace authorization
and exact transient Execution bindings. Workspace permission survives task and
process lifecycles; it never expands ResourceBoundary, ownership or a sensitive
action approval. Effective delegated Child capability is the intersection of the
explicit allocation, current Parent ceiling and Child's current boundary/policy.
Revoked/expired/invalid upstream authority cannot keep authorizing a Child. No
sibling authority or implicit directory sharing follows from delegation.

For target Native sandbox behavior, Workspace governance replaces the distinct
human issuer/subject exception below; host bundles remain execution-mechanism
trust only. Runtime still validates the current exact Project/Workspace/Execution/
Episode, resource and provider facts. Historical grants/receipts are preserved,
not silently converted into Workspace policy authority. Implementation remains
open until that complete chain is qualified.

## 2026-11-20 Workspace default execution capability supplement

Accepted under `ACCEPT_WORKSPACE_DEFAULT_EXECUTION_CAPABILITY`; fixed proposal
`docs/proposals/2026-11-20-workspace-default-execution-capability.md`, SHA-256
`8503d5c2663d3098171c57646b78a8408d5f1a28dc7f3cf3a37f2181fddaed66`.

The Workspace is the default capability subject for ordinary Linux coding
execution. Once the exact isolated provider tuple has been installed and
qualified, Project/Workspace initialization creates a durable baseline
execution fact for the current Workspace: `WorkspaceWrite` over its admitted
resources with controlled public network access. The fact is initialized by
the system as part of Workspace admission; it is not a synthetic human
PermissionGrant and does not require a second HumanPrincipal.

The baseline fact is persistent across Work, Execution and daemon restart, but
its capability ceiling is always the current Project/Workspace
ResourceBoundary, ownership and policy revision. Runtime still creates and
checks an exact Execution/Episode policy binding before effect admission, and
must fail closed on provider drift, boundary change, revocation or missing
qualification. It never grants cross-Workspace access, host access,
FullAccess, TrustedLocal or sensitive-action approval.

Initialization must fail visibly before an executable Work is admitted when the
qualified isolated tuple is unavailable. A Work blocked only by the missing
initial baseline becomes retryable after initialization; the retry preserves
the original Work and blocker history and creates a new Execution identity.

For the qualified Linux single-user release, startup selects
`NativeOsSupportedOnly` by default. `Disabled` is retained for explicit user
stop, rollback and unavailable-environment handling. The earlier Windows
`ReadOnly × Disabled` candidate and its default remain historical and are not
the Linux release default.


## 2026-11-16 Durable Workspace sandbox authorization storage supplement

Engineering landing of the already accepted Workspace permission lifetime and
bounded Parent allocation decisions; package
`docs/proposals/2026-11-16-workspace-sandbox-authorization-storage.md`,
SHA-256 `3beeec1c67f3b4013431f9971d5dee562294a218a9a00032c62e77de9129d21c`. Runtime integration and installed qualification remain open.

WorkspaceSandboxAuthorization is an immutable, versioned Workspace fact distinct
from target Work/Execution lifetimes and exact per-execution process policies.
Its current Granted head binds boundary/policy revisions and explicit OS-enforced
profile/provider/network choices. Revocation/replacement creates a new head; no
older-head fallback is permitted. A Parent origin pins the exact current Parent
authorization revision and the direct edge; all live upstream ceilings intersect
with the Child choice and its own resources. The originating Parent Execution
is audit provenance, not the allocation lifetime.


## 2026-11-16 supplement: Workspace authorization commands and human revocation

Product authority: explicit project-owner answers on persistent Workspace
authorization, bounded direct-Parent allocation and user-only reversal of
human revocation. Engineering landing package: `docs/proposals/2026-11-16-workspace-authorization-commands-and-revocation.md`; SHA-256
`07e2552d26ff41a1b23df398260cda6752c81f4fe0fe5f275eda54f291e65e7c`.

Human revocation at the target Workspace persists until a new explicit human
authorization. Parent authority within its own ceiling does not override a
Child's current human Revoked head. Existing valid allocations still depend on
the complete current source chain; originating Parent Execution lifetime is
only provenance after the allocation commits. No capability allocation admits a
resource or defeats an exact sensitive-action approval. This supplements the
accepted Workspace continuity semantics without adding human identities.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

#### 1. 提案目的、版本基线与严格职责边界

本提案将项目负责人最终确认的 `v1.0.0` 后端产品决策 `B1`–`B6`（闭合 `Q-001`–`Q-003`、`Q-005`、`Q-009`–`Q-015` 及 `KP-000`、`KP-002`、`KP-003`、`KP-005`、`KP-013`、`KP-014`、`KP-017`、`KP-018`、`KP-019`、`GAP-TOOL-01`），按 `GOVERNANCE.md` 精确落地到冻结设计链（`01-scenarios.md` v1.13、`02-system-design.md` v1.28、`03-detailed-implementation-design.md` v1.69）及其所属实现子合同。

本提案严格遵守以下边界：
- **前后端并行解耦**：不修改 `P13/**`、`P14/**` 与 `apps/web/**` 组件实现；`@arbor/api-contracts` 在保持既有前端类型与测试锚点兼容的前提下，以 `effect/Schema` 增量导出后端新契约。
- **不直接宣称实现或资格完成**：本提案仅授权并固定 `v1.0.0` 后端目标合同；实际代码实现、单元测试、架构检查与同 commit Linux 发布资格仍须逐项通过门禁验证。
- **历史提案与设计链对齐**：同步将 `docs/proposals/2026-11-15-linux-workspace-network-v2/manifest.json` 的治理状态从历史遗留的 `PREPARED_NOT_ACCEPTED` 对账为 `ACCEPTED_AND_APPLIED`（保留原 `9801a907...` 提案文件与全部历史 SHA-256 记录不变），消除设计文档引用与提案清单之间的状态矛盾。

#### 3. 系统语义与不变量增补（归属 02-system-design.md）

对系统领域语义、工具/权限流水线、运行边界与系统不变量作如下增量修订（本条对 Linux `v1.0.0` 作用域内的冲突旧条款构成精确增补，Windows 与历史证据保持原义）：

1. **Project 与 Work 的只读封存及替代/重绑语义（B1）**：
   - 新增 Work 封存标记 `SealedReadOnly`：当历史 Work 记录损坏、绑定关系不可证或缺失不可恢复关键载体时，领域层保持 fail-closed，禁止继续推进执行或产生外部副作用；仅允许发起 `CreateReplacementWork` 基于原目标与审计引用创建新 Work。
   - 无法证明初始资源来源（`LegacyUnknown`）的历史 Project 默认处于只读态，禁止自动恢复宿主机目录读写授权；仅当本地授权用户显式执行 `RebindProjectDirectory` 选择真实宿主机目录并生成新的资源绑定与审计修订后，后续新任务方可在新边界内运行，旧 Work 历史保持只读可审计。
   - 生产环境禁止使用 `/tmp/arbor-blobs` 或任何 `/tmp` 路径作为持久 Blob 或独立验证临时目录；所有持久状态与受控验证工作目录均锚定至单一上下文派生的 `${ARBOR_DATA_DIR}`。
2. **Linux Workspace Network V2 与预览网关语义（B2）**：
   - 正式签批 `2026-11-15` Network V2 原则并补充 `v1.0.0` 完整范围：同沙箱内允许 loopback TCP 与沙箱受控私有目录（私有 tmpfs `/tmp`、`/run` 等）内的路径型 `AF_UNIX` socket；共享只读挂载内的宿主机 `S_IFSOCK` 节点与外部抽象/路径 socket 继续被严格阻断。
   - 公网出站通道扩展支持 IPv4 与 IPv6（对 A/AAAA 全部答案执行特殊/私网地址 deny-set 校验后按已验证数值 IP 拨号）、公开软件源 HTTP `:80`、宿主受信 broker 接入上游 HTTP/HTTPS 代理，以及按 Project 显式配置的受控 HTTPS Git 凭据注入（限定域名与用途，不透传宿主机 `$HOME` 或 `~/.ssh`）。
   - 受控本机预览网关仅服务用户显式开启的当前 Workspace 内部端口，单向绑定至宿主机 `127.0.0.1` 上与 Arbor 控制面隔离的独立 Origin（严禁 `0.0.0.0`），转发 HTTP 与 HMR WebSocket 流量，不转发 Arbor 控制面认证凭据，并在任务停止、Workspace 撤权或守护进程退出时立即销毁。
   - 原始 Git SSH（`:22`）及按项目白名单访问宿主机/内网服务明确延后至 `v1.1`。
3. **双轴权限引擎、外发解耦与 `OutcomeUnknown` 不可变不变量（B5）**：
   - **轴 1（不可绕过的物理沙箱硬边界）**：合格 Linux 宿主默认 `NativeOsSupportedOnly` 与 Workspace 初始化 `WorkspaceWrite × Enabled`；`Disabled` 仅用于显式停用/回滚或环境不合格。单一运行时上下文（`ARBOR_DB`、`XDG_DATA_HOME`、`ARBOR_CONFIG`、`ARBOR_DATA_DIR`）缺失或冲突时 fail-closed，禁止静默回退 `~/.local/share`；独立验证器在 `${ARBOR_DATA_DIR}/verification-runs` 执行带活跃 Child 排除项的分段快照拷贝且禁止吞没准备异常。
   - **轴 2（Workspace 3 档持久权限模式 `PermissionMode`）**：每个 Workspace 持久维护 `Plan | Ask | Bypass`（默认 `Ask`）。不变量：
     - `effectivePermissionMode <= parentEffectiveCeiling`；
     - 用户显式撤权锁持续生效，Parent 不得自行解除或重授；
     - `Ask` 模式下放行边界内文件增删改、只读联网与常规本地构建/测试命令，拦截向外写副作用命令进入人工审批并支持“本 Workspace 记住规则”；
     - `Bypass` 仅跳过沙箱内工具审批弹窗，**绝不**关闭 OS 沙箱、**绝不**跳过独立验证（Independent Verification）、**绝不**跳过 `AcceptWorkOutcome`；
     - `fetch`/`websearch` 读取权限与 `shell` 外发权限严格独立，禁止由域名读取自动推导 `shell` 外发免审。
   - **`OutcomeUnknown` 恢复底线**：自动退避重试仅限（a）模型 API 首包/流式瞬时网络错误或 `429`（未发生外部工具副作用前），以及（b）纯只读内置工具 `fetch`/`websearch` 超时。任何 `shell` 或非纯只读动作进入 `OutcomeUnknown` 时，无论处于 `Ask` 还是 `Bypass`，引擎**严禁**后台自动重放，必须持久化阻塞事实、发射 Attention 并等待人工经 `ResolveOutcomeUnknownAction` 显式处置。
4. **内置工具矩阵、原生 Provider 与发行边界（B3, B4, B6）**：
   - `v1.0.0` 工具面锁定为核心 10 本地工具 + `fetch` + `websearch`（未配置搜索 Key 时向模型隐藏），关闭未接通授权存储的动态自定义项目工具暴露，外部浏览器与 MCP 延后至 `v1.1`。
   - 生产构建闭包仅包含 4 个原生 Provider 适配器（`provider-openai`、`provider-openai-responses`、`provider-anthropic`、`provider-gemini`），严禁将 `provider-fake`、`provider-testecho`、`TrustedLocalProcessPortLive` 或 `"model-fake"` 编入生产装配；对外展示按 candidate commit 资格清单严格区分 `Verified` 与 `Experimental`。
   - 公开发行版本以 `v1.0.0` 为升级起点（不兼容未公开开发期旧库），后续版本自动执行一致性备份 + 迁移 + 失败无损回滚，默认零后台遥测与零后台自更新。
