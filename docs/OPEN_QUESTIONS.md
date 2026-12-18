# Product Decisions & Resolved Open Questions (Archived)

Updated: 2026-12-18
Status: **All product questions (`Q-001` through `Q-019`), `v2.0` design-chain convergence decisions (`D1`–`D8`), and Design Gaps (`R1-01`, `R1-02`) have been formally decided and closed (`0` open Design Gaps).**

Canonical decision records:
- Design chain `v2.0` convergence decision: [`docs/decisions/2026-12-01-design-v2-convergence.md`](decisions/2026-12-01-design-v2-convergence.md)
- `R1-01` & `R1-02` design-gap resolution: [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md)
- Backend `v1` product decisions: [`docs/decisions/2026-11-29-v1-backend-product-decisions.md`](decisions/2026-11-29-v1-backend-product-decisions.md)
- Frontend `v1` product decisions: [`docs/decisions/2026-11-29-v1-frontend-product-decisions.md`](decisions/2026-11-29-v1-frontend-product-decisions.md)

> **Note:** Entries below record **accepted product decisions**. Remaining implementation or qualification follow-ups are tracked via GitHub Issues (indexed in [`docs/KNOWN_PROBLEMS.md`](KNOWN_PROBLEMS.md)) and [`docs/CURRENT_STATE.md`](CURRENT_STATE.md). Earlier pre-`v2.0` decision memos removed during archive cleanup are cited by immutable Git provenance (`git:0a6b0e39:docs/decisions/...`).

## Confirmed Core Product Premises

- Arbor is an open-source project (MIT) targeting Linux first as a local single-user coding agent, shipping self-contained `x64` and `arm64` release bundles alongside an official one-command installer and environment setup script.
- First release delivers full coding-agent capabilities: file operations, strictly isolated process execution, controlled networking, builds, tests, controlled local dev preview, independent verification, stop, and crash recovery. Arbor never provides an unsandboxed bare-metal mode and does not ship a chat-only product mode.
- Real model configuration is mandatory (missing configuration or failed connectivity checks block task startup). Users manage multi-protocol models and optional search credentials continuously from workbench Settings, and fake providers are never used to represent product capabilities.
- Both the Web workbench and CLI user prompts natively support English / Simplified Chinese switching in `v1.0.0`, without leaking raw internal enum or ticket codes.

---

## Resolved: Q-001 Public Upgrade Baseline Version (2026-11-29)

The first public release is **`v1.0.0`**, whose final SQLite schema (Schema `59`, tracked in `arbor_release_lineage`) establishes the public user database upgrade baseline. Pre-release development schemas are excluded from ordinary user auto-migration commitments. Subsequent releases from `v1.0.0` onward automatically back up the SQLite database and `.blobs` before startup migration or `arbor upgrade` (retaining the latest 5 backups up to 30 days by default), preserving the original database and backup on failure while blocking startup with recovery instructions. See [`docs/decisions/2026-11-29-v1-backend-product-decisions.md`](decisions/2026-11-29-v1-backend-product-decisions.md) §1.

## Resolved: Q-002 Presenting Corrupted or Unprovable Historical Records (2026-11-29)

Fail closed and mark affected `Work` items as **Read-Only Sealed (`SealedReadOnly`)**, preserving original records and audit trails intact. The UI provides a one-click action to create a replacement `Work` from the original goal and strictly prohibits further external side effects on corrupted records. See the backend and frontend decision records.

## Resolved: Q-003 Handling Legacy Projects Without Provable Resource Origin (2026-11-29)

Legacy Projects default to **read-only**, never silently restoring old directory permissions. Users can re-select a real host directory in the UI to establish a fresh binding while keeping prior history and audit logs readable under read-only mode. See the backend and frontend decision records.

## Resolved: Q-004 Public Provider Support Matrix Granularity (2026-11-29)

`v1.0.0` initially shipped four native adapters; starting in `v3.0` (`v3.1.0` current), Arbor consolidated production support onto **three native protocol families**: **OpenAI Responses** (`openai-responses`), **Anthropic Messages** (`anthropic-messages`, also serving Anthropic-compatible endpoints such as DeepSeek, Qwen, GLM, Kimi, MiniMax, and OpenRouter), and **Google Gemini** (`gemini-generate-content`), while legacy `openai-chat-completions` / `openai-compatible` was removed and fails closed on config load. Each protocol family qualifies at least one flagship model with real L3 evidence labeled **Verified**; custom or newly released models that pass live connectivity checks outside the official L3 list are clearly marked **Experimental** and permitted after explicit user confirmation. See the backend and frontend decision records §1 and §4 and [`docs/CURRENT_STATE.md`](CURRENT_STATE.md).

## Resolved: Q-005 Installer Auto-Update Policy (2026-11-29)

`v1.0.0` performs no silent background daemon self-replacement and no default background telemetry. Upgrades are user-initiated via CLI `arbor upgrade` (with automatic pre-upgrade stop and backup) or the manual **Check for Updates** button and guidance in Web Settings. See the backend and frontend decision records.

## Resolved: Q-006 Open-Source License — MIT (2026-11-14)

The project owner selected the MIT license on 2026-11-14 (historical record: `git:0a6b0e39:docs/decisions/2026-11-14-mit-license.md`). Release bundles must include Arbor's MIT license along with licenses for the bundled runtime and third-party dependencies.

## Resolved: Q-007 First-Run Model Setup & Ongoing Management (2026-11-14; Extended 2026-11-29)

First-run flow: select protocol family and real model → verify live connectivity → persist to private local credentials → hot-reload into the workbench. `v1.0.0` Settings adds ongoing multi-model management, switching, and API key rotation. See historical record `git:0a6b0e39:docs/decisions/2026-11-14-first-run-model-setup.md` and [`docs/decisions/2026-11-29-v1-frontend-product-decisions.md`](decisions/2026-11-29-v1-frontend-product-decisions.md) §1.

## Resolved: Q-008 Strict Isolation With Controlled Networking (2026-11-14)

First release retains strict OS isolation while supporting controlled networked development—neither unsandboxed local execution nor disabling networking as a substitute for isolation is accepted. See historical records `git:0a6b0e39:docs/decisions/2026-11-14-strict-isolation-with-network.md` and `git:0a6b0e39:docs/decisions/2026-11-15-workspace-isolation-priority.md`.

## Resolved: Q-009 Concrete Network Support Scope (2026-11-29)

Formally approved **Linux Workspace Network V2**: `v1.0.0` supports same-sandbox loopback TCP and sandbox-private path Unix domain sockets, public HTTPS (IPv4/IPv6 + host trusted upstream proxy chaining) and public package-registry HTTP `:80`, per-project controlled HTTPS Git credentials (never forwarding host `~/.ssh`), and controlled local dev preview port forwarding. Raw Git SSH (`:22`) and explicit host/corporate intranet allowlisting are deferred to `v1.1`. See [`docs/decisions/2026-11-29-v1-backend-product-decisions.md`](decisions/2026-11-29-v1-backend-product-decisions.md) §2.

## Resolved: Q-010 Built-In Tool Surface for First Release (2026-11-29)

`v1.0.0` ships 10 local core tools (`read`, `write`, `edit`, `patch`, `delete`, `move`, `list`, `glob`, `grep`, `shell`) plus 2 built-in network tools (public read-only `fetch` and optional user-keyed `websearch`), while closing exposure of unbacked dynamic custom project tools (`GAP-TOOL-01`). See backend decision record §3.

## Resolved: Q-011 Live Web Search and Page Fetching (2026-11-29)

Included in `v1.0.0`: built-in unauthenticated public read-only `fetch` (blocking intranet/host/`file://` and re-validating every redirect hop) and optional `websearch` (no bundled shared API key; enabled once the user configures their own search provider key, transparently disclosing data destination and validating fetched result URLs independently). See backend and frontend decision records.

## Resolved: Q-012 User Dev Preview vs. Autonomous Agent Browser (2026-11-29)

Split into two decisions: (1) **User-facing local dev preview in the user's own browser is included in `v1.0.0`** (one-way mapping of a specified sandbox port to an isolated `127.0.0.1` origin supporting HTTP and HMR WebSockets, torn down automatically on stop); (2) **Autonomous browser automation for agents driving external websites is deferred to `v1.1+`**. See backend and frontend decision records.

## Resolved: Q-013 MCP and Remote Extensions (2026-11-29)

`v1.0.0` defers local `stdio` MCP and remote HTTP/SSE/WebSocket MCP extensions to `v1.1`, pending equivalent sandbox isolation and dynamic tool-manifest permission governance. See backend decision record §3.

## Resolved: Q-014 Automatic Retry Boundary After Network Failures or Stops (2026-11-29)

Automatic backoff retries are strictly confined to transient model errors/429s (before external side effects) and read-only built-in tools (`fetch`, `websearch`). Any `shell` command or potentially mutating external action entering `OutcomeUnknown` is never silently replayed—even in `Bypass` mode—and always suspends with an Attention item for human confirmation. See backend decision record §5.

## Resolved: Q-015 Outbound Data Control & Workspace Permission Tiers (2026-11-29)

Rather than claiming heavy DLP inspection, Arbor combines a **hard Linux OS sandbox boundary × 3-tier switchable Workspace approval mode (`Plan` read-only / `Ask` default routine-pass + prompt on sensitive or outbound writes / `Bypass` prompt-free autonomy inside the OS sandbox)**. `fetch`/`websearch` read authority is decoupled from `shell` outbound write authority, enabled external services are surfaced in Settings, and inline approval cards display transparent unredacted context (with *"Remember for this Workspace"*). See backend and frontend decision records.

## Resolved: Q-016 Persistence of Workspace Execution Grants Across Tasks & Restarts (2026-11-16 / 2026-11-20)

Workspace execution grants persist across tasks and restarts. On qualified Linux hosts, Workspace initialization establishes the bounded `WorkspaceWrite × Enabled` baseline via `SystemInitialization`. See historical records `git:0a6b0e39:docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md` and `git:0a6b0e39:docs/decisions/2026-11-20-workspace-default-execution-capability.md`.

## Resolved: Q-017 Parent Capability Delegation Within Ceiling (2026-11-16)

A Parent Workspace may explicitly allocate capabilities to a direct Child within the Parent's own current ceiling; requests exceeding that ceiling escalate to the user. See historical record `git:0a6b0e39:docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`.

## Resolved: Q-018 Re-Granting After User Revocation of a Child Workspace (2026-11-16)

User revocations remain in effect until explicitly reversed by the user; a Parent Workspace cannot restore or re-grant revoked Child capabilities. See historical record `git:0a6b0e39:docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`.

## Resolved: Q-019 Command Environment for Independent Verification (2026-11-16)

Independent verification runs against a sandboxed temporary copy under the controlled user data directory (`${ARBOR_DATA_DIR}/verification-runs`), including approved uncommitted edits, without modifying the source Workspace, respecting the Workspace's network boundary, cleaning up the temporary copy upon completion, and retaining verification evidence. See historical record `git:0a6b0e39:docs/decisions/2026-11-16-independent-verification-command-environment.md`.

---

## Resolved & Closed Design Gaps (`v2.0` Design-Chain Consistency Audit, 2026-12-02)

> On 2026-12-02, the Manual Governor formally resolved `R1-01` and `R1-02` into `docs/design/03-detailed-implementation-design.md` (`v2.0`). See [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md). Open Design Gaps awaiting manual governance: **`0`**.

### Resolved: Design Gap R1-01 (`DeliverableId` Prefix & Active Internal ID Set)

- **Resolution (2026-12-02):** Aligned `docs/design/03-detailed-implementation-design.md` §2.1 to the production prefix `del_` (zero breaking change, no data migration) and explicitly documented the active internal event/evidence identifier set (`MessageId`, `ProviderTurnId`, `ToolInvocationId`, `EventId`, `EvidenceId`, `ArtifactId`, `DecisionId`, `PermissionGrantId`).

### Resolved: Design Gap R1-02 (Automatic Backup Manifest Filename)

- **Resolution (2026-12-02):** Aligned `docs/design/03-detailed-implementation-design.md` §7.2 to `backup.json`, matching production code (`apps/single-workspace/src/maintenance/backup-manager.ts`) and [`docs/guides/BACKUP_RESTORE.md`](guides/BACKUP_RESTORE.md).
