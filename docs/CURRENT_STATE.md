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
- **Permissions and Linux sandbox**: `NativeOsSupportedOnly` (`bwrap` + seccomp) with startup self-heal and fail-closed `Disabled` when qualification fails. Sandboxed processes start with `--clearenv` and a closed environment plan. Grants persist across tasks and restarts; a Child cannot exceed its Parent's ceiling; a human revocation cannot be bypassed by a Parent; remembered permission rules are strictly workspace-local and **not inherited by Children** (code-verified in `workspace-permission-store.ts`, `invocation-authority.ts`, `control-action-authorizer.ts`, `create-child-workspace.ts`). New Workspaces currently start at `WorkspaceWrite × Enabled` + `Ask` (see §4.1).
- **Networking**: Workspace Network V2 proxy (`network-proxy-broker-v2.ts`) for `Restricted` mode enforces explicit HTTPS (`:443`) `destinations` allowlists (blocking non-allowlisted hosts, plaintext HTTP `:80`, loopback, private ranges, link-local and metadata addresses with per-connection DNS re-validation); per-project HTTPS Git credentials; controlled local dev preview.
- **Control plane authentication**: without `ARBOR_SERVER_PASSWORD` / `ARBOR_AUTH_TOKENS`, the daemon issues an ephemeral per-launch `daemon.token`; the browser exchanges it for an `HttpOnly; SameSite=Strict` session cookie. `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` disables this (test use).
- **Tools**: `read`, `list`, `glob`, `grep`, `write`, `edit`, `multi_edit`, `patch`, `delete`, `move`, `shell`, `background_process`, `fetch`, optional `websearch`, `browser`, `code_intelligence`, `load_skill`, `read_artifact`, `read_blob`, `transform`, `assert`, `memory_read` (currently excluded from `WarmMain`/`ParallelReadOnly`, see §4.4), plus MCP tools. `inspect_peer_workspace` is implemented in code but not wired into `BUILTIN_TOOLS`/`BUILTIN_EXECUTORS` (see §4.4); `memory_write` is filtered out of the release catalog.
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

Each row names the roadmap slice (`V4-S1`–`V4-S4`), tracking GitHub Issue, current behavior and v4.0 target, aligned 1:1 with `docs/design/03-detailed-implementation-design.md` §9 and GitHub Milestones (`V4-S1`–`V4-S4`). For the complete external interface reconciliation matrix (commands, tools, HTTP/WS routes, SQLite tables, settings, `03 §10` parameters and >=25% source spot-checks), see [`docs/reports/v4-interface-reconciliation.md`](reports/v4-interface-reconciliation.md).

> **Verified already satisfied (Issue #412)**: Child Workspaces do **not** inherit remembered permission rules (`workspace_permission_rules` queries filter strictly by exact `workspace_id`, ancestor walks never read parent rules, and `CreateChildWorkspace` copies zero rules).

### 4.1 `V4-S1` Controlled default network ([Milestone #8](https://github.com/marcas-G/Arbor/milestone/8))

| Slice | Issue | Current behavior | v4.0 target |
|---|---|---|---|
| `V4-S1` | [#424](https://github.com/marcas-G/Arbor/issues/424) | New Workspaces start at `WorkspaceWrite × Enabled` (host network) | Start at `Restricted` (HTTPS `:443` only, plaintext HTTP `:80` rejected per decision Appendix B R5); host network only by explicit grant |
| `V4-S1` | [#425](https://github.com/marcas-G/Arbor/issues/425) | `Restricted` proxy already enforces an explicit HTTPS (`:443`) `destinations` allowlist (blocking non-allowlisted hosts and plaintext HTTP `:80`), but has no preset domain list, interactive Domain approval card (300 s timeout -> HTTP 403), per-Workspace remembered domains, or `Bypass` public pass-through | Domain list (`Preset ∪ ledger destinations ∪ remembered domains`, HTTPS `:443` only); new domains need approval in `Plan`/`Ask`, pass in `Bypass` |
| `V4-S1` | [#426](https://github.com/marcas-G/Arbor/issues/426) | `fetch` allows any public URL | Shares the sandbox domain list and per-mode rules |
| `V4-S1` | [#427](https://github.com/marcas-G/Arbor/issues/427) | `AuthorizeWorkspaceSandbox` locks full human revocation (`state === "Revoked"`), but does **not** lock partial human tightening (`origin.kind === "Human"` narrower `Granted` head), has no `sshAgentForwarding` field, and `RevokeWorkspaceSandboxAuthorization` does not clear remembered domains | Extend existing `WorkspaceSandboxAuthorization` ledger (single authority per Issue #411 R1; no parallel `WorkspaceNetworkGrant`) with `sshAgentForwarding: boolean`, a human-tightening lock preventing Parent re-widening on any dimension, effective domain union (`Preset ∪ ledger destinations ∪ remembered domains`), and clearing remembered domains on full revocation |
| `V4-S1` | [#428](https://github.com/marcas-G/Arbor/issues/428) | Host SSH agent is mounted whenever the Workspace is `Enabled` and `SSH_AUTH_SOCK` exists | Mounted only under an explicit `sshAgentForwarding = true` grant |
| `V4-S1` | [#429](https://github.com/marcas-G/Arbor/issues/429) | Abstract `AF_UNIX` sockets reachable under `Enabled` | Blocked by seccomp |
| `V4-S1` | [#430](https://github.com/marcas-G/Arbor/issues/430) | Git `receive-pack` (push) through the proxy is not distinguished | Requires approval in `Ask` |
| `V4-S1` | [#431](https://github.com/marcas-G/Arbor/issues/431) | Approvals cover commands, MCP tools and workspace formation via split `ResolveExecutableApproval` / `ResolveControlApproval`; no `Domain` approval; `workspace_permission_rules` has no `rule_kind`, `match_mode`, `target_pattern` or `expires_at`; `action_approvals` has no 5-way approval kind column | Introduce unified `ResolveApproval` (preserving `expectedRevision`, `Command: Exact\|Prefix`, `Domain: Exact`, `Tool: Exact`, non-rememberable `Scope`/`Formation`, and clean in-flight upgrade handling) and schema migration extending `workspace_permission_rules` (with optional `expires_at`) and `action_approvals` (legacy command retirement & UI cutover complete in `V4-S4`) |

### 4.2 `V4-S2` Protected paths and control-plane hardening ([Milestone #9](https://github.com/marcas-G/Arbor/milestone/9))

| Slice | Issue | Current behavior | v4.0 target |
|---|---|---|---|
| `V4-S2` | [#432](https://github.com/marcas-G/Arbor/issues/432) | `.git/hooks`, `.git/config`, the `core.hooksPath` directory and `.arbor/` are writable inside the sandbox; fs write tools only block `.git` and host Git calls do not pass `core.hooksPath=/dev/null` | Read-only in every sandbox; tools reject them with `workspace/protected-path`; host Git operations pass `core.hooksPath=/dev/null` |
| `V4-S2` | [#433](https://github.com/marcas-G/Arbor/issues/433) | `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` is honored by every build, and non-loopback `0.0.0.0` binding is still permitted when auth is configured | Production bundles refuse `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1` and restrict control-plane listening to loopback |
| `V4-S2` | [#434](https://github.com/marcas-G/Arbor/issues/434) | Sandbox environment is closed (`--clearenv`), but no dedicated test proves the token file and daemon `ARBOR_*` variables never reach a sandbox, verifier copy, hook, MCP server or browser | Regression test required across all child-process boundaries |
| `V4-S2` | [#416](https://github.com/marcas-G/Arbor/issues/416) | `executable-tool-handler/handler.ts:157` skips the read-only guard when `isVerifier === true` (and `runtime-permission-modes.test.ts:453` asserts `verifierWrite` succeeds), leaving independent verifier write rejection relying solely on `TurnProfile` | Enforce runtime defense-in-depth rejecting all source-write tools for `IndependentVerifier` and guard cognitive zero-sharing (`loadSemanticCpuPromptContext`) |

### 4.3 `V4-S3` Extension governance ([Milestone #10](https://github.com/marcas-G/Arbor/milestone/10))

| Slice | Issue | Current behavior | v4.0 target |
|---|---|---|---|
| `V4-S3` | [#435](https://github.com/marcas-G/Arbor/issues/435) | Repository plugins, hooks, MCP servers, skills, `.arbor/rules` and `.arbor/MEMORY.md` load only when the directory is trusted; no content fingerprint; no `SetProjectExtensionTrust` command | Executable extensions need trust **and** re-confirmation when their content fingerprint changes (via `SetProjectExtensionTrust`); instruction texts (including repository skills, `.arbor/rules`, `.arbor/MEMORY.md`) always load as untrusted text |
| `V4-S3` | [#436](https://github.com/marcas-G/Arbor/issues/436) | Repository items (plugins, hooks, MCP, skills) override user-level items with the same ID | User-level wins across all extension types; repository duplicates are ignored with a UI hint |
| `V4-S3` | [#437](https://github.com/marcas-G/Arbor/issues/437) | Plugin manifest `agents` is counted but has no effect | Ignored with a "not supported" hint |
| `V4-S3` | [#438](https://github.com/marcas-G/Arbor/issues/438) | Extension execution provenance (`domains/09 §2.5`) is mostly unimplemented: `tool_invocations` has no source/fingerprint columns; MCP drops `pluginId` and hardcodes `source: "Project"`; `allow`/`warn` and webhook hooks are not durably audited; `load_skill` records no source root or file SHA-256 (verified in Issue #412) | Record extension ID, source (`user`/`repo`/`pluginId`) and version/content fingerprint in both execution cards and durable audit records for every MCP, hook, skill and plugin execution |
| `V4-S3` | [#439](https://github.com/marcas-G/Arbor/issues/439) | User global instructions are capped at `4000` chars in `agent-preferences.json` (no `hostConfigDir/.arbor/MEMORY.md` `16 KiB` loader); `POST /api/v1/settings/migrate` overwrites existing files without returning a skipped list (`domains/09 §2.1, §3.3`) | Support `16 KiB` user global instructions file and make migration non-destructive with an explicit skipped-files list |
| `V4-S3` | [#440](https://github.com/marcas-G/Arbor/issues/440) | Cron runs use the Workspace's own mode (including `Bypass`) and perform zero FinOps budget check (`daemon-automation-runners.ts:107-262`) | Effective mode capped at `Ask` (`senderKind: "Schedule"`); enforce FinOps budget cap; approvals become pending items |
| `V4-S3` | [#441](https://github.com/marcas-G/Arbor/issues/441) | No global "disable all schedules" switch | One-click disable |
| `V4-S3` | [#442](https://github.com/marcas-G/Arbor/issues/442) | Cron expressions are evaluated in UTC | Time zone stored with each schedule (default host local) |
| `V4-S3` | [#418](https://github.com/marcas-G/Arbor/issues/418) | `DEFAULT_DREAMING_GUARDRAIL_POLICY.enabled` defaults to `true` (`dream-policy.ts:8`), running automatic Dreaming before explicit user opt-in | Align default opt-in with `02 §4.5` / Invariant 10 (user explicitly enables Dreaming) |
| `V4-S3` | [#443](https://github.com/marcas-G/Arbor/issues/443) | Schedules, run history, notification delivery and trust registry live in JSON files | Stored in the database (next schema) |
| `V4-S3` | [#444](https://github.com/marcas-G/Arbor/issues/444) | Destination checks differ per feature: model endpoints accept HTTPS or loopback; notification webhooks accept any HTTPS host (including metadata addresses) or `http://localhost`; webhook hooks and remote MCP reject loopback and private ranges even when configured by the user (see also [#398](https://github.com/marcas-G/Arbor/issues/398)) | One rule by origin (`ModelControlled` / `UserSetting` / `RepoConfig`): user-level settings may use loopback and LAN; repository config is public-only; metadata and link-local are always blocked |
| `V4-S3` | [#445](https://github.com/marcas-G/Arbor/issues/445) | `browser` is classified `net:read` / `Idempotent` (allowed in `Plan`) | `shell:exec` / `NonIdempotent`; disabled in `Plan` |

### 4.4 `V4-S4` Convergence and cleanup ([Milestone #11](https://github.com/marcas-G/Arbor/milestone/11))

| Slice | Issue | Current behavior | v4.0 target |
|---|---|---|---|
| `V4-S4` | [#446](https://github.com/marcas-G/Arbor/issues/446) | Planner exposes `merge_child`, `spawn_agent`, `wait@3`, `update_plan@1`, `select_current_work@1`; `propose_workspace` accepts `initialPrompt`; `prompt-assets.ts` still instructs `spawn_agent`; `CreateChildWorkspace` does not create the initial `Work` in the same transaction | Retire `merge_child`, `initialPrompt`, `spawn_agent` (Issue #411 R4: remove from catalog & prompts, fail closed directing to `dispatch_executor(ParallelReadOnly)`, keep historical replay, add concurrent `ParallelReadOnly` functional test) and legacy control tools; create initial `Work` atomically; merging goes through `review_delivery` only |
| `V4-S4` | [#447](https://github.com/marcas-G/Arbor/issues/447) | Tool exposure drifts: `inspect_peer_workspace@1` is implemented but unwired from `BUILTIN_TOOLS`/`BUILTIN_EXECUTORS`; `workspace_memory_read@1` and `memory_read@1` are absent from `WarmMain`/`ParallelReadOnly`; `assert@1` is tagged `shell:exec`/`NonIdempotent` and stripped in `Plan`; `IndependentVerifier` exposes extra read-only tools beyond `03 §4.1` | Align runtime tool catalog and per-role exposure strictly with `03 §4.1–§4.2` and `domains/05 §1` |
| `V4-S4` | [#448](https://github.com/marcas-G/Arbor/issues/448) | No `RequestWorkRework`, `MergeWorkspaceToParent` or `AddWorkspacePermissionRule` commands; `ResolveExecutableApproval`, `ResolveControlApproval`, `GrantPermission`, `RevokePermission` and `DecideSandboxPolicy` remain active in backend & Web UI (`InlineApprovalCard`, `WorkspaceFilePermissionForm`, `GrantPermissionForm`, `DecideSandboxPolicyForm`); `RecordDecision` still serves `FormationProposal` (`Approve\|Reject\|Modify`) | Add canonical commands; retire legacy commands to read-only decode compatibility (Issue #411 R2/R3); migrate active unexpired `WorkspaceAgent`-scoped `PermissionGrant` rows into `workspace_permission_rules` (preserving `1h/8h/24h/permanent` via optional `expires_at`; keep unused `HumanPrincipal`/`Execution` rows read-only); cut over Web UI forms and remove `DecideSandboxPolicyForm`; finalize `RecordDecision` disposition |
| `V4-S4` | [#449](https://github.com/marcas-G/Arbor/issues/449), [#417](https://github.com/marcas-G/Arbor/issues/417) | 8 `/api/v1/*` domain-mutating routes bypass `CommandGateway` (`merge-to-parent`, `verify mode:command`, `session-action`, `blockers/dismiss`, `clarifications`, `verifications/abandon` [with Schema 61 trigger bug [#417](https://github.com/marcas-G/Arbor/issues/417)], `outcome-unknown/resolve-fallback`, `memory/{dream,index,topics}`); `CompactSessionContext`, `ClearRootConversation`, `TriggerWorkspaceDream`, `UpdateWorkspaceLongTermMemory`, `AnswerClarificationQuestion` and `ProduceChangesetDeliverable` are not registered in `CommandHandlerRegistry`; `AssignWork.requireVerification` & `AcceptWorkOutcome` parent-integration verification exemption are unimplemented; `WS /ws` still accepts `view`/`command` RPC; `/host-workspace/ide-bridge` lacks `/api/v1/workspaces/:id/ide-bridge`; `GET /project-resources` still returns `conversationOnlySupported: true` | Converge domain-mutating endpoints onto `CommandGateway`, fix [#417](https://github.com/marcas-G/Arbor/issues/417), wire missing canonical commands/fields, restrict `WS /ws` to invalidation frames, add `/api/v1/workspaces/:id/ide-bridge` and clean up `conversationOnlySupported` |
| `V4-S4` | [#450](https://github.com/marcas-G/Arbor/issues/450) | Web terminal (`v1-workspace-terminal-handlers.ts`) stores recent command results only in an in-memory `Map` (max 100 entries, lost on restart) with zero durable per-command / exit-code audit (verified in Issue #412) | Persist every Web terminal command and exit code to durable audit (`domains/07 §2`) |
| `V4-S4` | [#451](https://github.com/marcas-G/Arbor/issues/451) | `memory_write` implementation remains in the codebase (filtered from the catalog) | Deleted |
| `V4-S4` | [#452](https://github.com/marcas-G/Arbor/issues/452) | Design-chain terms differ from code identifiers | Plain terms in docs; code renames optional, see `docs/design/implementation/00-naming-conventions.md` |

### 4.5 `V4-S4` Pending removal ([Milestone #11](https://github.com/marcas-G/Arbor/milestone/11))

The following product features are scheduled for removal in **`V4-S4`** (decision D15). They are backend-only today and have no workbench UI:

| Slice | Issue | Current behavior | v4.0 target |
|---|---|---|---|
| `V4-S4` | [#453](https://github.com/marcas-G/Arbor/issues/453) | Legacy Best-of-N arena route (`/host-workspace/arena`, `v1-batch4-platform-handlers.ts:40`) | Removed |
| `V4-S4` | [#453](https://github.com/marcas-G/Arbor/issues/453) | Legacy in-product eval harness route (`/host-workspace/evals`, `v1-batch4-platform-handlers.ts:41`) | Removed |
| `V4-S4` | [#453](https://github.com/marcas-G/Arbor/issues/453) | Prompt manifest inspector concept (no HTTP route exists today; `model_context_manifests` table remains used by provider recovery & backup) | Do not expose an inspector route/UI; keep recovery/backup table internal |

The repository's own `benchmarks/` development harness is unaffected.

---

## 5. Architecture and Engineering Governance

- **Package DAG**: enforced by `tests/architecture/package-dag.test.ts`, with `0` runtime circular dependencies (`rev-dep circular --ignore-type-imports`).
- **CI gates** (`.github/workflows/ci.yml` + `codeql.yml`): `plan`, `static` (Biome lint, `tsc -b` + `tsconfig.test.json`, `pnpm architecture`, `pnpm test:manifest`, design-chain verification, doc-link verification, semantic naming and 800-line source gates), `build`, sharded unit tests with V8 coverage, `@arbor/web` build/tests, sharded functional tests, `functional-ui` (Playwright), `health`, `Arbor CodeQL`, converged under `Arbor Merge Gate`.
- **Architecture audit**: generated reports in [`docs/reports/architecture-audit/README.md`](reports/architecture-audit/README.md).
- **Design gaps**: the v4.0 gaps in §4 are accepted design work, not open Design Gaps. Any newly found conflict with `docs/design/**` is recorded as a Design Gap and resolved through manual governance.
