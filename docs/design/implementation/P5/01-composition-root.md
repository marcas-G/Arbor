# P5 — 01 Composition Root

**Authority:** DID v1.9 §10.1/§10.4.1, §11 P5, G1/G6.
**Status:** DRAFT for unrelated baseline clauses; Native OS Sandbox addendum accepted under `ACCEPT_NATIVE_OS_SANDBOX_CONVERGENCE_V1`.

## 1. Deliverable (G1)

```text
apps/single-workspace/        # minimal runnable composition root
  src/main.ts                 # process entry: build layers, run one workspace loop
  src/composition.ts          # the Layer graph wiring P1–P4
```

## 2026-11-20 Workspace default execution capability supplement

Accepted under `ACCEPT_WORKSPACE_DEFAULT_EXECUTION_CAPABILITY`; fixed proposal
`docs/proposals/2026-11-20-workspace-default-execution-capability.md`, SHA-256
`8503d5c2663d3098171c57646b78a8408d5f1a28dc7f3cf3a37f2181fddaed66`.

The ordinary composition owns the initialization gate for the Linux single-user
baseline. After the launcher/install layer has verified the exact qualified
`linux-bwrap × WorkspaceWrite × Enabled` tuple, Project/Workspace creation must
atomically establish the Workspace-scoped baseline fact before admitting an
executable Work. If the tuple is unavailable, composition exposes an install or
repair state and does not start a Work or silently select host/fake execution.

The composition passes that durable fact into the existing per-Execution policy
Binder; it does not bypass the Binder or action approval. Reopening the same
Project/Workspace reuses the current fact, while explicit user revocation,
boundary changes and provider drift invalidate it according to the existing
fail-closed rules.

- It is a **runnable** composition root (not test-harness-only) but **not** a
  production daemon/CLI (DID v1.9 G1): no auth/UI/ops surface.
- `apps/*` is the Composition Root permitted by DID §10.4.1; it may depend on any
  package/adapter, and production packages never depend on it.

## Accepted Native OS Sandbox composition amendment

P5 composition injects an Execution-scoped policy-bound `SandboxProcessPort`
and the selected provider alongside the existing `SandboxPort`; executors do
not construct providers or choose a weaker fallback. Startup probes required
provider capabilities before an executable spawn. Production defaults to
`WorkspaceWrite` OS enforcement. `TrustedLocal` remains an explicit test/dev
or human-selected compatibility mode and is never chosen after provider
failure.

P5 loads `SandboxPolicyGrantIssuerConfigV1` only from the OS-protected trusted
host/organization deployment source, not Workspace/model input or inherited
process environment. Validate the exact schema and canonical digest at
startup; retain one immutable snapshot per daemon. The source enforces a
durable monotone revision/high-water mark with no rollback/reuse. Missing,
invalid or empty operator configuration disables the policy-authority path.
Configuration change requires a quiesced daemon and restart; P5 records
sanitized source/revision/digest/load audit without secrets. This accepted
addendum is limited to the accepted sandbox/provider and issuer configuration.

## 2. Layer graph

```text
SqliteClient (durable file DB) + ClockLive + IdGeneratorLive
├── TransactionPortLive
├── repositories (Project/Workspace/Work/Session/Execution)
├── CommandStore / DomainEventJournal
├── LeaseService / WorkWaitStore / SchedulerTimerStore / AgentExecutionStateStore
├── ProviderTurnStore / ToolInvocationStore / ArtifactMetadataRepository
├── ProjectEnvironmentPort (environment-local)
├── ProviderPort (provider-fake) + ProviderRuntime
├── ModelContext + ToolDefinitionStore + ToolCatalogPort
├── SandboxPort (sandbox-local) + BlobStorePort (blob-local) + ArtifactService
├── ResourceAdmission + ResourceOwnershipRepository
├── FenceStopCheck + RuntimeSafetyGate + ExecutionScheduler + RunnableWorkSource (02)
├── P2/P3 command handler registry + CommandGateway
└── ExecutionDriverPort (AgentLoopDriverLive) + runExecution orchestration
```

- The durable DB is a **file** path (not `:memory:`) so restart continuity can be
  proven (G5).
- Layers are built once per runtime instance; the same composition function is
  used to reconstruct the runtime on restart.

## 3. Runtime lifecycle

```ts
interface SliceRuntime {
  readonly start: () => Effect.Effect<void>;
  readonly stop: () => Effect.Effect<void>;   // dispose layers / close DB
}
```

- `start` runs migrations, then the single-workspace loop.
- `stop` disposes the layer graph and closes the DB; the durable state remains.
- Restart = `stop` + construct a new `SliceRuntime` against the same DB file
  (P2 owns the recovery mechanism; P5 proves continuity — G5).

### 3.1 Scheduler decision handling (P5-DG-01 resolution)

The slice loop consumes the frozen `ExecutionScheduler` decision table
(DID §8.18A) and never re-decides it. Ownership is split:

- **Selection decision** — which Work should become current / be admitted — is
  owned by the scheduler evaluator (P2; later P7 runnability). The slice only
  reads the returned `SchedulerDecision`.
- **Canonical mutation execution** — applying `SelectCurrentWork` /
  `AdmitExecution` — is owned by the Application command handlers and is
  performed **only** through `CommandGateway`.

```text
decision = scheduler.reevaluate(workspaceId, wakeReason)
if decision is SelectCurrentWork(workId):        # exact evaluator output
    gateway.execute(SelectCurrentWork { workspaceId, workId, expectedRevision })
    decision = scheduler.reevaluate(workspaceId, wakeReason)
if decision is Admit(focus):
    gateway.execute(AdmitExecution { executionId (caller-preallocated), focus })
```

- P5 never chooses the Work itself and never mutates a repository directly.
- `SelectCurrentWork`'s canonical mutation is an **Application** command handler
  (same shape as the P1 commands); P5 provides its first implementation and
  integration. No `setCurrentWorkId` command is introduced. The accepted
  Native OS Sandbox amendment separately adds only `DecideSandboxPolicy` and
  does not alter SelectCurrentWork semantics.
- The mutation runs only after the evaluator returns an exact
  `SelectCurrentWork(workId)`; the loop forwards that `workId` verbatim.
- P6/P7 own the broader governance around current-Work selection and reuse the
  same Application handler.

FT-DG-03 input validation reference: `SelectCurrentWork` retains the exact
payload shape shown at the Application call above. Its composed handler gets
the registered P1 semantic validator for typed internal submissions; it is
not made externally actionable by codec registration and remains System /
scheduler-origin under P13 `02`.

## 4. Provider (G6)

- The composition root wires the deterministic `provider-fake`; CI and P5
  completion must not depend on a live provider.
- A real provider adapter may be selected for optional dogfooding but must not
  gate CI/P5.

## 5. Must Not Decide

- No new subsystem semantics (P5 is integration only).
- No verification/acceptance/CompleteWork wiring (P8).
- No dependency coordination (P7).
- No multi-workspace formation (P6).


## Accepted full-chain Native Sandbox authority/configuration source (V21)

The following V21 SandboxAuthorityBundleV1 codec is retained as immutable
historical input and can be read only by its exact forensic decoder; it no
longer authorizes new sandbox policy decisions after the accepted V3 producer
closure. New decisions use SandboxAuthorityBundleV2 below. P5 still owns the
startup-loaded authority source and immutable snapshots injected into P1/P4.
Bundle JSON is compact canonical UTF-8 (no BOM,
whitespace, trailing newline, unknown/missing/duplicate fields, alternate
encoding, noncanonical strings or integer notation; canonical JCS string/
number rules with the exact schema key order below):

{"version":1,"sourceIdentity":"<canonical opaque ID>","bundleRevision":1,"issuerConfigRevision":1,"issuerConfigDigest":"<64 lowerhex>","issuerConfig":{"version":1,"revision":1,"issuers":["<canonical HumanPrincipal>"]},"providerRegistryRevision":1,"providerRegistryDigest":"<64 lowerhex>","providerRegistry":{"version":1,"revision":1,"entries":[]}}.

bundleDigest is SHA-256 lowerhex of full canonical bundle bytes, not an
in-band self-reference. bundleRevision, issuerConfigRevision and
providerRegistryRevision are positive canonical safe integers and exactly
equal their nested object revisions. Subdigests are SHA-256 of exact canonical embedded
issuer/provider objects; nested revisions equal adjacent bundle revision
fields. The issuer ADT is
SandboxPolicyGrantIssuerConfigV1 has exactly
{"version":1,"revision":1,"issuers":["<canonical HumanPrincipal>"]}; revision is a
positive safe integer; issuers are nonempty, sorted by unsigned UTF-8 bytes,
unique canonical HumanPrincipal IDs. Reject wildcard, empty, non-human,
noncanonical, duplicate, unknown or malformed IDs and any decode/re-encode
mismatch. Config comes only from a stable OS-protected deployment source;
reject writable/untrusted parents, symlink/reparse redirection, source
identity changes, truncation and insecure ACLs before parsing. Workspace,
model, command, inherited environment and provider output are never sources.
No cryptographic signature field or signature-validation step exists in this
contract; trust comes only from protected source identity/OS ACL/reparse
checks and the separate monotone high-water.

SandboxProviderQualificationRegistryV1 is exactly
{"version":1,"revision":1,"entries":[]} (key order version,revision,entries),
with closed entry fields/order
providerId,providerVersion,capabilityRevision,osFamily,osBuild,tuple,status,qualificationEvidenceRef.
The tuple is exactly {"profile":"ReadOnly|WorkspaceWrite","networkMode":"Disabled|Restricted|Enabled","networkPolicyCodecVersion":1,"enforcementRuleSetDigest":"<64 lowercase hex>"}
in that key order; status is Experimental|Unavailable|Supported.
The evidence ref is null only for non-Supported entries; Supported requires
blob:sha256:<64-lowercase-hex> for an operator-issued manifest. Entries sort
strictly/uniquely by canonical UTF-8 tuple
providerId,providerVersion,capabilityRevision,osFamily,osBuild,profile,networkMode,networkPolicyCodecVersion,enforcementRuleSetDigest.
Runtime performs exact lookup only: no independent profile/mode arrays or
implied Cartesian product, wildcard, nearest-version, family-only fallback,
or provider self-assertion. The registry/evidence binds exact OS build,
provider/version/capability revision, profile×networkMode tuple, T3 matrix,
artifact digests, networkPolicyCodecVersion=1 and enforcementRuleSetDigest;
it does not bind decision-specific destinations.


The provider-entry canonical JSON shape is exactly
{"providerId":"<canonical>","providerVersion":"<canonical>","capabilityRevision":1,"osFamily":"Linux|macOS|Windows","osBuild":"<exact build>","tuple":{"profile":"ReadOnly|WorkspaceWrite","networkMode":"Disabled|Restricted|Enabled","networkPolicyCodecVersion":1,"enforcementRuleSetDigest":"<64 lowerhex>"},"status":"Experimental|Unavailable|Supported","qualificationEvidenceRef":null}.
Evidence ref is exactly null or blob:sha256:<64 lowercase hex> and MUST be
non-null for Supported. The provider registry sort key is the exact
length-prefixed UTF-8 tuple stated above; duplicate or unsorted entries
invalidate the whole snapshot.

SandboxAuthorityHighWaterV1 exact canonical JSON key order and shape is
{"version":1,"sourceIdentity":"<opaque ID>","bundleRevision":1,"bundleDigest":"<64 lowerhex>","issuerConfigRevision":1,"issuerConfigDigest":"<64 lowerhex>","providerRegistryRevision":1,"providerRegistryDigest":"<64 lowerhex>"}.
It is a separate OS-protected
monotone object outside replaceable source config and application SQLite.
Initial provisioning and source re-enrollment are operator operations, never
daemon mutation; every source/digest change advances its relevant revision and
preserves previous high-water. Forward revision jumps are allowed only when
the new tuple commits durably. Rollback, same-revision digest reuse/change,
unapproved source replacement or failed write disables policy authority and
Supported providers. Source replacement requires quiesced operator
re-enrollment carrying old high-water forward. No hot reload crosses Resolver/
Gateway; config changes require quiesced restart and one snapshot for both
checks.

The closed load status is Available(validated immutable snapshot) or
Unavailable(SandboxAuthorityLoadErrorV1). Bundle failure disables decisions
and automatic spawn; there is no default issuer or allow-all fallback.

The audit record's occurredAt is required and comes from the same injected
P1 GatewayNow Port; nullable source/revision/digest members are null only
before those values are safely established. No system/provider/caller time is
accepted. SandboxAuthorityLoadErrorV1 is not command or provider failure.
DecideSandboxPolicyCommandRejectionV1 is the separate closed set
MalformedRequest, UnauthorizedActor, GrantMissing, GrantRevoked, GrantExpired,
GrantScopeMismatch, AuthorityUnavailable, SandboxAuthorityUnavailable,
StaleSandboxPolicyInputs, SandboxPolicySummaryTooLarge, ExecutionTerminal,
DecisionExpiryInvalid and ReceiptReplayMismatch. Staleness is only a durable
HTTP 200 TerminalRejected receipt; no 409/Problem. SandboxProviderUnavailable
codes are a third separate P4/P9 algebra and are never used for authority or
command rejections.


Exact closed error/audit ADTs:
SandboxAuthorityLoadErrorV1 is exactly SourceMissing, SourceUnreadable,
SourceAclInvalid, SourceIdentityInvalid, SourceReparseDetected, BundleMalformed,
IssuerConfigMalformed, ProviderRegistryMalformed, CanonicalEncodingInvalid,
DigestMismatch, HighWaterMissing, HighWaterUnreadable, HighWaterCorrupt,
RevisionRollback, RevisionReuseMismatch, SourceReenrollmentRequired and
HighWaterCommitFailed. This ADT contains only source/config/high-water/registry
canonical-load errors, not provider runtime failures. SandboxAuthorityAuditOutcomeV1
is exactly Loaded, Rejected, HighWaterAdvanced, ReenrollmentRequired,
QualificationAccepted or QualificationRejected; detail is exactly
SandboxAuthorityLoadErrorV1|None. The sanitized canonical audit object has
fixed keys version,outcome,detail,sourceIdentity,bundleRevision,bundleDigest,
issuerConfigRevision,issuerConfigDigest,providerRegistryRevision,
providerRegistryDigest,occurredAt; unknown details/raw OS errors never persist.

The separate closed SandboxProviderUnavailableCodeV1 contains exactly
sandbox/probe-interrupted, sandbox/no-exact-supported-tuple,
sandbox/provider-identity-mismatch, sandbox/provider-version-mismatch,
sandbox/capability-revision-mismatch, sandbox/os-build-mismatch,
sandbox/qualification-evidence-mismatch, sandbox/pref64-unknown,
sandbox/broker-control-unavailable, sandbox/os-control-unavailable,
sandbox/resource-limit-unavailable and
sandbox/network-policy-enforcement-unavailable. It excludes pref64-changed,
policy-basis-stale, and all P11 environment/resource basis-changed codes.
These are P4 no-effect outcomes materialized by existing P9 only after actual
provider failure; authority-load and human-command rejections never enter this
fact channel.

## Accepted V3 versioned producer configuration and high-water

P5's current decision-authorizing source is the closed
`SandboxAuthorityBundleV2`. V1 remains byte-for-byte immutable and forensic;
there is no implicit default operator config or V1-to-V2 reinterpretation.
The exact V2 top-level key order is
`version,sourceIdentity,bundleRevision,issuerConfigRevision,
issuerConfigDigest,issuerConfig,operatorConfigRevision,operatorConfigDigest,
operatorConfig,providerRegistryRevision,providerRegistryDigest,
providerRegistry`. Its canonical compact UTF-8 preimage shape is:

```json
{"version":2,"sourceIdentity":"<canonical opaque ID>","bundleRevision":2,"issuerConfigRevision":1,"issuerConfigDigest":"<64 lowerhex>","issuerConfig":{"version":1,"revision":1,"issuers":["<canonical HumanPrincipal>"]},"operatorConfigRevision":1,"operatorConfigDigest":"<64 lowerhex>","operatorConfig":{"version":1,"revision":1,"environmentAllowlist":[],"limitsByProfile":[{"profile":"ReadOnly","limits":{"wallTimeMs":1,"stdoutBytes":1,"stderrBytes":1,"processCount":1,"memoryBytes":1,"cpuTimeMs":1}},{"profile":"WorkspaceWrite","limits":{"wallTimeMs":1,"stdoutBytes":1,"stderrBytes":1,"processCount":1,"memoryBytes":1,"cpuTimeMs":1}},{"profile":"FullAccess","limits":{"wallTimeMs":1,"stdoutBytes":1,"stderrBytes":1,"processCount":1,"memoryBytes":1,"cpuTimeMs":1}}],"trustedLocalRuntimeVersion":"builtin-v1"},"providerRegistryRevision":1,"providerRegistryDigest":"<64 lowerhex>","providerRegistry":{"version":1,"revision":1,"entries":[]}}
```

The placeholders above are documentation notation, not valid source values.
All codecs are closed; UTF-8, no BOM/whitespace/trailing newline, exact key
order, canonical JSON strings and safe integer spelling are required.
Unknown/missing/duplicate fields fail closed. `bundleDigest` is SHA-256 of
the complete exact V2 bundle bytes and is not an in-band member. Issuer,
operator, and provider subdigests are SHA-256 of their exact embedded
canonical subobject bytes. Each adjacent `*Revision` equals that subobject's
revision. Changing any child config requires its own revision and a strictly
increasing `bundleRevision`. If an issuer or provider-registry subobject is
carried forward byte-for-byte unchanged from V1, its V1 child revision/digest
may be retained in the V2 source and matching active V2 high-water. A changed
child must use a strictly increasing child revision and advance the enclosing
bundle revision. The new operator config always has its own explicit positive
revision/digest.

`SandboxOperatorPolicyConfigV1` has exact keys/order
`version,revision,environmentAllowlist,limitsByProfile,
trustedLocalRuntimeVersion`. Its revision is a positive safe integer.
`environmentAllowlist` is a UTF-8-byte-sorted unique subset of names in the
existing frozen `SANDBOX_ENV_ALLOWLIST`, with no values. `limitsByProfile`
contains exactly one entry each, sorted `ReadOnly,WorkspaceWrite,FullAccess`;
each entry is exactly `{profile,limits}` and `limits` has exactly ordered
positive safe integer fields `wallTimeMs,stdoutBytes,stderrBytes,
processCount,memoryBytes,cpuTimeMs`. No unknown profile, limit, duplicate,
zero, overflow, or unbounded value is accepted. In V1 this config's
`trustedLocalRuntimeVersion` MUST equal the exact literal `builtin-v1`; any
future value requires a new accepted governance proposal and codec version.
No caller, provider, workspace, or inherited environment supplies these
fields.

`SandboxAuthorityHighWaterV2` is the closed canonical JSON object with exact
key order and preimage shape:

```json
{"version":2,"sourceIdentity":"<canonical-source-id>","bundleRevision":2,"bundleDigest":"<64-lowerhex>","issuerConfigRevision":1,"issuerConfigDigest":"<64-lowerhex>","operatorConfigRevision":1,"operatorConfigDigest":"<64-lowerhex>","providerRegistryRevision":1,"providerRegistryDigest":"<64-lowerhex>"}
```

The exact key order is
`version,sourceIdentity,bundleRevision,bundleDigest,issuerConfigRevision,
issuerConfigDigest,operatorConfigRevision,operatorConfigDigest,
providerRegistryRevision,providerRegistryDigest`. Placeholders are notation,
not valid values. Bytes are compact canonical UTF-8 with no BOM, whitespace,
trailing newline, unknown/missing/duplicate fields, or alternate integer/
string encodings. All revisions are positive safe integers and all digests
lowercase SHA-256. It remains a protected monotone object outside replaceable
source config and application SQLite.
Forward skips are allowed; rollback and same-revision digest change/reuse
are not. Any changed child digest advances that child's revision and
`bundleRevision`. Current source and protected high-water must exactly agree
for P5 to publish Available.

V1-to-V2 provisioning is an explicit offline operator operation. Preserve
the same V1 source identity unless the existing re-enrollment procedure
explicitly changes it; carry all previously accepted issuer and
provider-registry contents forward without widening them; add an explicit
operator config; and assign `bundleRevision` strictly greater than the old
V1 high-water's bundle revision. The old V1 source bytes remain immutable
historical evidence and are not rewritten in place.

Before replacing the active high-water representation, preserve the exact
old V1 high-water bytes as immutable forensic evidence, separate from the
active high-water input and outside the application database. The V1 bytes
are never copied into the V2 active `bundleRevision` or `bundleDigest` fields
and never authorize a decision after V2 adoption. `SandboxAuthorityHighWaterV2`
is the sole active high-water after adoption, and its `sourceIdentity`,
`bundleRevision`, and `bundleDigest` exactly match the complete V2 source. Its
issuer, operator, and provider-registry revision/digest pairs each exactly
match their embedded V2 subobjects. For issuer or provider-registry contents
carried forward byte-for-byte unchanged, the V2 source and active V2
high-water may retain the corresponding V1 child revision and digest. A
changed child subobject requires its own strictly increasing child revision
and the enclosing V2 `bundleRevision` to advance. The new operator config
has its own explicit positive revision and exact digest. If preservation or
exact source/high-water matching cannot be proven, authority remains
unavailable; do not initialize fresh state or lower/reuse a revision to
recover service.

The V1-to-V2 source/high-water transition is atomic and fail-closed. First
write and durably verify the complete V2 source, including its canonical
bytes and child digests, at a `bundleRevision` strictly greater than the old
V1 high-water value. Until the active V2 high-water is atomically committed,
the old V1 high-water remains intact and the source-ahead or
version-mismatched state disables decisions. Startup MUST NOT authorize from
a V2 source without its exact matching active V2 high-water, or fall back to
the V1 source. Then atomically replace the active high-water with the
complete `SandboxAuthorityHighWaterV2` record, using the exact codec and key
order above and values that exactly match that verified V2 source. Preserve
the old V1 raw high-water bytes separately as immutable forensic evidence;
after this commit, they are forensic-only. A crash before commit leaves the
V1 high-water unchanged, the V2 source ahead, and authority unavailable. A
crash after durable atomic commit leaves the exact verified V2
source/high-water pair active and V1 evidence forensic-only. No V1 bundle,
V1 bundle fields copied into a V2 active record, or defaulted config can
authorize a decision. Rollback to V1 after V2 adoption is forbidden. If
preservation, atomic replacement, durable verification, or exact
source/high-water matching cannot be proven, authority remains unavailable;
the operator MUST NOT initialize fresh state or lower/reuse a revision to
recover service.

V1 authority audit records remain immutable and use the exact V1 decoder.
New authority audit rows use closed `SandboxAuthorityAuditRecordV2` with
exact ordered keys
`version,outcome,detail,sourceIdentity,bundleRevision,bundleDigest,
issuerConfigRevision,issuerConfigDigest,operatorConfigRevision,
operatorConfigDigest,providerRegistryRevision,providerRegistryDigest,
occurredAt`. `version=2`; existing closed outcome/detail enums remain; refs
and revisions are null only when not safely known. Canonical bytes are
compact UTF-8 under the V2 key order; an optional external record digest is
SHA-256 of those exact bytes and is never in-band. The same injected P1
`GatewayNow` supplies `occurredAt`. No raw path, OS exception, provider
diagnostic, user secret, network content, or environment value is audited.

P1/P4 snapshot `authorityBundleRevision/Digest` exactly match the verified V2
bundle; `operatorConfigRevision/Digest` exactly match its adjacent V2 fields
and embedded operator subobject digest; OsEnforced provider-registry fields
match that same V2 registry subobject. TrustedLocal continues to omit
provider-registry and all OS/T3 fields. The V21 P4 snapshot/basis codecs and
vectors are unchanged.

## Accepted Sandbox Policy Candidate Read Model V5 source boundary

P5 exposes to the read-only candidate preparation one fully validated
immutable `SandboxAuthorityBundleV2` snapshot and the exact current-host
Supported tuple set derived from its operator-issued registry/evidence. P5
does not filter Workspace applicability, construct or order candidate DTOs,
select a profile/network policy, read P3/P4 invocation state, or gate
dispatch. P10 performs Workspace/Episode applicability and candidate
projection; P4/06 supplies the proof-bearing pending-requirement read; P1
remains the only human decision command boundary. Provider registry changes
advance the full V2 bundle pair and therefore stale TrustedLocal under the
accepted all-variant currentness rule, even though TrustedLocal has no
provider-registry branch fields.

## Accepted Option A exact provider selector (2026-10-20)

Under `ACCEPT_P10_P1_OS_PROVIDER_TUPLE_SELECTION_OPTION_A` (proposal
SHA-256
`02D2687AA87D6E2B08D06090F293961CCBCFDFF884B6348872D42AFAA59B3013`), the
existing V2 provider-registry row remains the source of the exact
OsEnforced selection. P1's required `providerId,providerVersion,
capabilityRevision` values are matched only against one Supported row with
the trusted process-local currentHost `osFamily/osBuild`, selected profile,
network mode, codec version 1 and canonical enforcement-rule-set digest.
The row's qualification evidence ref and provider/host fields are copied
from the verified registry/evidence, never caller supplied. The existing
full-bundle and registry revision/digest checks remain the CAS. The V2
registry schema, ordering/uniqueness key, high-water, evidence format,
operator provisioning and P5 authority snapshot are unchanged; P5 does not
infer, sort-select or downgrade a candidate. No migration or P5 runtime
implementation authorization follows from this amendment.
## Accepted Windows T3-D D2 operator trust V1 — V3 protected source

Manual governance accepted `T3D-DG-01` under
`ACCEPT_NATIVE_OS_SANDBOX_WINDOWS_OPERATOR_TRUST_V1`; proposal SHA-256
`EAA9430B87462658D7B475C3D469425C5DB2BE0069A4D51634FD9C7FC3BA2039`.
This amendment owns only Windows native-helper operator trust, its protected
source and its monotone migration; the V1/V2 canonical codecs above are not
reinterpreted.

Introduce a versioned `WindowsNativeOperatorTrustSetV1` as one closed child of
`SandboxAuthorityBundleV3` and a matching protected `SandboxAuthorityHighWaterV3`.
The trust set is the sole source of Windows operator verification keys. It is
operator-provisioned under the existing P5 OS owner/ACL protection and source
identity; no request, Workspace, Worktree, model output, inherited environment
or package manifest supplies a key. A V3 bundle without its exact protected
V3 high-water is unavailable. V2 source/high-water bytes remain immutable
historical evidence and no V2 decoder accepts the new trust field. The
V2→V3 transition is an operator-only offline atomic source/high-water
replacement that preserves exact old bytes as forensic evidence; interruption,
rollback, source mismatch or absent trust set fails closed with no V2 fallback.

The trust set is closed canonical UTF-8 with a positive revision. It binds
`sourceIdentity`, the exact Windows provider ID, sorted unique `keyId` entries
and a sorted unique revoked-key set. Each entry binds `algorithm=Ed25519`,
canonical base64 DER SPKI public-key bytes and their lowercase SHA-256, a UTC
validity interval, and `Active|Retiring` status. Exactly one Active key may
sign new evidence. A retained Retiring key verifies only existing signatures
until its bounded expiry; a revoked key never verifies regardless of interval.
`keyId` selects a candidate but does not authorize it. The trust-set revision
and digest are included in V3 high-water with the other source components.

Before the offline V2→V3 transition commits, the current V2 contract above
continues for its existing authority uses but cannot qualify Windows; its
Windows capability remains Experimental/empty/Unavailable. After the exact
V3 source/high-water pair becomes current, V2 is forensic-only and consumers
that cannot prove the V3 source boundary fail closed rather than silently
using an earlier V2 snapshot.

The operator advances trust-set and bundle/high-water revisions atomically on
rotation or revocation and reissues the exact provider registry entry with a
new registry and capability revision after review. Replacing a detached
signature does not change the canonical manifest digest by itself; old
committed policy revisions do not silently inherit the new authorization.
Emergency revocation makes affected rows immediately Unavailable. Manual
reenrollment/requalification preserves forensic V2/V3 bytes. Missing trust
source has no inferred grace period. P5 supplies only the current verified
trust snapshot to the Windows adapter; it is revalidated against the current
installed artifacts at capability probe and before effect admission, with no
caller-selected verifier or prior-green fallback.

### Accepted Windows D2 V3 physical source, codec and consumer boundary

The manual governor accepted
`ACCEPT_WINDOWS_T3D_D2_V3_PHYSICAL_CONTRACT_V1` for the exact fixed draft
SHA-256
`2D77149B4C8757C6DC307A1A8C6F0873057E96908E6D77D499BDBBA081254A6F`.
This clause fixes the physical V3 bytes without changing V1/V2 decoders.
`SandboxAuthorityBundleV3` has exact top-level key order
`version,sourceIdentity,bundleRevision,issuerConfigRevision,issuerConfigDigest,issuerConfig,operatorConfigRevision,operatorConfigDigest,operatorConfig,providerRegistryRevision,providerRegistryDigest,providerRegistry,windowsOperatorTrustSetRevision,windowsOperatorTrustSetDigest,windowsOperatorTrustSet`.
`version=3`; the issuer/operator/registry children retain their exact V2
codecs and key order. `bundleDigest` is SHA-256 lowerhex of the complete
canonical V3 UTF-8 bytes, never embedded. Adjacent child revisions/digests
equal their embedded children; `sourceIdentity` equals the OS-protected source
and trust-child identity. Revisions are positive safe integers; a changed
child advances its own revision and the enclosing bundle revision. An
unchanged V2 issuer/operator/registry child may carry its revision/digest
byte-for-byte only if the V2 registry has no Windows Supported entry. If one
exists, the operator must issue a strictly newer V3 registry revision making
every such row Experimental or Unavailable before cutover; old V2 bytes are
forensic. D2 never creates a new Supported Windows row.

`WindowsNativeOperatorTrustSetV1` has exact key order
`version,revision,sourceIdentity,providerId,keys,revokedKeyIds`.
`version=1`; providerId is exactly `windows-restricted-appcontainer-job`.
`keys` is nonempty, sorted strictly by unsigned UTF-8 `keyId`, with no
duplicate key IDs or DER SPKI hashes. Each key object has exact order
`keyId,algorithm,publicKeySpkiDerBase64,publicKeySpkiSha256,validFrom,validUntil,status`.
`keyId` matches `^[a-z][a-z0-9._-]{0,95}$`; algorithm is exactly Ed25519.
SPKI is canonical RFC 8410 DER with absent parameters and a 32-byte public
key, encoded as padded RFC 4648 base64 with decode/re-encode identity; its
lowercase SHA-256 hashes the DER bytes. `validFrom` and `validUntil` are exact
UTC `YYYY-MM-DDTHH:mm:ss.sssZ`, parse to real instants and satisfy
`validFrom < validUntil`. Status is `Active|Retiring`.
`revokedKeyIds` is sorted unique by unsigned UTF-8 bytes and each ID names a
key. Revocation overrides status/time. At most one nonrevoked Active key is
usable for new signatures; zero makes Windows unavailable. The D2 V1
verifier rejects **every Retiring signature**: the accepted three-field
sidecar cannot prove signing before retirement, and file mtime/unsigned text
cannot supply that proof. This conservative physical rule supersedes the
earlier optional Retiring verification path; historical Retiring acceptance
requires separately accepted protected prior-evidence semantics.

`SandboxAuthorityHighWaterV3` has exact key order
`version,sourceIdentity,bundleRevision,bundleDigest,issuerConfigRevision,issuerConfigDigest,operatorConfigRevision,operatorConfigDigest,providerRegistryRevision,providerRegistryDigest,windowsOperatorTrustSetRevision,windowsOperatorTrustSetDigest`.
`version=3`; every value exactly matches the current verified V3 source or
child. It remains a separate OS-protected monotone record outside application
SQLite. V3 bundle, trust set and high-water are closed canonical UTF-8 under
the existing P5 JCS string/safe-integer discipline: no BOM, whitespace,
final newline, unknown/missing/duplicate fields, alternate key order,
escaping, number, base64 or time encoding; decoders re-encode and byte-compare.

The fixed KAT trust-set preimage is
`{"version":1,"revision":1,"sourceIdentity":"host:test","providerId":"windows-restricted-appcontainer-job","keys":[{"keyId":"operator-2026-a","algorithm":"Ed25519","publicKeySpkiDerBase64":"MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=","publicKeySpkiSha256":"06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9","validFrom":"2026-10-20T00:00:00.000Z","validUntil":"2027-10-20T00:00:00.000Z","status":"Active"}],"revokedKeyIds":[]}`
with SHA-256
`be159a9cfea6d65bf27b6645f94bbe12efa65b7d7ffe513d53477ed48241ea4d`.
The full V3 bundle KAT uses `sourceIdentity=host:test`, `bundleRevision=3`,
issuer `{"version":1,"revision":1,"issuers":["user:operator"]}`,
the exact V2 operator child with empty allowlist and six limits equal to 1
for each of ReadOnly, WorkspaceWrite and FullAccess, an empty version-1
provider registry, and the trust-set bytes above. Its issuer/operator/
registry/trust subdigests are respectively
`e334867ac506dd06d6e07ae81501e02032121be70cd1308929d6fcccf33352fa`,
`948aa1b3e0e732a00f0fd25a843ab02242b9098d6cb456320cb14a39a590f836`,
`25889d79d251fd8d4e5adf6180ab31a586134fb33575d555cd716982fef6c9d2`
and the trust digest above. Exact complete bundle SHA-256 is
`5971402bc958c5f99cd1cdeeca95f364e161821945fb05dc0f8ea642d2399954`.
The matching HighWaterV3 under the exact key order above has the same child
pairs and bundle digest, with SHA-256
`deb5867f939177d2a077c780d245aee91e6d4f8b9b9ba71c7b5a0b364fb2f27e`.
The accepted physical proposal contains their complete canonical one-line
JSON preimages; KAT tests assert both bytes and digests.

P5's `TrustedHostConfigurationSourceService` retains its OS-protected source,
high-water and audit read/commit methods. Version dispatch strictly decodes
V2 or V3; a malformed V3 or V3 high-water never falls back to V2. The
operator-only provisioning store preserves exact V2 source/high-water/audit
bytes as immutable forensic evidence before writing and durably verifying
the V3 source with a strictly greater bundle revision. V3 source ahead of
active V2 high-water is unavailable. Atomic replacement and durable
verification of exact HighWaterV3 is the cutover; interruption before it
leaves authority unavailable, after it recovers the V3 pair. No fresh
revision initialization repairs a failed transition.

P5 publishes one immutable current versioned snapshot to P1 Resolver/Gateway,
P4 materializer/ToolRuntime and P10 candidate read. They project the
unchanged issuer/operator/registry children from V3 without synthesizing a
V2 shadow. Existing `authorityBundleRevision/Digest` preconditions bind the
whole current V3 bytes; active V2 decisions/candidates become stale at V3
cutover, while their old bytes remain audit-only. P4's exact registry→summary→
process-policy→capability evidence comparison remains. No new public DTO,
P1 command field, P4 observation field or fallback is created. The adapter's
production verifier is constructed only from the current trusted V3 snapshot;
the D1 injected callback remains test-only. Versioned sanitized V3 failure
reasons add `TrustSetMalformed`, `TrustSetDigestMismatch`,
`TrustKeyUnavailable`, `TrustKeyRevoked`, `TrustKeyExpired`,
`SignatureInvalid` and `TrustCurrentnessMismatch`; V1/V2 error/audit codecs
remain unchanged. V3 audit/probe evidence carries only safe trust revision/
digest/source identity, never SPKI, signature, path or raw exception.

## Linux workspace networking V2 governance supplement

Accepted under `ACCEPT_LINUX_WORKSPACE_NETWORK_V2`; proposal SHA-256 `9801a907a540a7ea2ec5a68e2ac197105c4bf5a1b00191c3801e888dded59111`.

This supplement owns only the Linux V2 changes assigned to this document. For V2 it supersedes the conflicting first-release Windows-only, blanket loopback-denial, V1 broker and discovery clauses; V1/Windows/historical evidence retain their original meaning. It creates no Supported result, migration execution, preserved-database upgrade or release claim. Service registration, cross-command service reuse and preview still require their separate exact contract and acceptance; the full product goal is not reduced. DID 1.66 owns the closed technical definitions.

#### 6. 资格和正式装配

- provider 探测只报告事实，不能自行产生 Supported。精确主机 build、provider/
  capability 版本、profile×network、规则和实际产物摘要必须与受信 registry 和
  qualification manifest 一致；受信来源继续使用现有 P5 authority/source/high-water
  机制。Linux 不伪造 Windows signed-helper 证据。
- 必须验证真实文件、namespace、未授权 socket、网络、资源限制、进程树停止及
  崩溃恢复；不以命令退出零或工具存在替代。
- 新安装默认使用完成资格的隔离执行模式。条件不满足时明确报告未完成命令执行
  安装，不自动提权、不退回 TrustedLocal，也不把仅文件功能称为交付完成。
- 配置仍是启动快照；更新、主机/产物漂移、过期或缺失证据导致不可用，不能通过
  CLI/环境变量/模型输出强制宣称 Supported。既有安装不被后台静默切换。

##### 8.4 受信 Linux 资格材料

P5 registry entry 的现有字段与 canonical codec 不变；新 row 的
enforcementRuleSetDigest 必须等于 8.1 模板摘要，精确元组不得从旧 row 推导。
新增 protected source 只读方法 `readLinuxSandboxQualificationEvidence(ref)`：
输入只能是 registry 的 blob SHA-256 引用，输出规范 manifest 原字节或 unavailable，
不能接受模型提供的文件路径、公钥或自定义 verifier。缺少该可选方法时不支持 V2。

Linux manifest version=2 的规范键序为：version,providerId,providerVersion,
capabilityRevision,osFamily,osBuild,profile,networkMode,networkPolicyCodecVersion,
enforcementRuleSetDigest,validatedLimits,artifactHashes,cases。其余标量使用对应
registry/domain 类型及 closed 值；validatedLimits 使用现有 SandboxPolicyLimitsV1
的完整字段/顺序。artifactHashes 是按 UTF-8 role 唯一排序的
`{role,sha256}` 数组；role 集合精确为 adapter-runtime,adapter-source,bwrap,
qualification-control,relay-runtime,relay-source,systemctl,systemd-run。路径由安装产物
和受信 host 配置固定，manifest 不携带任意可执行路径。每个摘要为实际完整文件
字节的 SHA-256 小写值；不能仅哈希版本字符串。

cases 是按 caseId UTF-8 排序的 `{caseId,verdict,evidenceRef}`，verdict 仅为 PASS，
evidenceRef 必须是对应完整资格结果的 `blob:sha256:<lowerhex>`；没有自引用。
必需 caseId 集合精确为：artifact-drift,cancel-before-spawn,cancel-running-tree,
dns-mixed-denied,dns-rebinding,env-secret-absent,file-ro,file-rw,file-outside-denied,
host-loopback-denied,namespace-escape-denied,output-bound,private-target-denied,
process-limit,public-https,raw-network-denied,readonly-sharing,resource-cpu,
resource-memory,same-namespace-tcp,socket-outside-denied,timeout-tree。
Restricted 另必须包括 restricted-allow,restricted-deny；Disabled 不允许公共出站，
其 public-https 项替换为 disabled-egress-denied。每项为真实控制测试，不接受模拟
支持能力替代；完整 ordinary install/real-model/双 Workspace 验收另由第 7 节负责。

manifest 摘要必须等于当前受信 registry row 的 qualificationEvidenceRef；
manifest 的全部元组必须逐项相同。每次 capability 和 effect admission 核对当前
source/high-water、主机及实际产物字节；请求限制不得超过经过测试的 validatedLimits。
独立离线资格/安装流程可生成并明确安装材料，daemon/provider 自己不能签发 row，
不能把运行中的 probe success 自动写成 Supported。Windows 信任/签名源保持不变。

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

#### 7. P5 生产组合根与单一运行时上下文契约（归属 P5/01）

1. **闭环 `KP-019`：生产组合根剥离测试替身**：
   - `apps/single-workspace` 生产依赖、`provider-registry.table.ts` 与默认模型目录彻底移除 `@arbor/provider-fake`、`@arbor/provider-testecho`、`TrustedLocalProcessPortLive` 及 `"model-fake"` 默认回退；测试替身仅允许存在于 `@arbor/testkit` 与测试专用组装入口，防止进入生产 `pnpm deploy --prod` 或发行包。
2. **单一运行时上下文强制绑定与模式解锁（B5）**：
   - 启动器（`start-user.mjs` / `start-local.mjs`）与组合根将 `ARBOR_DATA_DIR`、`ARBOR_DB`、`ARBOR_CONFIG`、`ARBOR_SANDBOX_AUTHORITY_DIR`、`ARBOR_BLOB_DIR` 作为同一运行时上下文联合派生并校验；当显式指定数据库或配置上下文时，`sandbox-authority-default` 与 `provider-config` 严禁静默回退至宿主机 `~/.local/share` 或 `./arbor.config.json`（缺失即 fail-closed 报错）。
   - 移除 `model-setup` 将 `"Disabled"` 永久写入 `arbor.config.json` 的缺陷；生产默认在环境合格时自动进入 `NativeOsSupportedOnly` + `WorkspaceWrite × Enabled`，支持 `/api/v1/environment/recheck` 动态恢复。
   - `BlobStorePort` 锚定 `${ARBOR_BLOB_DIR}`（严禁 `/tmp/arbor-blobs`），独立验证器临时目录锚定 `${ARBOR_DATA_DIR}/verification-runs`（闭环 `KP-017`）。
3. **Linux Network V2 资格测试项增量更新（B2）**：
   - 在既有 V2 资格测试集合基础上，补齐 `v1.0.0` 新增行为的真实受控验证用例：沙箱私有目录路径型 `AF_UNIX` 互通放行、共享只读挂载 `S_IFSOCK` 拦截、IPv4 与 IPv6 公网 `:443`、公开软件源 HTTP `:80`、宿主受信上游代理拨号、按项目 HTTPS Git 凭据注入（且 `$HOME/.ssh` 不可见），以及受控本机预览网关 HTTP + HMR WebSocket 生命周期与停止销毁验证。
