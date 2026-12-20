# Architecture

Updated: 2026-12-20
Design chain: `docs/design/00`–`03` and `docs/design/implementation/domains/01`–`09` at v4.0 (verified against `docs/design/v4-baseline-manifest.json`). The design chain is ahead of the code in several areas (default network, protected paths, extension governance, retirement of `merge_child`); this map describes the code as it is, and [`CURRENT_STATE.md`](CURRENT_STATE.md) §4 lists each gap. Design-chain terms map to the code identifiers used below through `docs/design/implementation/00-naming-conventions.md`.
This document serves as a navigational map of the current implementation and does not alter frozen design contracts.

---

## Semantic-CPU, Sandbox Initialization & Independent Verification Notes

- **Dual-LLM Semantic-CPU & Dreaming Memory (`v3.0`–`v3.1`)**: Workspaces execute through a `Planner` + `WarmMain` Semantic-CPU kernel backed by durable `cpu_warm_sessions` state, content-addressed `.blobs` registers, Two-Tier Dreaming Memory consolidation (`WorkspaceDreamingService`), and structured Parent-controlled `merge_child` integration.
- **Workspace Sandbox Baseline**: On qualified Linux hosts passing exact qualification checks (including bounded internal Linux sandbox auto-self-heal on startup), Project/Workspace initialization establishes the bounded `WorkspaceWrite × Enabled` capability inside the Workspace's resource boundary (default `Ask` mode) so routine Work and daemon restarts do not re-prompt. Unqualified hosts fail closed in `Disabled` mode. This baseline is never a second human identity and does not bypass per-Execution policy binding.
- **Independent Verification & OS Delivery Gate**: Both Work-level Independent Verification and the OS-enforced External Independent Verifier Delivery Gate (`changeset_digest` dedup, bounded auto-rework) use an isolated temporary copy under `${ARBOR_DATA_DIR}/verification-runs` with read-only tools plus test `shell` only (never source-write tools). `adapters/sandbox-local/src/verification-input-copy.ts` handles descriptor-anchored input capture, source re-validation, hashing, and cleanup; `verification-command-environment.ts` binds canonical identity, full authorization provenance, read-only tool boundaries, and host qualification material under scoped lifecycle management. Safe-stop reads enforce canonical execution-bound identity checks while preserving workspace-scoped Attention, and `HumanIntervention` consumption clears stale self-verification waits on the same Work without mutating prior Verification ownership or verdicts.

---

## High-Level Structure

```text
                              ┌──────────────────────┐
                              │      apps/web        │
                              │ React + Query + UI   │
                              │ Tailwind + Radix     │
                              └──────────┬───────────┘
                                         │ HTTP / WS
                              ┌──────────▼───────────┐
                              │ apps/single-workspace│
                              │ composition + daemon │
                              └──────┬───────┬───────┘
                                     │       │
                  ┌──────────────────▼─┐   ┌─▼──────────────────┐
                  │ application/runtime│   │ projection-runtime │
                  └─────────┬──────────┘   └─────────┬──────────┘
                            │ ports                  │ ports
                  ┌─────────▼────────────────────────▼──────────┐
                  │                 ports                         │
                  └─────────┬────────────────────────┬──────────┘
                            │                        │
                  ┌─────────▼──────────┐   ┌────────▼───────────┐
                  │ domain semantics   │   │ adapters            │
                  │ no infrastructure  │   │ SQLite/provider/... │
                  └────────────────────┘   └────────────────────┘
```

---

## Local Launcher & Web UI Architecture

`scripts/cli/start-user.mjs` is the user-facing background launcher. Standard `arbor` / `arbor open` invocations store the database in the OS user data directory automatically. When no database exists yet, the launcher invokes an isolated offline `schema-upgrade` subprocess (`fresh`) before starting the daemon. Project directories are selected inside the Web UI rather than inherited from the launcher's working directory. `ARBOR_DB`, `--data-dir`, `ARBOR_PROJECT_ROOT`, and `--project-root` are intended for advanced deployments, presets, or tests. Initialization reports and manifests remain alongside the database; the `v3.1.0` daemon requires exact Schema `61` (non-destructively upgraded from the `arbor_release_lineage` `v1.0.0` Schema `59` and `v3.0.0` Schema `60` baselines). Foreground development startup (`scripts/dev/start-local.mjs` / `pnpm start`) requires a pre-initialized database.

The launcher verifies source/build digests to decide whether a rebuild is needed and queries `/runtime` to verify Arbor identity, database fingerprint, build digest, and process identity (diagnostic metadata only, not business authority or readiness). On Linux, stop operations also verify `/proc` start ticks and entrypoint paths to reject reused PIDs. First-run model setup uses a dedicated host write boundary limited strictly to live connectivity verification, private credential persistence, and controlled reload (historical decision: `git:0a6b0e39:docs/decisions/2026-11-14-first-run-model-setup.md`; arbitrary config writes are rejected).

In `apps/web`, server state lives in TanStack Query caches while WebSockets carry invalidation signals only. Both initial authenticated connection and reconnect refresh active views to close the race window between HTTP reads and WS subscription; invalidation frames never write business data directly into caches.

The Web UI is built with Tailwind CSS utilities, project-owned shadcn-style primitives under `components/ui/**` (`components.json`, `@/` alias resolved identically by TypeScript and Vite), and theme aliases reusing `tokens.ts` / `tokens.css` (without Preflight). Long layout utility recipes live in sibling `*.styles.ts` files scanned by Tailwind at build time, with no runtime CSS-in-JS library.

Radix `Dialog`, `DropdownMenu`, and `Tabs` own focus management, keyboard navigation, and accessibility semantics for sheets, mobile menus, and Workspace tabs. Tab selection remains URL-driven (arrow keys move focus, `Enter` selects). Legacy CSS Modules and component-global styles are removed; global stylesheets retain only reset, tokens, utility layers, and accessibility/reduced-motion rules. `lib/utils.ts` class merging recognizes Arbor font-size, spacing, and shadow aliases explicitly so utilities such as `text-small` are never stripped as colors.

`AppRouter` dynamically imports pages per route with Suspense fallbacks inside the content region while keeping the navigation shell mounted.

---

## First-Release Runtime Boundaries

Arbor's first release targets a local single-user Linux coding agent. Installers bundle the daemon, Web assets, and CLI commands so ordinary users never pass `ARBOR_DB`, `ARBOR_PROJECT_ROOT`, or internal ports. On first launch, users configure a real model provider and select a host project directory; without a valid provider, only setup and diagnostics are accessible.

The user data directory consolidates SQLite, durable blobs (`<database>.blobs`), `.project-directories`, backups, and upgrade records. Production writes all new durable blobs adjacent to the database (overridable via `blobRoot` across both `BlobStore` and retention). Compatibility reads validate and copy legacy temporary files when present.

Linux process execution is a first-class capability wired from the Composition Root with qualified filesystem, network, environment, resource, stop, and process-tree boundaries (`NativeOsSupportedOnly`). Unqualified environments fail closed to `Disabled` and never fall back to test-only `TrustedLocal`.

Outbound networking is consolidated in **Linux Workspace Network V2** (`apps/single-workspace/src/transport/network-proxy-broker-v2.ts`): each Workspace/Execution bridges via a private Unix domain socket to the host proxy broker, supporting end-to-end client-verified TLS `CONNECT` (`:443`, IPv4/IPv6), public package-registry HTTP (`:80`), host upstream proxy chaining, and per-project controlled HTTPS Git credential injection while blocking all private, loopback, link-local, and metadata addresses as well as host `~/.ssh`. Legacy V0/V1 TLS MITM experimental components (`pref64-discovery.ts`, `network-tls-authority.ts`, `network-socket-broker.ts`) have been retired. Local dev preview forwarding is provided by `workspace-preview-gateway.ts` on isolated `127.0.0.1` origins with control-plane credential headers stripped.

Dependency flow stays strictly `composition → transport → domain` and adapter binding types; adapters never import `apps/*`, instead receiving per-Execution socket/helper paths and owning their cleanup.

Native Effect cancellation finalizers wait for the exact systemd unit's process group and broker to exit; early cancellation before unit creation rejects `not-found` while clients remain active, and process/network cleanup failures remain defects rather than benign `Unavailable` outcomes. Running executions propagate durable `stop_requested_at` through a standard `AbortController` into Provider Runtime.

Isolation prioritizes preventing cross-Workspace interference across resource scopes, write ownership, process trees, temporary state, and local services, keeping standard native tooling compatible without relying on TLS interception (historical decision: `git:0a6b0e39:docs/decisions/2026-11-15-workspace-isolation-priority.md`; active specification: [`docs/decisions/2026-11-29-v1-backend-product-decisions.md`](decisions/2026-11-29-v1-backend-product-decisions.md) §2).

---

## Module Dependencies (Package DAG)

Allowed direct internal dependencies enforced by `tests/architecture/**` and `tests/architecture/package-dag.ts`:

| Module | Allowed Direct Internal Dependencies |
|---|---|
| `domain` | none |
| `ports` | `domain` |
| `application` | `domain`, `ports` |
| `model-context` | `domain`, `ports` |
| `agent-runtime` | `domain`, `ports`, `application`, `model-context` |
| `execution-runtime` | `domain`, `ports`, `application`, `agent-runtime` |
| `provider-runtime` | `ports` |
| `tool-runtime` | `domain`, `ports` |
| `projection-runtime` | `domain`, `ports` |
| `api-contracts` | `domain` |
| `adapters/*` | `domain`, `ports` |
| `apps/*` | Composition root; wires required packages and adapters |

Additional invariants:

- Runtime packages depend on `ports`, never concrete adapters;
- Adapters never depend on `application` or runtime packages;
- Projections never participate in permission decisions;
- All authoritative state mutations flow through Application Commands;
- Cross-package deep imports are forbidden;
- `model-context` never depends directly on `tool-runtime` or `agent-runtime`;
- Production packages never depend on `testkit`.

---

## Circular Dependencies & Feedback Loops

The package DAG permits zero circular edges. Architecture tests reject undeclared edges, deep imports, `Runtime → Adapter`, and `Adapter → Runtime` dependencies, and `rev-dep circular --ignore-type-imports` enforces `0` runtime cycles.

Domain-level feedback loops operate strictly across ports, durable facts, and explicit transaction boundaries—never via in-memory callbacks that bypass persistence:

```text
Execution → Agent Step → Action → Observation → next Agent Step
Work → Verification → Acceptance / Rework → Work
Dependency wait → Delivery → satisfaction → wake → Work
Domain event → Projection → User Command → new Domain event
```

---

## Where Cross-Cutting Business Logic Lives

### Permissions, Approvals & Action Execution

- `packages/domain`: Legal shapes for permissions, scopes, and targets;
- `packages/application`: Authority resolvers, Grant/Revoke commands, command authorization;
- `packages/agent-runtime`: Control-action visibility and decoding;
- `packages/tool-runtime`: Executable action approvals, sandbox admission, and effect settlement;
- `apps/single-workspace`: Composition of Workspace, Execution, resource, and host configuration facts;
- `apps/web`: Inline approval and rejection forms.

### Verification & Completion

Verification spans domain states, application commands (start, evidence recording, verdict, retry, acceptance), execution/agent runtime verifier execution, SQLite stores, projections, and Web UI diff/acceptance views without introducing invalid package edges.

### Project Resource Registration

Production entrypoints support two compatible directory-binding paths:

```text
Startup environment  → path-free compatible Profile list
Manual path / browse → /project-directories
                     → validate, optionally create leaf directory, persist atomically
                     → append to host in-process reference table
Both                 → Profile reference in CreateProject
                     → Gateway receipt check
                     → in-memory reference resolution
                     → in-transaction duplicate-binding check for new directory refs
                     → Project/Workspace commit
                     → ownership activation & Attention projection
```

`project-directories.ts` persists directory registrations inside the private `.project-directories` directory adjacent to the database and only allows resolution after durable publication. Filesystem checks and leaf-directory creation occur outside Application transactions so commands never perform raw filesystem I/O. `/projects` exposes paths derived from persisted Root Workspace boundaries for local display/copy; model actions, profile lists, and command receipts never accept raw paths (historical decision: `git:0a6b0e39:docs/decisions/2026-11-11-project-directory-selection.md`).

### Parent/Child Communication & Resource Isolation

Parent/Child coordination spans two complementary chains that must stay distinct:

```text
Formation → independent Workspace + WorkspacePrimary Session
          → independent Work / Agent Loop / Context
          → Inbox / Message / ChangesetDeliverable / Dependency
          → Independent Verification → atomic AcceptWorkOutcome (completes Work in one transaction)

Isolation → Root Workspace: ProjectRootDirect
          → Child Workspace: IsolatedGitWorktree | IsolatedSnapshotCopy (${ARBOR_DATA_DIR}/workspaces/<wsId>/tree)
          → ResponsibilityScope boundary guard + atomic Child → Parent changeset merge
          → ReadOnlySubagent (`spawn_agent`): strictly read-only mount, no write tools or shell
```

Communication commands live in `packages/application` (formation, message, delivery, dependency), control-action decoding in `packages/agent-runtime`, persistence in `adapters/persistence-sqlite`, and formation/scheduler/wake orchestration in `apps/single-workspace`. `CreateChildWorkspace` creates the Child's Workspace and `WorkspacePrimary` Session in one transaction; Parent/Child messages and deliveries enter each side's Inbox rather than appending directly to another Workspace's Session.

Isolation and delivery span `packages/domain/src/{workspace,resources}.ts`, `packages/application/src/commands/{create-child-workspace,produce-deliverable,accept-complete}.ts`, and the sandbox adapters. Legacy `OwnershipRegion` (`allow minus exclusions`) is retired for new writes and retained strictly for read-only historical compatibility and cleanup in `packages/application/src/ownership-wiring.ts` and SQLite adapters. `AcceptWorkOutcome` writes `Acceptance`, enforces the Child changeset scope guard/merge, and completes the `Work` atomically in a single SQLite transaction (retiring the legacy async `completionConsumerDaemon`).

### Crash Recovery

Recovery is coordinated by the composition recovery loop across durable facts owned by Execution leases, Provider handoffs, `AgentLoopStep`, `ToolInvocation`, Command receipts, Approvals, Verifications, and Projections.

Conversation response admission coordinates `packages/application/src/conversation-response-runtime.ts` (via `CommandGateway`), `packages/execution-runtime/src/commands/admit-execution.ts` (binding Execution, Attempt, and Job in one transaction), and `apps/single-workspace/src/production.ts` plus checkpoint adapters on startup and periodic recovery. For interrupted `Active Execution + Queued Job + missing Attempt` half-states, recovery terminates the old Execution, records `AdmissionInterrupted`, and moves the Job to `NeedsAttention`. Users can retry explicitly via `ResumeConversationResponse` with incremented Attempt/Execution identities; unknown responses are never silently replayed (historical decision: `git:0a6b0e39:docs/decisions/2026-11-14-conversation-response-resend.md`).

### Offline Local Backup & Restore

Backup maintenance commands in `scripts/cli/start-user.mjs` invoke `user-data-backup.ts`, combining Node `node:sqlite` `backup()`, cross-process OS maintenance locks, and Application `reconcileRestoredLeases`. Maintenance commands bypass model control actions, never upgrade the schema, and cover SQLite, `.blobs`, and `.project-directories` under a single lock.

The `backup.json` manifest records relative paths, byte lengths, and SHA-256 digests; verification validates file integrity, SQLite consistency, foreign keys, and recognized content references (distinguishing content addresses from provider continuations and plain text such as `Deliver` summaries). Restore targets a fresh, non-existent directory, writes an incomplete guard marker until completion, invalidates old worker incarnations, and advances the lease generation so the next startup runs standard crash recovery. `user-data-restore-guard.ts` enforces this in production composition and launcher diagnostics. Scope and commands are documented in [`docs/guides/BACKUP_RESTORE.md`](guides/BACKUP_RESTORE.md).

---

## High-Fan-In Shared Interfaces

- **`CommandGateway` & Command Registry**: Single authoritative write boundary for Web UI, agent control actions, consumers, recovery, and system orchestration. Any change to receipt schemas or idempotency semantics affects all callers.
- **Repository Ports**: `ProjectRepository`, `WorkspaceRepository`, `WorkRepository`, `ExecutionRepository`, `SessionRepository`, `CommandStore`, approval stores, and verification stores shared across application, runtimes, projections, and composition.
- **`api-contracts`**: Stable product boundary between backend DTOs, `Problem` payloads, command receipts, and `@arbor/web`.
- **`ActionCall` / `ControlTool` / `ToolInvocation`**: Identity (`callRef`, `invocationId`) and observation bindings shared across model context, runtimes, providers, and recovery replay.
- **SQLite Schema & Migration Descriptors**: Runtime startup, offline upgrader, manifests, test database factories, and functional tests require exact schema version and descriptor hashes (`Schema 61` in `v3.1.0`; `Schema 59` / `arbor_release_lineage` `v1.0.0` public upgrade baseline).

---

## Settings, Extensions & Background Activities

| Concern | Code location |
|---|---|
| MCP server, plugin bundle and hook configuration stores (user level in the host config directory, repository level under `.arbor/`) | `apps/single-workspace/src/settings/mcp-and-plugins.ts` |
| MCP client and tool bridge; remote MCP address checks | `packages/tool-runtime/src/mcp/`, `apps/single-workspace/src/runtime/mcp-tool-bridge.ts`, `apps/single-workspace/src/transport/v1-mcp-ssrf.ts` |
| Lifecycle hook execution (command hooks through `SandboxProcessRunner`, webhook hooks) | `packages/tool-runtime/src/hooks.ts`, `apps/single-workspace/src/runtime/lifecycle-hooks-runtime.ts` |
| Skills discovery and management | `apps/single-workspace/src/settings/skills-store.ts` |
| Project instructions loading (`AGENTS.md`, `CLAUDE.md`, `MEMORY.md`, `.arbor/rules`, `.arbor/MEMORY.md`) and migration from other tools | `apps/single-workspace/src/settings/workspace-customization-loader.ts`, `apps/single-workspace/src/settings/project-memory.ts` |
| Trusted project directories | `apps/single-workspace/src/settings/trusted-project-directories.ts` |
| Cron schedules and human-initiated Pull Requests | `apps/single-workspace/src/runtime/cron-and-git-pr.ts` |
| Cron runner and notification webhook dispatcher | `apps/single-workspace/src/runtime/daemon-automation-runners.ts` |
| Dreaming settings; scheduled automatic backups | `apps/single-workspace/src/settings/dreaming-settings.ts`, `apps/single-workspace/src/maintenance/scheduled-auto-backup.ts` |

---

## Tracked Structural Debt & Evolution Priorities

1. **Composition Root Size**: `apps/single-workspace/src/composition.ts` and production wiring aggregate many services and startup policies. Continue extracting cohesive Layer factories without leaking adapter dependencies into runtimes.
2. **File-Level Complexity Hotspots**: Complexity concentrates in key orchestration modules (`packages/agent-runtime/src/model-decision.ts`, `apps/single-workspace/src/runtime/control-actions.ts`, `packages/tool-runtime/src/runtime.ts`, `adapters/persistence-sqlite/src/attention-projection.ts`), whereas small replaceable adapters like `worker-local` represent intentional Port boundaries and must not be merged into core runtimes. Continue splitting cohesive boundaries incrementally under `scripts/governance/check-source-lines.mjs`.
3. **Active vs. Legacy Compatibility Paths**: Keep `legacy-directive-handlers.ts`, legacy codecs, adoption migrations, and recovery shims strictly read-only, audit-only, or fail-closed; architecture tests prohibit re-registering them as new-write entrypoints.
4. **Migration & Fixture Synchronization**: Keep schema version, descriptor sets, manifests, and upgrade tests synchronized through machine-checked single sources of truth.
5. **Local Single-User vs. Future Multi-Principal Boundary**: Keep loopback restriction enforced until explicit Project visibility resolution is designed and approved.
6. **Web Bundle Discipline**: Route-level code splitting keeps the main entry chunk below the 500 kB Vite warning threshold; optimize future bundles based on measured load cost rather than raising thresholds.
7. **Network Boundary Separation**: Model provider APIs, sandboxed commands (`network-proxy-broker-v2.ts`), local dev preview (`workspace-preview-gateway.ts`), built-in `net:read` tools (`fetch`, `websearch`), and deferred `v1.1+` surfaces (Agent browser, MCP) remain strictly decoupled so permissions and credentials never cross boundaries.

---

## Linux Environment Installation & Sandbox Policy Binding Chain

### Standalone Linux Environment Setup

`check-environment` / `install-environment` / `reinstall-environment` (surfaced via `arbor sandbox check` / `arbor sandbox setup`) run outside the daemon. `transport/linux-sandbox-checks.ts` exercises the production `bwrap`/systemd supervisor, network broker, and DNS resolver against fixed temporary resources, emitting a candidate manifest only when all checks pass. `transport/linux-environment-install.ts` invokes the checker directly (never trusting external `Supported` flags), serializes installation with `proper-lockfile`, stages artifacts on the same filesystem, and publishes source/high-water/evidence atomically (backing up and restoring prior authority on re-qualification failure).

### Workspace-Scoped Sandbox Authorization & Revocation Ledger

- **Tool Grants**: Durable workspace tool grants (`fs:write`, `shell:exec`) flow through the Authority Resolver → `CommandGateway` → `PermissionGrantRepository` → SQLite `permission_grants`, verifying active Workspace/project/lifecycle/revision and trusted time inside transactions.
- **Sandbox Authorization Ledger**: `domain/workspace-sandbox-authorization` → `ports/WorkspaceSandboxAuthorizationStore` → SQLite adapter and application provenance readers enforce that only the current authorization head grants capability, corrupted/revoked heads never fall back to prior entries, and user revocations on a Child Workspace can only be lifted by explicit user re-authorization (never overridden by a Parent). `allocate_workspace_sandbox` is exposed via typed `AgentAction` strictly for direct Child references within Parent ceilings.
- **Per-Execution Policy Binding**: Internal `BindWorkspaceSandboxPolicy` binds the system origin, current Workspace authorization revision, and trusted host fields to the exact Execution/Episode (`result v3` / `v2` policy events). Before execution and inside `admitEffect`, SQLite re-validates the full authorization chain (head, Parent, lifecycle, resources, policy revision) in a single transaction, and file tools honor revocation and `ReadOnly` ceilings regardless of historical `fs:write` grants.
