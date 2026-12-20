# Current State (Factual Snapshot)

Updated: 2026-12-20

> This document records what the code on `master` does today and where it stops. The frozen design chain (`docs/design/**`, v4.0) states what the code **should** do; where the two differ, this file is the factual source and §4 lists every known gap. Active defects and roadmap items are tracked in **GitHub Issues** and **Milestones**; historical problem IDs are indexed in [`docs/KNOWN_PROBLEMS.md`](KNOWN_PROBLEMS.md). Release-readiness facts formerly kept in `docs/reports/RELEASE_PROGRESS.md` are merged into §3.

---

## 1. Baseline

| Dimension | Current fact |
|---|---|
| Frozen design chain | `docs/design/00`–`03` and `docs/design/implementation/domains/01`–`09` at **v4.0**, SHA-256 verified by `scripts/governance/check-design-chain.mjs` against `docs/design/v4-baseline-manifest.json`. Change record: [`docs/decisions/2026-12-20-arbor-v4-0-docs-reorganization-network-and-extensions.md`](decisions/2026-12-20-arbor-v4-0-docs-reorganization-network-and-extensions.md). v4.0 is **ahead of the code**; see §4. |
| Last implemented design baseline | v3.1 (`V3.1-S1`–`S3` landed on `master`) |
| Latest release | `v3.2.0` (2026-12-19) |
| SQLite schema | **Schema 61** (`arbor_release_lineage` `v3.1.0`; upgraded non-destructively from `v1.0.0` Schema 59 and `v3.0.0` Schema 60) |
| Public upgrade commitment | Automatic migration from `v1.0.0` onward, with consistent SQLite + `.blobs` backups before migration and non-destructive abort on failure; development schemas 1–58 are outside the commitment |
| Release assets | Linux `x64` and `arm64` self-contained `.tar.gz` bundles + `.sha256`, CycloneDX SBOMs + `.sha256`, `install.sh`, `release-manifest.json`, `SHA256SUMS`, SLSA provenance attestation |
| Issues | **40** open GitHub issues, **6** labelled `priority/p0` (checked 2026-12-20, excluding open PRs; the previous snapshot's figure of 11 was stale) |
| Security scanning | `0` open CodeQL, Dependabot and Secret Scanning alerts as recorded on 2026-12-19 (not re-checked in this update) |

---

## 2. Implemented Capabilities

- **Workspace runtime (v3.0–v3.1)**: every Workspace runs the planner × executor runtime (code module `semantic-cpu`): a planner that never calls tools directly, a warm main executor persisted in `cpu_warm_sessions`, read-only parallel research, tool-free extraction, large-output offloading to `.blobs` with handles, failed-step rollback, an event inbox (`cpu_irq_queue`), session generations (`frontier_epoch`), and idle-time memory consolidation (Dreaming) into `${ARBOR_DATA_DIR}/workspace-memory/`.
- **Workspaces and isolation roots**: Root Workspaces bind to the project directory (`ProjectRootDirect`); Child Workspaces run in an isolated `git worktree` (`IsolatedGitWorktree`) or snapshot copy (`IsolatedSnapshotCopy`). Child delegation runs as structured `Work`.
- **Permissions and Linux sandbox**: `NativeOsSupportedOnly` (`bwrap` + seccomp) with startup self-heal and fail-closed `Disabled` when qualification fails. Sandboxed processes start with `--clearenv` and a closed environment plan. Grants persist across tasks and restarts; a Child cannot exceed its Parent's ceiling; a human revocation cannot be bypassed by a Parent. New Workspaces currently start at `WorkspaceWrite × Enabled` + `Ask` (see §4.1).
- **Networking**: Workspace Network V2 proxy (`network-proxy-broker-v2.ts`) for `Restricted` mode, blocking loopback, private ranges, link-local and metadata addresses with per-connection DNS re-validation; per-project HTTPS Git credentials; controlled local dev preview.
- **Control plane authentication**: without `ARBOR_SERVER_PASSWORD` / `ARBOR_AUTH_TOKENS`, the daemon issues an ephemeral per-launch `daemon.token`; the browser exchanges it for an `HttpOnly; SameSite=Strict` session cookie. `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` disables this (test use).
- **Tools**: `read`, `list`, `glob`, `grep`, `write`, `edit`, `multi_edit`, `patch`, `delete`, `move`, `shell`, `background_process`, `fetch`, optional `websearch`, `browser`, `code_intelligence`, `inspect_peer_workspace`, `load_skill`, `read_artifact`, `read_blob`, `memory_read`, plus MCP tools. `memory_write` is filtered out of the release catalog.
- **Model providers**: native `openai-responses`, `anthropic-messages` and `gemini-generate-content` adapters; local Ollama discovery; first-run connectivity gate; hot reload; per-role routing (Planner, Executor, Dreaming, Compaction, IndependentVerifier); 429/5xx backoff. Legacy chat-completions configuration fails closed.
- **Verification and acceptance**: independent verification in `${ARBOR_DATA_DIR}/verification-runs` with read-only tools and test `shell`; delivery gate with `changeset_digest` reuse and bounded auto-rework; `AcceptWorkOutcome` completes a `Work` atomically.
- **Crash recovery**: two-phase recovery; `OutcomeUnknown` is never replayed automatically; provider terminal failures hold readmission across restarts until the user retries.
- **Settings and extensions (v3.2)**: MCP servers (stdio, streamable HTTP, SSE), Skills, lifecycle hooks (command and webhook), plugins, project memory (`.arbor/MEMORY.md`) with `.claude` / `.cursor` / `.codex` import, role routing, cron schedules, FinOps budgets, notification webhooks, manual version check.
- **Developer aids and integrations**: Web terminal, background processes, LSP / repo map, global search, checkpoints and undo, attachments, human-initiated GitHub PR creation, headless CDP browser, IDE bridge, TUI and headless `arbor run`.
- **Backup and restore**: offline, online and scheduled consistent backups (SQLite online backup API + `.blobs` + directory bindings + workspace memory), SHA-256 verification, retention pruning, clean-directory restore (see [`docs/guides/BACKUP_RESTORE.md`](guides/BACKUP_RESTORE.md)).
- **Web workbench and CLI**: bilingual (English / Simplified Chinese), light/dark Web workbench; CLI `open`, `start`, `stop`, `doctor`, `sandbox`, `models`, `backup`, `verify-backup`, `restore`, `upgrade`, `tui`, `run`.

---

## 3. Release Readiness

| Area | Status | Remaining evidence |
|---|---|---|
| Workspace runtime and long-horizon autonomy | Landed and released (`v3.1.0`) | — |
| Workspaces, isolation roots, atomic acceptance | Landed and released | — |
| Linux sandbox and networking | Landed, including end-to-end Workspace sandbox allocate → bind → native `linux-bwrap` execute → teardown acceptance ([#90](https://github.com/marcas-G/Arbor/issues/90)); clean-host bundle journey with a real provider not yet archived | [#79](https://github.com/marcas-G/Arbor/issues/79) |
| Real providers (three protocol families) | Landed; L3 evidence matrix not yet archived | [#85](https://github.com/marcas-G/Arbor/issues/85) |
| Independent verification and delivery gate | Landed; same-bundle real acceptance pending | [#76](https://github.com/marcas-G/Arbor/issues/76), [#89](https://github.com/marcas-G/Arbor/issues/89) |
| Backup, restore, Schema 59 → 61 upgrade | Landed; release-bundle upgrade drill on a retained `v1.0.0` database pending | [#78](https://github.com/marcas-G/Arbor/issues/78) |
| Web workbench, settings and extensions, CLI | Landed and released (`v3.2.0`) | v4.0 governance gaps in §4.3 |
| CI and security gates | Running (`Arbor CI`, `Arbor CodeQL`, `Arbor Release`) | — |

Follow-up focus: real-provider L3 qualification ([#85](https://github.com/marcas-G/Arbor/issues/85)); cross-restart recovery and parent/child delivery evidence at bundle level ([#76](https://github.com/marcas-G/Arbor/issues/76), [#78](https://github.com/marcas-G/Arbor/issues/78), [#79](https://github.com/marcas-G/Arbor/issues/79), [#89](https://github.com/marcas-G/Arbor/issues/89), [#92](https://github.com/marcas-G/Arbor/issues/92)); structural convergence ([#93](https://github.com/marcas-G/Arbor/issues/93), [#95](https://github.com/marcas-G/Arbor/issues/95)).

---

## 4. v4.0 Design Gaps (design ahead of code)

Each item names the current behavior and the v4.0 target. Items are grouped by the roadmap slices in `docs/design/03-detailed-implementation-design.md` §9.

### 4.1 `V4-S1` Controlled default network

| Current behavior | v4.0 target |
|---|---|
| New Workspaces start at `WorkspaceWrite × Enabled` (host network) | Start at `Restricted`; host network only by explicit grant |
| `Restricted` proxy already enforces an explicit HTTPS `destinations` allowlist (blocking non-allowlisted hosts and HTTP), but has no preset domain list, interactive Domain approval card, per-Workspace remembered domains, or `Bypass` public pass-through | Domain list (preset + remembered per Workspace); new domains need approval in `Plan`/`Ask`, pass in `Bypass` |
| `fetch` allows any public URL | Shares the sandbox domain list and per-mode rules |
| `AuthorizeWorkspaceSandbox` locks full human revocation (`state === "Revoked"`), but does **not** lock partial human tightening (`origin.kind === "Human"` narrower `Granted` head), has no `sshAgentForwarding` field, and `RevokeWorkspaceSandboxAuthorization` does not clear remembered domains | Extend existing `WorkspaceSandboxAuthorization` ledger (single authority per Issue #411 R1; no parallel `WorkspaceNetworkGrant`) with `sshAgentForwarding: boolean`, a human-tightening lock preventing Parent re-widening on any dimension, effective domain union (`Preset ∪ ledger destinations ∪ remembered domains`), and clearing remembered domains on full revocation |
| Host SSH agent is mounted whenever the Workspace is `Enabled` and `SSH_AUTH_SOCK` exists | Mounted only under an explicit SSH-agent grant |
| Abstract `AF_UNIX` sockets reachable under `Enabled` | Blocked by seccomp |
| Git `receive-pack` (push) through the proxy is not distinguished | Requires approval in `Ask` |
| Approvals cover commands, MCP tools and workspace formation via split `ResolveExecutableApproval` / `ResolveControlApproval`; no `Domain` approval; `workspace_permission_rules` has no `rule_kind`, `match_mode` or `expires_at` | Unified `ResolveApproval` (preserving `expectedRevision`, `Command: Exact\|Prefix`, `Domain: Exact`, `Tool: Exact`, non-rememberable `Scope`/`Formation`, and clean in-flight upgrade handling); unified `workspace_permission_rules` with optional `expires_at`; remembered rules not inherited by Children |

### 4.2 `V4-S2` Protected paths and control-plane hardening

| Current behavior | v4.0 target |
|---|---|
| `.git/hooks`, `.git/config`, the `core.hooksPath` directory and `.arbor/` are writable inside the sandbox | Read-only in every sandbox; tools reject them with `workspace/protected-path` |
| `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` is honored by every build | Production bundles refuse to start with it |
| Sandbox environment is closed (`--clearenv`), but no dedicated test proves the token file and daemon `ARBOR_*` variables never reach a sandbox, verifier copy, hook, MCP server or browser | Regression test required |

### 4.3 `V4-S3` Extension governance

| Current behavior | v4.0 target |
|---|---|
| Repository plugins, hooks, MCP servers, skills, `.arbor/rules` and `.arbor/MEMORY.md` load only when the directory is trusted; no content fingerprint | Executable extensions need trust **and** re-confirmation when their content fingerprint changes; instruction texts (including repository skills, `.arbor/rules`, `.arbor/MEMORY.md`) always load as untrusted text |
| Repository items override user-level items with the same ID | User-level wins; repository duplicates are ignored with a UI hint |
| Plugin manifest `agents` is counted but has no effect | Ignored with a "not supported" hint |
| Cron runs use the Workspace's own mode, including `Bypass` | Effective mode capped at `Ask`; approvals become pending items |
| No global "disable all schedules" switch | One-click disable |
| Cron expressions are evaluated in UTC | Time zone stored with each schedule (default host local) |
| Schedules, run history, notification delivery and trust registry live in JSON files | Stored in the database (next schema) |
| Destination checks differ per feature: model endpoints accept HTTPS or loopback; notification webhooks accept any HTTPS host (including metadata addresses) or `http://localhost`; webhook hooks and remote MCP reject loopback and private ranges even when configured by the user | One rule by origin (`ModelControlled` / `UserSetting` / `RepoConfig`): user-level settings may use loopback and LAN; repository config is public-only; metadata and link-local are always blocked |
| `browser` is classified `net:read` / `Idempotent` (allowed in `Plan`) | `shell:exec` / `NonIdempotent`; disabled in `Plan` |

### 4.4 `V4-S4` Convergence and cleanup

| Current behavior | v4.0 target |
|---|---|
| Planner exposes `merge_child` and `spawn_agent`; `propose_workspace` accepts `initialPrompt`; `prompt-assets.ts` still instructs `spawn_agent` | Retire `merge_child`, `initialPrompt` and `spawn_agent` (Issue #411 R4): remove `spawn_agent` from control catalog & system prompts, fail closed with explicit error directing to `dispatch_executor(ParallelReadOnly)`, preserve historical session replay, and add concurrent `ParallelReadOnly` functional test; merging goes through `review_delivery` only |
| No `RequestWorkRework`, `MergeWorkspaceToParent`, `ResolveApproval` or `AddWorkspacePermissionRule` commands; `ResolveExecutableApproval`, `ResolveControlApproval`, `GrantPermission`, `RevokePermission` and `DecideSandboxPolicy` remain active in backend & Web UI (`InlineApprovalCard`, `WorkspaceFilePermissionForm`, `GrantPermissionForm`, `DecideSandboxPolicyForm`) | Add canonical commands; retire legacy commands to read-only decode compatibility (Issue #411 R2/R3); migrate active unexpired `WorkspaceAgent`-scoped `PermissionGrant` rows into `workspace_permission_rules` (preserving `1h/8h/24h/permanent` via optional `expires_at`; keep unused `HumanPrincipal`/`Execution` rows read-only); cut over Web UI forms and remove `DecideSandboxPolicyForm` |
| `memory_write` implementation remains in the codebase (filtered from the catalog) | Deleted |
| Design-chain terms differ from code identifiers | Plain terms in docs; code renames optional, see `docs/design/implementation/00-naming-conventions.md` |

### 4.5 Pending removal

The following product features are scheduled for removal (decision D15). They are backend-only today and have no workbench UI:

- Best-of-N arena (`/api/v1/workspaces/:id/arena`)
- In-product eval harness (`/api/v1/workspaces/:id/evals`)
- Prompt manifest inspector

The repository's own `benchmarks/` development harness is unaffected.

---

## 5. Architecture and Engineering Governance

- **Package DAG**: enforced by `tests/architecture/package-dag.test.ts`, with `0` runtime circular dependencies (`rev-dep circular --ignore-type-imports`).
- **CI gates** (`.github/workflows/ci.yml` + `codeql.yml`): `plan`, `static` (Biome lint, `tsc -b` + `tsconfig.test.json`, `pnpm architecture`, `pnpm test:manifest`, design-chain verification, doc-link verification, semantic naming and 800-line source gates), `build`, sharded unit tests with V8 coverage, `@arbor/web` build/tests, sharded functional tests, `functional-ui` (Playwright), `health`, `Arbor CodeQL`, converged under `Arbor Merge Gate`.
- **Architecture audit**: generated reports in [`docs/reports/architecture-audit/README.md`](reports/architecture-audit/README.md).
- **Design gaps**: the v4.0 gaps in §4 are accepted design work, not open Design Gaps. Any newly found conflict with `docs/design/**` is recorded as a Design Gap and resolved through manual governance.
