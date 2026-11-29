# P4 — 03 Authority / Permission / Approval

**Authority:** DID v1.8 §7.6/§6A.7 and v1.39 EA-DG-01, G1/G2; SD v1.14 §8.1–§8.5.
**Status:** FROZEN; accepted AH7-DG-03 amendment (2026-10-10). Post-landing
consistency review pending.
**Accepted amendment:** `planning/proposals/AH7-approval-settlement-fixed-decision-draft.md`,
SHA-256 `E818CC208F6A3B233FEF213E54E02AA30A1E96D6147313870C75FDE38DC94CBE`.
Accepted EA-DG-01 Executable route amendment: fixed proposal SHA-256
`E4F1B2935E0397292049BB3FDB1AB5847B02443CCE1B55A9827F823C63F145EB`;
decision `planning/results/EA-DG-01-governance-acceptance.md`.

## 1. Boundary

P4 does **not** resolve PermissionGrant / Parent / User governance (G1). The
Authority Resolver stays deferred. P4 receives trusted facts and performs
deterministic exact-match plus capability-ceiling checks.

For the externally routed `ResolveControlApproval` command, strict payload
decoding follows the P4/P12 approval-decision contract (including the exact
`ApprovalId` and Approve/Reject decision fields) before the resolver and
Gateway. The codec cannot construct or accept any process-local
`AssignWorkCommandEvidence` or `AssignWorkControlAuthorizationEvidence`; this
section continues to own only the typed approval record and its atomic
consumption contract (DID §4.1B).

## 2. Trusted `InvocationAuthority` fact

```ts
interface InvocationAuthority {
  readonly principal: Principal;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly resourceSpaceIds: ReadonlyArray<string>;   // resolved regions
  readonly allowedCapabilities: ReadonlyArray<string>;
  readonly controlBasisDigest: string;
  readonly expiresAt: string;
  readonly delegationDepth: number;
}
```

Exact-match predicate (all conjuncts; any mismatch → `Denied`):

```text
authority.principal            == context.actor's authenticated principal
authority.workspaceId          == context.workspaceId
authority.executionId          == context.executionId
authority.toolName             == intent.toolName
authority.toolVersion          == intent.toolVersion
authority.resourceSpaceIds     ⊇ resolved regions of this intent
authority.allowedCapabilities  ⊇ definition.capabilityMetadata
authority.controlBasisDigest   == context.controlBasisDigest
authority.expiresAt            >  now
authority.delegationDepth      <= configured ceiling
```

- The fact is a trusted Application-boundary input; it is not derived from model
  output and never from `argumentsJson`.
- `Delegation must not amplify authority` (SD §8.4): the capability ceiling
  cannot widen across delegation.

## 3. Capability-ceiling check

P4 checks the tool's required capabilities against the fact's allowed set and
against `ResourceBoundary` (SD §8.2). P4 does not compute the ceiling from
policy; it validates the fact against the resolved tool/resource scope.

## 4. Exact-Intent Approval (G2)

```ts
interface InvocationApproval {
  readonly approvalId: string;
  readonly routeKind: "Executable";
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId;
  readonly principal: Principal;
  readonly logicalStepNo: number;
  readonly repairAttempt: number;
  readonly actionIndex: number;
  readonly logicalActionId: LogicalActionId;
  readonly callRef: string;
  readonly toolInvocationId: ToolInvocationId;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly sideEffectSemantics: SideEffectSemantics;
  readonly argumentsJson: string;
  readonly actionDigest: string;          // normalized action + params digest
  readonly targetResourceSpaceIds: ReadonlyArray<string>;
  readonly controlBasisDigest: string;
  readonly expiresAt: string;
  readonly state: "Pending" | "Approved" | "Rejected" | "Consumed" | "Expired" | "Cancelled";
  readonly revision: number;
  readonly requestedAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: Principal | null;
  readonly decisionReason: string | null;
  readonly cancelledAt: string | null;
  readonly cancelledBy: Principal | null;
  readonly cancellationReason: string | null;
  readonly consumedAt: string | null;
  readonly consumedBy: ToolInvocationId | null;
}
```

The immutable binding and lookup key are distinct from the row's mutable
lifecycle fields:

```ts
type ExecutableApprovalKey = Pick<InvocationApproval,
  "projectId" | "executionId" | "logicalStepNo" | "repairAttempt" |
  "actionIndex" | "logicalActionId" | "callRef" | "toolInvocationId">;

type ExecutableApprovalBinding = Pick<InvocationApproval,
  "routeKind" | "projectId" | "workspaceId" | "executionId" |
  "principal" | "logicalStepNo" | "repairAttempt" | "actionIndex" |
  "logicalActionId" | "callRef" | "toolInvocationId" | "toolName" |
  "toolVersion" | "sideEffectSemantics" | "argumentsJson" | "actionDigest" |
  "targetResourceSpaceIds" | "controlBasisDigest">;
```

`approvalId` is Runtime-generated from the exact action key. `expiresAt` is
first-commit TTL metadata; state, revision, human-decision fields,
cancellation provenance and consumption fields are lifecycle data and are not
part of the immutable binding.

- An approval is valid only if tool/version, `actionDigest`, target resources,
  `controlBasisDigest`, route, project/workspace/execution, subject, Step,
  LogicalActionId, callRef and `ToolInvocationId` all match the actual
  invocation and it is unexpired. `expiresAt`, revision, state and decision
  provenance are mutable lifecycle facts, not action-binding fields.
- The P4 `ApprovalRequired` handoff is returned for a new call with no record
  or the exact still-Pending request. It is nonterminal: P4 persists no
  ToolInvocation intent/settlement and does not write a new
  `Denied(ApprovalRequired)`. The Application composes P3 identity, P12
  approval fact, ActionApproval storage, P6 Inbox admission and the durable
  pause/wake facts.
- A resumed call carries Runtime-sourced `approvalId` and the exact Approved
  row revision. P4 accepts only `routeKind='Executable'`, `state='Approved'`,
  and that revision before matching the full immutable binding.
- Matching occurs before Resource Admission. After all pre-effect checks pass,
  an approval-required call persists its exact `ToolInvocation` intent and sets
  `consumedBy` to its `ToolInvocationId` in the **same fenced claim
  transaction**. The Worker fence and `stop_requested_at IS NULL` predicate
  are checked in that transaction. Intent and approval consumption either both
  commit or neither does.
- Approval consumption is not in the later terminal ToolInvocation settlement
  transaction. No database transaction spans the external effect. Once
  consumed, the approval is permanently bound to that invocation and is never
  released, refunded or transferred, including after interruption, revocation
  or an unknown effect result.
- Re-entry requires the same exact Execution, ToolInvocation and immutable
  intent. It re-resolves current authority, resources and ControlBasis before
  any further effect. An approval is consent to an exact action, not a
  PermissionGrant and never bypasses a changed or revoked authority basis.
- A binding mismatch, changed ControlBasis/resource set or expiry cannot update
  an existing request. The same invocation receives its typed no-effect
  denial/expiry result; if policy allows another attempt, it requires a new
  LogicalAction/ToolInvocation identity and a new approval request.
- A different candidate `expiresAt` during a first-issuer unique-key race is
  not a binding mismatch. The loser reads and uses the committed winner's
  ApprovalId, expiry and revision. `expiresAt` is fixed at first commit and is
  never extended on retry.
- Producing an approval is the deferred resolver's job; P4 owns the record and
  the atomic single-consumption semantics.

### AH7-DG-02 RecoveryBinding and approval snapshot (DID v1.40)

P39 RecoveryBinding records the approval ID when applicable, exact
pre-consumption and consumed approval revisions, authenticated subject,
action/argument digest, target/ControlBasis digest, expiry snapshot, and
`consumedBy=ToolInvocationId`. These values are read from the trusted P4/P38
approval ledger and authenticated Invocation context inside the same fenced
claim/consume transaction that stores the P3 source binding and attempt 0; they
are never accepted from model arguments or P3's caller-provided approval
claim. Existing consumption is reusable only for the same invocation and
identical binding; it is not consumed again, refunded, or transferred.

Before a post-NotOccurred replay, the effect-admission transaction compares the
stored approval binding with current trusted authority, exact approval
consumer/revisions and resource/policy snapshot under the current full Worker
fence. Revocation, expiry, or revision drift cannot be normalized to
equivalence. It produces the accepted P4 `ReconciledNoEffect` disposition for
`ApprovalNoLongerAuthorized`; it does not reset MayHaveStarted or issue a new
approval for the old invocation.

Denial and approval reuse:

- Before consumption, authority/approval/resource denial is persisted as a
  terminal no-effect `Denied` invocation record with
  `effect_admission_state = NotAdmitted`; the approval remains unconsumed. For
  EA-DG-01 proven Executable rows, the approval is already bound to the exact
  LogicalAction/ToolInvocationId and cannot transfer to a different
  invocation. Restored permission or a changed intent requires a new action,
  invocation and approval. Unbound pre-0038 rows remain `binding_proven=0` and
  fail closed. The same terminal denied invocation cannot later execute.
- If a claim's approval compare-and-set loses to another invocation, the
  transaction rolls back its intent insert. The losing invocation receives
  terminal `Denied(ApprovalConsumedByOtherInvocation)` and cannot execute.
- If the same invocation already consumed approval but current authority is
  denied while its effect state is `NotAdmitted`, P4 writes terminal
  `Denied(ApprovalNoLongerAuthorized)` under the current Worker fence. The
  approval remains consumed. The ToolResult is `Denied`; AgentLoop marks that
  action `TerminalRejected` and advances its cursor once without failing the
  whole Execution. A repeated call replays this Denied result. Restored
  permission requires a new action/invocation and new approval.
- P4 `Denied` reason codes are the closed `NoEffectDenialCode` set in `01`;
  stop/quiescence is instead `ExecutionStopping` or the existing `Interrupted`
  settlement and never a Denied code.
- `ApprovalRequired` is not in the new-write denial set. Historical persisted
  `Denied(ApprovalRequired)` remains a terminal decoder/replay case only.

**Accepted P38/P39 RecoveryBindingV1 projection:** `targetResourceSpaceIds`
uses the exact trusted receipt array; order and duplicate occurrences remain
significant. `approvalTargetDigest` is derived from that array without sorting
or deduplication. This records the existing P38 matching behavior and does not
change approval target equality.

### Control ActionApproval consumption for AssignWork (DID v1.33)

For the AssignWork Control route, the P4-owned `ControlApprovalStore` exposes
`consumeApproved(approvalId, consumedBy: CommandId)` within
the caller's existing `TransactionScope`. It succeeds only for the exact
Approved ActionApproval revision already validated against project,
workspace, execution, stable action, action digest, target, ControlBasis, and
expiry by the Command Gateway. Its SQL changes state to `Consumed`, increments
the approval revision exactly once, and sets `consumed_by` to that same
generation's Committed CommandId in the transaction that commits the canonical
AssignWork Work, event, receipt, and target binding.

The Command Gateway owns this call for direct-child AssignWork. Do not consume
after Gateway commit through a standalone ControlActionAuthorizer operation.
A pre-handler FencingRejected or ExecutionStopping result does not consume the
approval. Receipt replay verifies the immutable approval evidence and the
original `consumed_by` CommandId/revision, without re-authorizing or consuming
again. This is a route-specific atomicity contract; it does not widen
PermissionGrant, ActionApproval, or ResourceBoundary authority. See DID §6A.16
and System Design §4.11.

FT-DG-03 validation follows DID §4.1B and the owning P1/P12 command contracts.
The External codec cannot construct or accept the process-local
`AssignWorkCommandEvidence` or `AssignWorkControlAuthorizationEvidence` used by
the direct-child Control route. It does not alter the existing exact
CommandId-bound approval consumption, replay evidence, or transaction boundary.

## 5. Rejection projection

- Actual authority/permission/approval rejection → `Denied` observation (`02`
  §3), persisted as a terminal no-effect invocation settlement using the new
  closed `NoEffectDenialCode` union (`01` §4–§5, `06` §1/§3). It is valid only
  when `effect_admission_state = NotAdmitted`; `Denied` never asserts that an
  external effect occurred.
- A new approval-required Executable call with no Approved exact row returns
  the nonterminal `ApprovalRequired` handoff (`02` §2); it creates neither a
  terminal Denied row nor an Executable effect intent. Human Reject/TTL Expire
  later produce `ApprovalRejected`/`ApprovalExpired` for the same
  ToolInvocationId. Historical `Denied(ApprovalRequired)` is accepted only by
  the persisted settlement decoder and exact terminal replay.
- A pre-consumption denial leaves approval unconsumed. A post-consumption
  revocation remains bound to the same invocation and replays its stored Denied
  result; it does not release approval for another invocation.
- `ExecutionStopping` and P4 `Interrupted` are separate stop/quiescence results,
  not permission-denial projections.

## Accepted pre-intent policy candidate approval source (2026-10-21)

Under `ACCEPT_P10_P1_PREINTENT_CANDIDATE_READ_BOOTSTRAP_V1`, the read-only P4
sandbox requirement may bind the exact P4 Executable approval created by the
existing `ApprovalRequired` handoff. For this pre-intent branch the approval
must be the exact `Pending` row bound to the current Pending P3 Executable
Action, with its exact ApprovalId, revision, immutable `expiresAt` and
unconsumed state. A pre-intent requirement is unavailable once the approval
is Approved, Rejected, Expired, Cancelled, or consumed; the existing
NotAdmitted-invocation requirement remains available after the ordinary P4
claim path when appropriate.

The pre-intent P4/P10 read does not create/renew/resolve approval and does not
consume it. The human may commit P1's sandbox decision first, then Resolve
the same approval via its current authenticated command. P4's existing claim
transaction remains the only operation that atomically creates ToolInvocation
intent and consumes the exact Approved revision. P1's current-source CAS
re-reads approval identity/state/revision/expiry under the same
`BEGIN IMMEDIATE` transaction, requires `expiresAt > trusted GatewayNow`, and
returns the accepted P1/01 stale field mapping without decision/event when
the source changed. Approval state/revision and expiry have no new wire field,
approval state, persistence table or consumption path.

## 6. Must Not Decide

- No PermissionGrant lookup / Parent-User resolution / RBAC-ABAC-ACL.
- No policy/ceiling computation from governance facts.
- No escalation routing decisions (a later governance phase).
## Workspace capability distribution (governance 2026-10-01)

- `list` / `read` (`fs:read`) are baseline capabilities inside an active
  Workspace's current ResourceBoundary.
- `patch`, `shell`, Project tools and external tools require elevated
  capabilities explicitly distributed by the parent Workspace; a child
  ceiling is always a subset of its parent's current ceiling.
- Root elevated capabilities originate from Project creator/Project Policy.
- ExecutionBound specialists can only receive an explicit subset of their
  parent Execution ceiling.
- Tool Runtime resolves exact regions before authority resolution. The
  resulting InvocationAuthority binds principal, Workspace, Execution, tool
  version, capabilities, resource spaces, ControlBasis digest, TTL and
  delegation depth.
- Authority denial is a normal Tool observation, never a defect or canonical
  mutation.


## 2026-11-16 Workspace permission continuity supplement

Product authorization: the user explicitly accepted persistent Workspace
permissions across tasks/restarts and explicit direct-Parent distribution within
its existing ceiling. Decision:
`docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`.
Engineering landing package: `docs/proposals/2026-11-16-workspace-permission-continuity.md`;
SHA-256 `d0049ca9e8e4e1c9246813be633b381b2458040741fdb58497d8c0a29ad6ac5f`. Product acceptance is not implementation or release qualification.

Persistent exact Workspace tool permissions may have expiresAt:null, explicitly
meaning until revocation/invalidation, across Work/Execution/restart. This is not
an exact-action approval. Read/resource/policy checks remain in force. This
first entry point is limited to fs:write and shell:exec; other capability grants
retain finite expiry until their complete owning contracts are implemented.
Parent distribution is explicit, bound to a direct Child, and intersected with
current upstream capability and the Child boundary. No automatic full inheritance.


## 2026-11-16 Durable Workspace sandbox authorization storage supplement

Engineering landing of the already accepted Workspace permission lifetime and
bounded Parent allocation decisions; package
`docs/proposals/2026-11-16-workspace-sandbox-authorization-storage.md`,
SHA-256 `3beeec1c67f3b4013431f9971d5dee562294a218a9a00032c62e77de9129d21c`. Runtime integration and installed qualification remain open.

The current Workspace sandbox authorization head is an input snapshot to a pure
effective-authority evaluation. Require Active same-Project Workspaces, exact
boundary/policy revisions, trusted time, a non-revoked current head and an acyclic
current direct-Parent source chain. Parent profile/provider/network/lifetime
ceilings are checked at use time as well as allocation; replacing/revoking a
source invalidates old dependent allocations. Ownership and exact approvals
remain separate. This new input must be wired before counting it as tool authority.


## 2026-11-16 supplement: Workspace authorization commands and human revocation

Product authority: explicit project-owner answers on persistent Workspace
authorization, bounded direct-Parent allocation and user-only reversal of
human revocation. Engineering landing package: `docs/proposals/2026-11-16-workspace-authorization-commands-and-revocation.md`; SHA-256
`07e2552d26ff41a1b23df398260cda6752c81f4fe0fe5f275eda54f291e65e7c`.

The user may revoke the target Child's standing Workspace authorization while
its Parent stays authorized. A new Parent allocation must be denied until a new
explicit human authorization clears that Revoked head. Allocations do not expand
resource ownership or waive sensitive-action approval. Workspace authorization
remains separate from freshly bound exact Execution/Episode policy; the staged
ledger cannot authorize the current legacy Native handler by itself.


## 2026-11-16 supplement: Workspace authorization to execution policy

Product authority is the owner's persistent Workspace/bounded Parent/user-only
revocation decisions. Exact engineering package:
`docs/proposals/2026-11-16-workspace-execution-policy-binding.md`, SHA-256
`9d3a968400d89bc9865ac92dd91e143f2390db6037ff4286a4a79d4385c267f4`.

A new exact execution policy may derive from a current standing Workspace
authorization, without a second human. Host preparation receives only host-bound
authority fields. Selection and finite binding expiry must fit the current
Workspace choice and expiry, and all source-chain/resource/host facts must be
checked again at commit and admission. No revoked or stale source can be repaired
by automatically granting permission. A new Execution/Episode still needs its own
binding; standing permission is not an exact action approval.

## 2026-11-20 Workspace default execution capability supplement

Accepted under `ACCEPT_WORKSPACE_DEFAULT_EXECUTION_CAPABILITY`; fixed proposal
`docs/proposals/2026-11-20-workspace-default-execution-capability.md`, SHA-256
`8503d5c2663d3098171c57646b78a8408d5f1a28dc7f3cf3a37f2181fddaed66`.

The system-created baseline Workspace fact is the ordinary source of standing
execution capability for a newly initialized qualified Linux Workspace. It is
not an `AuthorizeWorkspaceSandbox` ceremony presented as a per-Work human
decision, and it must not be represented as a synthetic `PermissionGrant`.
The authority/approval boundary still rereads the current Workspace fact,
ResourceBoundary, ownership, provider qualification and revocation state before
binding an Execution. Exact sensitive-action approval remains independent and
cannot be satisfied by the baseline fact.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

##### 6.2 P4 双轴权限、3 档模式与 Shell 风险分类（归属 P4/03）

1. **Axis 2：Workspace 3 档持久权限模式（`Plan | Ask | Bypass`）**：
   - **`Plan`（只读规划档）**：仅允许只读文件工具（`read@2`、`list@2`、`glob@1`、`grep@1`）与只读联网工具（公开 `fetch@1`、已配置 `websearch@1`）；拒绝一切文件写/删/改（`write@1`、`edit@1`、`patch@2`、`delete@1`、`move@1`）与 `shell@3` 执行。
   - **`Ask`（默认推荐档）**：自动放行当前 Workspace `ResourceBoundary` 内的文件增删改工具、公开只读 `fetch@1`、已配置 `websearch@1`，以及经 `shell-risk-classifier` 判定为常规本地读取/构建/测试的 `shell@3` 命令；凡识别为向外写副作用（如 `git push`、包发布 `npm/pnpm/yarn/cargo/twine/gem publish`、`gh pr create/merge`、`scp/rsync`、含写方法或上传标志的 `curl/wget` 等）或跨边界高危操作，自动挂起进入 `ask` 审批（支持“仅批准本次”或“本 Workspace 记住同类规则”）。
   - **`Bypass`（沙箱内免弹窗全自治档）**：在当前 Workspace 的 Linux `bwrap` 物理沙箱边界内跳过常规工具与命令审批弹窗；**绝不**放宽或禁用 Axis 1 OS 沙箱、**绝不**跳过独立验证（Independent Verification）、**绝不**跳过 `AcceptWorkOutcome`、且**绝不**解除 `OutcomeUnknown` 禁止自动重放约束。
2. **层级约束与权限解耦（`Q-015`）**：
   - Child Workspace 有效权限模式不得高于其 Parent 当前上限；用户显式撤权后 Parent 不得代为重新授予。
   - `fetch@1`/`websearch@1` 的网络读取权限与 `shell@3` 的外发写入权限严格解耦：允许读取某外部域名绝不隐式授权 `shell@3` 向该域名免审推送、发布或上传任何内容；不以重型内容 DLP 承诺替代清晰的行为审批边界。
