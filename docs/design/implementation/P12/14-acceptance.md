# P12 — 14 Acceptance / Exit Criteria

**Authority:** DID v1.14 §11 P12, G1–G8, phase state; P12 completion blockers; P12 contract set `01`–`10`, `12`, `13`; P11 `00` (acceptance/closure pattern), P11 `06`/`13`; `planning/results/P8.result.md` (consumer-loop daemon wiring).
**Status:** DRAFT for unrelated baseline clauses; Native OS Sandbox conformance addendum accepted under `ACCEPT_NATIVE_OS_SANDBOX_CONVERGENCE_V1`.

## 1. Acceptance story (deterministic)

One end-to-end story proving the production/extensibility plane (doc set `01`–`10`, `12`, `13`):

```text
1.  plugin registered (PluginId/PluginVersion/PluginSdkApiVersion) + Project tool
    explicit registration (content/version-bound)                     -> `01`
2.  unregistered project tool not visible/invocable                   -> `01`
3.  Authority Resolver produces trusted fact for a governance command
    (External Stop path) without mutating canonical state             -> `02`
4.  SecretStorePort resolves a SecretRef; no material in any durable
    or observable surface                                             -> `03`
5.  observable usage derived from real facts; unknown cost = Unknown  -> `04`
6.  StorageScaleAssessment yields a verdict; DurabilityEnvelope declared
    + restore drill executed                                          -> `05`
7.  remote worker submits a fenced ExecutionOrigin mutation; control plane
    commits it in one transaction; no worker DB access                -> `06`
8.  ToolCatalogPort resolves model-facing ToolDefinition; compiled request
    carries real description/schema/version                           -> `07`
9.  each §8.16A dimension D1–D6 drives a violation → Interrupted(RuntimeSafetyStop),
    Work Open; reset on the stated trigger                            -> `08`
10. region encoding convergence: resolver output matches frozen object
    encoding; narrow invalidation reachable                           -> `09`
11. transport renders api-contracts DTOs; forwards a Command; no direct
    canonical write; recovery/consumer daemons wired; Search recorded as
    an out-of-v1 deferral (P10-owned, unfrozen semantics; transport
    mechanism only)                                                    -> `10`
12. real provider adapter + model catalog + ModelCapabilityPort replace the
    fakes; a non-read/patch/shell tool runs the unchanged P4 pipeline  -> `12`
13. Information Trust Plane tags DataOnly fragments and canRaiseAuthority is
    enforced at the context boundary; operating envelope measured     -> `13`
```

## 1A. RAI-DG-02 mandatory qualification matrix

The accepted V2 package requires every item below before implementation or
release closure. State tests use fresh SQLite; process tests use a real daemon,
public commands, real process termination and zero test retry.

1. Each closed terminal kind creates one hold after the first failed Work
   Execution and zero second same-revision Execution/Provider request.
2. Exact S2 sequence: prior conversation/tool success, then RequestRejected;
   prove one terminal Attempt, one failed Execution, one hold/Attention and no
   loop.
3. Kill before/after final Attempt settlement, failed ProviderTurn commit,
   Step `SettlementProposed`, and Execution settlement; every partial prefix
   creates no guessed hold/admission.
4. RateLimited, ProviderUnavailable and StreamInterrupted negatives cover
   eligible retry, retry-budget exhaustion and deadline exhaustion; none
   creates the terminal source regardless of final Execution reason.
5. Output repair, ContextUnsatisfiable, denied action, RuntimeSafetyStop,
   OutcomeUnknown and P17 response failure retain their existing owners.
6. Missing/duplicate/conflicting Step, Turn, Attempt, Manifest, taxonomy,
   occurrence time and Episode facts return bounded integrity failure, zero
   admission and no guessed identity.
7. Child/parent/sibling, other Work/revision/Workspace/Project and non-Work
   Episode failures do not cross-hold.
8. Authorized DirectionGuidance Steer `r→r+1` preserves contract/evidence,
   makes old presentation inactive and admits at most one `r+1` Execution;
   kill before/after Steer commit.
9. Query-derived P10 Attention/Work Detail and scheduler classification share
   one canonical snapshot; unrelated ACK/rebuild/restart cannot weaken the
   gate. Hundreds of equivalent historical rows deduplicate to one row.
   Steer, CompleteWork and CancelWork lifecycle presentation are covered.
10. Work remains Open absent authorized terminal governance; no automatic
    Cancel/Complete/Verification/Acceptance/WorkWait/timer/Permission/Sandbox/
    ResourceBoundary/provider-config mutation occurs.
11. Public API, UI, logs and result files expose only closed code/fixed summary
    and bounded identities; no provider body/request, reasoning, credential,
    prompt, resource path or transport metadata leaks.
12. Independently qualify the provider request compatibility/reasoning
    round-trip defect; a passing hold does not make real S2 pass.
13. Focused P2/P3/P6/P7/P9/P10/P12 suites, `pnpm check`, complete-coverage
    release functional, package and real S2 all pass on one committed
    candidate.
14. Synchronize two independent SQLite connections and two daemons around
    terminal settlement, Work admission and Steer; prove commit-order
    linearization, zero same-revision admission and at most one new-revision
    Execution.
15. Read a disposable copy of the retained 617-failure fixture, or generate an
    equivalent hundreds-of-repetitions fixture; prove one hold/Attention with
    no source rewrite, and bounded integrity presentation for malformed
    variants.

## 2. Exit criteria

1. `pnpm check` green (lint + typecheck + architecture + test).
2. Plugin SDK/SPI + compatibility policy + Project-tool registration/trust implemented (`01`).
3. Authority Resolver production plane implemented; produces exact-bound facts; no mutation/approval/tool (`02`).
4. `SecretStorePort` / `SecretRef` + real adapter; no-leak invariant holds (`03`).
5. Observability/health/usage plane implemented; derived-only; unknown cost ≠ 0; pricing versioned (`04`).
6. `StorageScaleAssessment` + `DurabilityEnvelope` / backup / RPO-RTO / restore drill (`05`).
7. Remote Worker transport/identity boundary; single-writer preserved; no direct DB (`06`).
8. `ToolCatalogPort` model-facing resolution; no placeholders (`07`).
9. §8.16A D1–D6 complete with all eight evidence facets (`08`).
10. Region-encoding convergence; narrow invalidation reachable (`09`).
11. Transport shells bind `api-contracts`; no view-semantics reinterpretation; recovery/consumer daemons wired; Search remains a P10-owned out-of-v1 deferral (no Search surface; transport binding only if/when P10 freezes a Search view contract) (`10`).
12. Real provider adapter + model catalog + `ModelCapabilityPort` implementation; non-minimal tools via `ToolDefinition` + `ToolExecutor` seam, P4 pipeline unchanged (`12`).
13. Security hardening enforced (Information Trust Plane, sandbox trajectory) + declared operating envelope with measurement method (`13`).
14. All P12 completion blockers mechanically evidenced; no open P12 Design Gap.

## 3. Test-ID mapping (E-21)

Each exit criterion and each completion blocker maps to a test file + test name.
Mechanical evidence only; mirrors the P11 `p11-acceptance` / `p11-closure` pattern.

### 3.1 Exit criteria → tests

| EC | Criterion | Test file | Test name |
|---|---|---|---|
| EC-1 | `pnpm check` green | repo gate | `pnpm check` (lint + typecheck + architecture + test) |
| EC-2 | Plugin SDK/SPI + registration/trust (`01`) | `tests/p12-plugin-sdk.test.ts` | "compat MAJOR mismatch → PluginCompatibilityError; project tool requires explicit registration" |
| EC-3 | Authority Resolver production plane (`02`) | `tests/p12-authority-resolver.test.ts` | "resolver produces exact-bound facts; no CommandGateway/mutation/approval/tool path" |
| EC-4 | SecretStorePort / SecretRef + adapter (`03`) | `tests/p12-secret-store.test.ts` | "resolve typed failures (missing/inaccessible/expired); no SecretMaterial leak" |
| EC-5 | Observability/health/usage (`04`) | `tests/p12-observability.test.ts` | "derived-only; unknown cost ≠ 0; pricing versioned" |
| EC-6 | StorageScaleAssessment + DurabilityEnvelope + snapshot pruning/retention (`05`) | `tests/p12-storage.test.ts` | "checked-in artifact verdict ∈ {SQLiteSufficient, PostgreSQLRequired}; measurements cover every declared envelope dimension; `assessStorage(envelope,[])` → `InsufficientEvidence` (negative test only); restore drill evidence; RPO/RTO declared; snapshot pruning: pruned-but-referenced refused (typed), unreferenced pruned, canonical records untouched" |
| EC-7 | Remote Worker transport/identity (`06`) | `tests/p12-remote-worker.test.ts` | "mediated mutation = fence+mutate+resolve+event one tx; no worker DB; stale incarnation rejected" |
| EC-8 | ToolCatalogPort model-facing (`07`) | `tests/p12-toolcatalog.test.ts` | "real description/schema/version resolved; no placeholder in compiled request" |
| EC-9 | §8.16A D1–D6, including accepted P12-DG-01 D2/D4 producer and semantic-fingerprint qualification (`08`) | `tests/p12-runtime-safety.test.ts`; focused P3 producer/fingerprint tests below | "each dimension drives Interrupted(RuntimeSafetyStop), Work Open; shared progress resets D2/D4; request/action fingerprints and pre-network admission are exact" |
| EC-10 | Region-encoding convergence (`09`) | `tests/p12-region-encoding.test.ts` | "resolver emits frozen object encoding; narrow invalidation reachable without re-wrapping" |
| EC-11 | Transport shells (`10`) | `tests/p12-transport.test.ts` | "renders api-contracts DTOs; forwards Command; no canonical write; daemons wired; Search deferral recorded (no query semantics invented)" |
| EC-12 | Real providers/tools (`12`) | `tests/p12-providers-tools.test.ts` | "real adapter + catalog + capability replace fakes; non-minimal tool through unchanged P4 pipeline" |
| EC-13 | Security/performance (`13`) | `tests/p12-security-performance.test.ts` | "DataOnly enforced via canRaiseAuthority; sandbox guarantees; envelope measured" |
| EC-14 | Blockers evidenced; no open Design Gap | `tests/architecture/p12-closure.test.ts` | "every P12 blocker mapped; no open planning/gaps/P12-*.md" |

### 3.1A Architecture suites (F10)

These architecture tests are part of EC-1 (`pnpm check`) and the closure gate:

| Target | Test file | Assertion |
|---|---|---|
| allow-list reconciliation (G8/DF-16, `01`) | `tests/architecture/package-dag.test.ts` | no `verification-runtime` entry; `environment-resolver-local` / `sandbox-worktree` edges reconcile to `domain, ports` only (DID §10.4.1) |
| observability boundaries (`04`) | `tests/architecture/p12-observability-boundaries.test.ts` | no scheduler / tool-admission import of the observability module; scheduler/admission `R` channels exclude telemetry |
| package-DAG + closure invariants (`14`) | `tests/architecture/package-dag.test.ts`; `tests/architecture/p12-closure.test.ts` | package DAG holds; CI-1..CI-7 asserted; every `planning/gaps/P12-*.md` absent or `CLOSED` |
| P11 residual amendments (TR-1 + G8/DF-16, `05`/`01`) | `tests/architecture/p11-closure.test.ts` (amended) | `advanceAnchor` absent from the ports public surface; adapter edges reconciled |

### 3.2 Completion blockers → tests

| # | Blocker | Test file | Test name |
|---|---|---|---|
| B1 | region-encoding correctness fix | `tests/p12-region-encoding.test.ts` | "resolver output resourceSpaceId ∈ {filesystem,database,external}, normalizedRegion object" |
| B2 | ToolCatalogPort inherited contract correction | `tests/p12-toolcatalog.test.ts` | "ToolCatalogPort returns model-facing projection; compiler emits no placeholder" |
| B3 | full §8.16A Runtime Safety closure | `tests/p12-runtime-safety.test.ts` | "D1–D6 each have the eight evidenced facets" |
| B4 | Authority Resolver production plane | `tests/p12-authority-resolver.test.ts` | "no path resolver → CommandGateway / repository write / approval consume / tool invoke" |
| B5 | SecretStorePort / SecretRef + real adapter | `tests/p12-secret-store.test.ts` | "driver no longer hardcodes secretRef; missing secret → SecretNotFound" |
| B6 | observability / health / usage plane | `tests/p12-observability.test.ts` | "no scheduler/admission code path imports telemetry; unknown cost → Unknown" |
| B7 | StorageScaleAssessment + DurabilityEnvelope | `tests/p12-storage.test.ts` | "PostgreSQL adapter absent unless verdict = PostgreSQLRequired; restore drill evidence" |
| B8 | Remote Worker transport / identity boundary | `tests/p12-remote-worker.test.ts` | "remote worker has no DB credential; transport version mismatch → typed rejection" |
| B9 | Plugin SDK / compatibility / trust model | `tests/p12-plugin-sdk.test.ts` | "PluginSdkApiVersion MAJOR mismatch rejected; unregistered project tool not invocable" |

### 3.2A Accepted P12-DG-01 D2/D4 producer qualification

The shared-progress and semantic-fingerprint cases are part of EC-9
qualification under `ACCEPT_P12_DG_01_D2_D4_PROGRESS_CONVERGENCE`; they do not
create a new counter, port field, persistence schema, migration, or P12 closure
claim. Retain the existing gate tests and add the following focused cases:

| Test owner / target | Required oracle |
|---|---|
| `tests/p12-runtime-safety.test.ts` | One `durableProgress=true` clears D2 fingerprints and resets D4 together; false/absent preserves D2 and increments D4; thresholds, restart reset, `MAX_TURNS=24`, and stop settlement stay unchanged. |
| P3 ProviderTurn producer test | Each new Inference, Summary/Native, Conversation checkpoint, and P20 overflow/replacement ProviderTurn uses its operation-kind-scoped existing request hash after compilation and before ProviderRuntime; Stop means zero ProviderRuntime calls; ProviderAttempt retries reuse the admission and only report D1/D5 end observations. |
| P3 AgentAction fingerprint test | Same route/tool and semantically equal JSON arguments with reordered object keys/new callRef yield the same D2 fingerprint; materially changed arguments, route or action name yield distinct fingerprints. No callRef/ProviderTurnId becomes semantic identity. |
| P3 durable-progress producer test | Newly committed successful sourced ToolResult/ControlResult or attributable authoritative mutation sets the shared signal; Failed/Denied/Rejected/Interrupted/OutcomeUnknown and failed persistence fallback do not. ProviderResult/ModelOutput, Step/cursor and P9 recovery/handoff alone are false. |
| P9 replay integration test | A pinned settled-result replay makes no new Provider request or D2/D4 admission; old result/Step/cursor evidence is false. Only a new qualifying action/effect committed while replay is consumed can contribute to the following new ProviderTurn. Reconciliation/unknown-effect precedence remains unchanged. |

The P3 cases may be grouped in focused package test files, but the result must
name each test and map it to this table. Process qualification uses only a
deterministic local fake Provider and disposable state; no real Provider is
required for P12-DG-01.

### 3.3 Closure invariants → architecture test (E-22)

`tests/architecture/p12-closure.test.ts` additionally asserts the cross-phase closure
invariants (`00-contract-index.md` CI-1..CI-7) and that **every `planning/gaps/P12-*.md`
is absent or `CLOSED`** (no open P12 Design Gap may exist at closure).

Two further architecture suites carry the G8/allow-list and observability-boundary
evidence: `tests/architecture/package-dag.test.ts` (allow-list reconciliation: no
`verification-runtime` entry; adapters depend on `domain, ports` only, DID §10.4.1) and
`tests/architecture/p12-observability-boundaries.test.ts` (`04`: no scheduler/admission
import of the observability module; no telemetry in scheduler/admission `R` channels).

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
gaps  every planning/gaps/P12-*.md is absent or marked CLOSED
```

## 4. Completion blocker gate (frozen)

```text
P12 cannot close until every blocker is mechanically evidenced:
region-encoding correctness fix
ToolCatalogPort inherited contract correction
full §8.16A Runtime Safety closure
Authority Resolver production plane
SecretStorePort / SecretRef + real adapter
observability / health / usage plane
StorageScaleAssessment + DurabilityEnvelope
Remote Worker transport / identity boundary
Plugin SDK / compatibility / trust model
```

## 5. Must Not Decide

- No P12 implementation authorization before contracts are frozen (Blocking = 0).
- No weakening of P0–P11 frozen semantics; no distributed consensus.
- No closure while any `planning/gaps/P12-*.md` remains open.

## 6. Verification

```bash
pnpm test p12
pnpm architecture
pnpm check
```

## Accepted Native OS Sandbox conformance gate

T2 provider bring-up is Experimental only. For each declared Supported
provider, P12/14 qualification must prove capability probe, exact admitted
read/write roots, network Disabled/Restricted/Enabled behavior including
DNS/IP pinning, redirect and bypass rejection, environment allowlist, whole
process-tree cleanup, and configured walltime/output/process/memory/CPU
controls. Include macOS Seatbelt, Linux/WSL namespaces/bwrap, Windows MXC and
each elevated/unelevated provider separately, plus container/remote contract
tests where claimed. Missing required evidence is Unavailable, not Supported.
This acceptance gate specifies evidence only; it neither performs provider
implementation nor authorizes release.


## V21 Native Sandbox T2/T3 qualification matrix

Acceptance evidence is per exact provider/version/capabilityRevision/OS build/
profile×networkMode tuple and matching enforcementRuleSetDigest; no independent
profile/mode arrays or inferred tuple is supported. Include canonical closed
registry/evidence codecs, high-water/source rollback/reuse and manifest/artifact
hash validation, all T3 control IDs/results, process-tree crash/kill, exact RO/RW
mounts, environment allowlist and every resource limit. Run each Linux/macOS/
Windows primitive separately. MXC/elevated Windows are probe-only Experimental;
absence of a required AppContainer/Job/broker/reparse control is Unavailable.
Container/Remote remain contract-only.

Network cases cover every fixed IPv4/IPv6 denied prefix, mapped-IPv6 normalize-
then-IPv4 classification, reserved/local/loopback/link-local/private, mixed
A/AAAA rejecting whole resolution, public IP pinning, certificate/SNI/Host
match, broker-only egress, redirect hops zero through five and rejection of six,
downgrade, DNS rebinding, raw IP/UDP/direct DNS/DoH/bypass. Restricted exact
origin and Enabled public HTTPS are qualified separately; Disabled verifies no
DNS/egress. Pref64 tests run a fresh discovery for each resolution/connection,
RFC7050 known answers for all six prefix lengths, explicit no-DNS64 proof for
empty result, malformed/timeout/unknown fail-closed and no pool reuse. T2
probe-only results never establish production Supported. No test may access or
upgrade a preserved database; schema 50 remains unchanged.


Authority/configuration acceptance covers immutable historical
SandboxAuthorityBundleV1 bytes under the strict V1 decoder and current
SandboxAuthorityBundleV2 plus nested issuer/operator/registry canonical
bytes/key order; every unknown/missing/duplicate/alternate string/number/
Principal encoding; sorted unique nonempty human issuer set; stable protected
source identity, ACL/reparse/truncation and atomic replacement; V1-to-V2
offline source/high-water preservation; high-water missing/corrupt/unreadable,
forward jumps, same-revision reuse/change, rollback, source reenrollment and
commit failure. It verifies one immutable snapshot is shared across
Resolver/Gateway after quiesced restart, with zero hot reload/default-allow,
fixed versioned load/rejection/audit ADTs, safe field filtering, and all audit
timestamps using injected GatewayNow.
Authority load, Decide command rejection, P4 provider-unavailable and P10
projection-integrity failures are tested as disjoint closed outcomes; no raw
source path, principal list, OS error, provider diagnostic or secret leaks.

## Accepted V3 producer mapping acceptance cases

Add these cases to the existing TDD/conformance matrix without changing the
V21 owner vectors or adding a schema/migration:

- Complete current ResourceBoundary, not caller-requested subset; canonical
  alias and duplicate collapse, UTF-8 order, identity-collision rejection,
  nonnegative `basisResponsibilityRevision` including zero, and exact
  `ResourceBoundaryDigestV1` revision-0/revision-7 hashes.
- Existing object-valued `SandboxTargetRefV1` remains `targetRef`; exact
  `/fixture/a` and V21 `3156810…`/`a5e1c895…` vectors, plus FileTree,
  GitWorktree, DatabaseNamespace and ExternalResource producer mappings.
  Optional `targetRefDigestV1` is distinct and never substitutes a string
  for the object.
- Deterministic mount materialization: only filesystem regions mount;
  primary managed GitWorktree ID `workspace`; extra region IDs
  `resource-<full-lowerhex-regionIdentityDigest>`; order, duplicate, collision
  and non-filesystem shell ResourceResolutionDenied behavior. Exercise RO,
  WorkspaceWrite exact active ownership and FullAccess unconfined disclosure,
  then separately enforce each tool's pinned required access.
- Exact SandboxAuthorityBundleV2/HighWaterV2/AuthorityAuditRecordV2 key
  order, bytes and subdigest mapping; V1 codecs stay byte-for-byte readable
  only as historical data. V1 source cannot authorize new decisions; V1 to
  V2 offline provision preserves issuer/provider/high-water values and fails
  closed across source/high-water crash boundary. operatorConfig revision and
  digest equal bundle fields/subobject hash; reject every
  `trustedLocalRuntimeVersion` except literal `builtin-v1`.
- Exact Restricted policy vector/hash above; exact Disabled and
  Restricted/Enabled broker-control bytes, including
  `FreshPerResolutionAndConnection`; no independent controls digest. Pref64
  discovery is fresh for every DNS resolution and connection and every
  redirect hop, usable only within that connection handshake, with no
  cross-resolution/connection/pool/hop reuse.
- Every Supported tuple's existing T3 artifact digest binds exact six
  configured limit values plus operatorConfig revision/digest and provider
  tuple; config change requires requalification. No missing maxima field or
  implicit platform-maxima behavior is accepted.
- Audit refs admit only existing stable authority audit ID (or omit if none),
  exact decision CommandId/receipt ref, and exact OsEnforced qualification
  manifest ref; deduplicate/sort/bound and redact publicly. Missing refs are
  omitted; no synthesized IDs or caller/provider diagnostics are accepted.

These cases qualify the accepted V3 producer semantics only. They do not
claim any current host/provider Supported, activate migrations 0049/0050,
upgrade a database, or authorize release.

## Accepted Windows T3-D D2 operator-trust qualification cases

The accepted `T3D-DG-01` proposal
(`ACCEPT_NATIVE_OS_SANDBOX_WINDOWS_OPERATOR_TRUST_V1`, SHA-256
`EAA9430B87462658D7B475C3D469425C5DB2BE0069A4D51634FD9C7FC3BA2039`)
adds these evidence cases to the existing per-tuple T3 matrix. They do not
substitute for any filesystem, network, Job, Stop or broker case above.

- Verify the closed V3 trust-set/HighWaterV3 canonical source under P5 owner,
  ACL, source identity and monotone revision. Operator-only V2→V3 offline
  migration preserves exact V2 source/high-water forensic bytes; interrupt
  before/after atomic commit, missing high-water, rollback, same-revision
  reuse and source replacement all fail closed with no V2 fallback.
- Verify detached sidecar canonical bytes and the exact domain-separated
  Ed25519 message over canonical manifest bytes. Missing, malformed, wrong-
  key, wrong SPKI hash, empty/tampered signature, unknown `keyId`, expired,
  Retiring-for-new-evidence and revoked keys all reject. A manifest- or
  caller-supplied key and a digest-only test callback cannot establish
  operator provenance.
- Verify current source, compiler, actual shipped PE and separate test/control
  artifact hashes, complete T3 matrix, exact registry manifest ref, provider/
  version/capability/Windows build/profile×network/rule-set/configured limits,
  and current trust-set revision at both probe and effect admission. A key
  rotation/revocation advances the protected source/high-water and registry/
  capability revisions; stale policy or cached-green capability cannot launch.
- Verify missing/unreadable/ambiguous trust source, source/high-water drift,
  wrong build and failed reenrollment yield typed Unavailable without key,
  path or exception disclosure. Legacy V2 deployments stay Experimental/empty
  for Windows; no unsigned historical row is retroactively promoted.

D2 signature/source qualification alone does not authorize Supported, a
production helper launch, Restricted/Enabled broker behavior or release.
Independent D4–D6 evidence remains required.

## Accepted Windows T3-D D2 V3 physical qualification cases

`ACCEPT_WINDOWS_T3D_D2_V3_PHYSICAL_CONTRACT_V1` accepts the exact physical
contract in `planning/proposals/native-os-sandbox-windows-t3d-d2-v3-physical-contract-draft.md`
(SHA-256 `2D77149B4C8757C6DC307A1A8C6F0873057E96908E6D77D499BDBBA081254A6F`).
The following cases qualify that contract, in addition to the operator-trust
cases above:

- Assert the *full canonical bytes* and SHA-256 of the TrustSetV1
  (`be159a9cfea6d65bf27b6645f94bbe12efa65b7d7ffe513d53477ed48241ea4d`),
  AuthorityBundleV3 (`5971402bc958c5f99cd1cdeeca95f364e161821945fb05dc0f8ea642d2399954`),
  HighWaterV3 (`deb5867f939177d2a077c780d245aee91e6d4f8b9b9ba71c7b5a0b364fb2f27e`)
  and detached sidecar (`b705caabef17937aa3606ea4fbaa14be3e8670bb3c9955337e57cd6817fe6977`).
  Keep the D1 canonical manifest KAT
  `e502199edae3e7b74c9fe6bd9681d727f537585b99d1b5983bbf9b013b4af234`
  separate. Reject noncanonical key order, whitespace, duplicates, variants,
  wrong identity/provider, invalid SPKI, invalid key cardinality and revoked
  key inconsistencies.
- Verify the exact domain-separated Ed25519 message and key-selection rules.
  Missing or invalid host time, unknown, future, expired, Retiring or revoked
  key, wrong SPKI hash, altered bytes and invalid signature all fail closed as
  typed Unavailable without raw key, signature, path or exception disclosure.
  The injected digest-only test verifier is never production provenance.
- Prove V2→V3 operator cutover at both sides of source write and high-water
  commit with independent-process reads and kill/restart. Preserve exact V2
  forensic bytes; V3-source/V2-high-water mismatch has no V2 fallback.
  A V2 Windows Supported registry row cannot carry into V3: a newer registry
  must remove that status before cutover. Reject rollback, replay, missing
  high-water and same-revision changed bytes.
- Prove rotation/revocation with source, bundle, registry and capability
  revision advances; stale signature, policy or cached-green capability cannot
  authorize effect. Re-read current protected source, sidecar and PE at probe
  and admission, rejecting a change between them. The same immutable current
  V2|V3 authority snapshot reaches P1, P4 and P10; V3 complete-bundle
  revision/digest, not a V2 shadow, bind active decisions.

Record the OS build, source identity, KAT bytes/hashes, crash points and real
process counts in the D2 result. Full `pnpm check` and clean install/package
smoke are required for D2 closure. D2 does not prove D4–D6 helper execution,
filesystem lifetime, Disabled network, Stop or broker gates; Windows remains
Experimental/empty/Unavailable and no Supported tuple is created.

## Linux workspace networking V2 governance supplement

Accepted under `ACCEPT_LINUX_WORKSPACE_NETWORK_V2`; proposal SHA-256 `9801a907a540a7ea2ec5a68e2ac197105c4bf5a1b00191c3801e888dded59111`.

This supplement owns only the Linux V2 changes assigned to this document. For V2 it supersedes the conflicting first-release Windows-only, blanket loopback-denial, V1 broker and discovery clauses; V1/Windows/historical evidence retain their original meaning. It creates no Supported result, migration execution, preserved-database upgrade or release claim. Service registration, cross-command service reuse and preview still require their separate exact contract and acceptance; the full product goal is not reduced. DID 1.66 owns the closed technical definitions.

#### 7. 交付判据与授权边界

下列全部通过，才满足总目标；任何局部实验不替代它们：

1. 同一普通 Linux 发行物，从全新用户数据目录安装，浏览器配置外部真实模型，
   打开真实项目，使用 read/write/patch/glob/grep 定位并修改文件。
2. 普通权限/审批流程中完成公网依赖安装、真实构建和测试，并呈现失败；未配置
   模型不能开始任务，不能预先代办权限或使用 fake Provider。
3. 两个正式 Workspace 联合证明文件/权限/临时状态/相同内部端口互不串扰；
   各自能联网开发，经正式交付和接收协作。
4. 补充指导、停止 A 而 B 继续、命令产生副作用前后 kill/restart；不重复危险效果，
   结果不明明确呈现。后续命令访问本区服务，浏览器预览含 WebSocket 指向正确项目。
5. 普通安装包查看改动、独立验证、人工验收、重启历史保留；备份/恢复及声明支持的
   升级路径有真实证据。当前源码的完整检查、功能和发行资格仍必须单独通过。

本包固定上述行为及第 8 节的联网命令合同。附带 `landing.patch` 是对应 owner 文本的
精确审阅材料。接受并完成一致性复核后，授权对应 Linux 联网命令实现、追加迁移、
普通装配及资格工具开发。服务登记/复用/预览仍须形成后续精确合同；总交付目标
保持不变，不能以本包的局部完成替代。
本包不签发资格、不修改用户数据库、不批准部署或发布。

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

## 2026-11-20 Workspace default execution capability acceptance

Accepted under `ACCEPT_WORKSPACE_DEFAULT_EXECUTION_CAPABILITY`; fixed proposal
`docs/proposals/2026-11-20-workspace-default-execution-capability.md`, SHA-256
`8503d5c2663d3098171c57646b78a8408d5f1a28dc7f3cf3a37f2181fddaed66`.

Add the following release story to the P12 matrix:

1. A clean Linux install completes the exact environment check.
2. Creating/opening a real Project initializes its root Workspace baseline without
   a second Workspace authorization ceremony.
3. The same real model performs file read/write, local command/build/test and
   controlled public HTTPS work inside the Workspace boundary.
4. A second Workspace cannot read or write the first Workspace's resources;
   restart preserves the first Workspace baseline; explicit revoke blocks new
   execution until explicit user restoration.
5. A Work blocked only by missing initialization capability exposes same-Work
   retry after initialization, with a new Execution and preserved blocker history.

This story must run against one clean release artifact and fresh acceptance
database. Fake providers, direct internal routes, pre-created grants and
host execution are not evidence.

## v1.0.0 backend contract alignment supplement (B1–B6)

Accepted under `ACCEPT_V1_BACKEND_CONTRACT_ALIGNMENT`; proposal SHA-256 `9d1e225fb06d585622efb8be45e3ed8d0d84282d1141605993515b66d9ad53c0`.

This supplement owns only the `v1.0.0` backend contract clauses (B1–B6) assigned to this document. It aligns upgrade baselines, Linux Workspace Network V2 + local preview, 12 built-in tools, 4 native provider adapters, dual-axis 3-tier permissions + `OutcomeUnknown` non-replay, and Linux release deliverables without modifying `P13/**`, `P14/**`, or `apps/web/**`.

##### 9.8 P12 发布验收矩阵（归属 P12/14）

在既有验收故事基础上，补充 `v1.0.0` 完整发布验收判据（全部须在同一候选发布 commit 上实证）：
1. **双架构自包含安装与环境就绪**：`Linux x64` 与 `arm64` 自包含 `tar.gz` 在无全局 Node/pnpm 的干净环境下经 `install.sh` + `arbor install-environment` 开箱进入 `NativeOsSupportedOnly` + `WorkspaceWrite × Enabled` 就绪态，支持 `zh-CN` / `en` CLI。
2. **四大原生 Provider L3 实证**：4 个原生协议族分别至少 1 个旗舰真实模型在候选 commit 上通过 L1/L2/Conformance 与完整 L3 实证（若本地测试机缺少在线凭据须如实记录 `NOT_RUN` 并在候选发布环境补齐），生产包零 `provider-fake`/`provider-testecho` 残留。
3. **双 Workspace 联网、预览、权限与恢复**：两个 Workspace 各自独立联网（IPv4/IPv6/`:80`/私有 `AF_UNIX`）且互不串扰；`Ask` 下常规构建测试直通而 `git push` 等外发写被可读审批卡拦截；受控本机预览支持 HTTP 与 HMR WebSocket 且停止即关闭；`OutcomeUnknown` 崩溃/断网后不静默重放；独立验证器在 `${ARBOR_DATA_DIR}/verification-runs` 运行（含活跃 Child 排除项）并完成人工验收。
4. **升级备份与历史封存**：`v1.0.0 -> v1.0.1` 模拟升级自动备份 SQLite + `.blobs`、保留 5 份 / 30 天并能在迁移注入失败时无损保留原库；`SealedReadOnly`、`CreateReplacementWork` 与 `RebindProjectDirectory` 端到端闭环。
