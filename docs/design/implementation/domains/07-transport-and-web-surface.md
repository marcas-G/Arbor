# Domain Contract 07 — Dual-Plane Transport & Web Workbench Surface

**Version:** 3.1
**Owner:** `03-detailed-implementation-design.md` §8
**Replaces historical fragments:** `P10/01..07`, `P12/10`, `P13/01..06`, `P14/04..05`

---

## 1. Unified Dual-Plane HTTP & WebSocket Boundary

All HTTP and WebSocket routes enforce strict `Host`, `Origin`, and `Sec-Fetch-Site` validation plus authentication: by default on single-user loopback startup without `ARBOR_AUTH_TOKENS` or `ARBOR_SERVER_PASSWORD` (and without explicit test-only `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1`), the daemon issues an ephemeral 256-bit `${ARBOR_DATA_DIR}/daemon.token` (`0600`, bound to `user:local`), and the CLI launches the browser with `/#token=<hex>`. `SessionContext` captures the credential into React memory, strips the `#token=` fragment via `history.replaceState`, and exchanges it via `POST /auth/exchange` for a server-set `HttpOnly; SameSite=Strict; Path=/` session cookie (`arbor_session=<256-bit sid>` backed by an in-memory per-process session store; `POST /auth/logout` clears and revokes it). Browser JS never touches `document.cookie` or WebStorage for credentials (`P13-007`), while same-origin page reloads, new tabs, and `/ws` upgrades authenticate seamlessly whenever `Authorization` is absent or placeholder `"Bearer local"` (explicit non-placeholder credentials are never overridden). Authenticated `user:local` requests are accepted on `POST /model-setup` on loopback or authenticator-configured non-loopback listeners; `/healthz`, `/readyz`, and `/runtime` remain non-secret local health/identity probes. Transport routes divide cleanly into two planes:

1. **Domain Command & Projection Plane (`/commands`, `/views/:view`, `/ws`)**:
   - **All canonical domain mutations** execute through `POST /commands` → strict `@arbor/api-contracts` schema decode → `CommandGateway` (idempotent receipt replay + `AuthorityResolver` + transactional event append).
   - **All domain read models** execute through `POST /views/:view` → `ProjectionQueryPort`.
   - **WebSocket (`/ws`)** carries view-invalidation notifications only (never authoritative state); initial connect and reconnect always trigger active query revalidation.
2. **Host Configuration & Operations Plane (`/api/v1/*`)**:
   - Owns host-level, file-backed, or streaming operations outside the domain event journal:
     - `/api/v1/settings/*` — multi-protocol model deployments, API key rotation, `websearch` & Git HTTPS credential storage, `trusted-directories` trust registry (`GET`/`POST`/`DELETE`), external service disclosure;
     - `/api/v1/environment/recheck` — live Linux `bwrap`/namespace/seccomp probe refresh;
     - `/api/v1/preview/*` — `127.0.0.1` isolated-origin dev server preview lifecycle;
     - `/api/v1/works/:id/diff` — structured multi-file tree and unified/split diff payload;
     - `/api/v1/maintenance/*` — manual/auto backup listing, missing-blob scan, and click-triggered version check (zero background polling);
     - `/api/v1/workspaces/:workspaceId/mentions`, `/api/v1/workspaces/:workspaceId/customizations`, and `/api/v1/settings/notifications` (and governed `/host-workspace/*` & `/host-config/notifications` web bindings) — read-only workspace `@` mention search, discovered skills/commands catalog, and opt-in notification webhook settings;
     - `/api/v1/workspaces/:workspaceId/attachments/upload`, `/api/v1/workspaces/:workspaceId/files/{tree,read,write,download,archive}`, and `/api/v1/settings/finops` (and governed `/host-workspace/attachments/upload`, `/host-workspace/files/*`, `/host-config/finops` web bindings) — boundary-confined attachment upload, workspace file browsing/download/archive, and configurable token/USD FinOps budget caps;
     - `/api/v1/settings/{mcp,plugins,hooks}` and `/api/v1/workspaces/:workspaceId/{code-intelligence,background-processes,terminal}` (and governed `/host-config/{mcp,plugins,hooks}` & `/host-workspace/{code-intelligence,background-processes,terminal}` web bindings) — MCP server & plugin bundle management, deterministic lifecycle hooks, AST/LSP code intelligence queries, managed background processes, and interactive workspace terminal execution;
     - `/api/v1/settings/{routing,dreaming,ollama,schedules,migrate}` and `/api/v1/workspaces/:workspaceId/{memory,memory/dream,blobs/:blobId,global-search,checkpoints,ide-bridge,git-pr,arena,evals}` (and governed `/host-config/{routing,dreaming,ollama,schedules,migrate}` & `/host-workspace/{memory,blobs,global-search,checkpoints,ide-bridge,git-pr,arena,evals}` web bindings) — role-based model routing (`Planner` / `Executor` / `Dreaming` / `Compaction` / `IndependentVerifier`), Dreaming guardrails toggle & limits, Workspace Memory panel read/edit/delete (`${ARBOR_DATA_DIR}/workspace-memory/<wsId>/` + read-only `WorkingNotes`), manual Dreaming trigger (`TriggerWorkspaceDream`), full `.blobs` inspection for offloaded large outputs, global cross-entity search (`Cmd+K`), step checkpoints & branching, IDE companion bridge, external config migration, Ollama discovery, cron schedules, Git/PR automation, Best-of-N Arena, Prompt Inspector, and Eval Harness execution.
   - Any `/api/v1/*` convenience route that mutates canonical domain state (e.g., permission mode, sealing, replacement work, directory rebind, or `POST /api/v1/workspaces/:workspaceId/verify`) **must delegate internally to `CommandGateway`**, never writing SQLite domain tables or parallel flat-JSON verification stores directly. `GET`/`POST /api/v1/workspaces/:workspaceId/verify` reads and starts canonical `Verification` records in SQLite (`StartWorkspaceVerification(HumanManual)`), retiring `workspace-verify-reports.json`.

---

## 2. Web Workbench Architecture & UX Invariants (`apps/web`)

1. **Tech Stack & Single Primitive Track**:
   - React 19 + TanStack Query + Tailwind v4 + single unified `components/ui/*` primitive layer + Radix UI (`Dialog`, `DropdownMenu`, `Tabs`) + `@arbor/api-contracts` shared `effect/Schema` validation + locked GFM Markdown & syntax-highlighting libraries (raw HTML disabled).
2. **Command Idempotency Safety Lock (`useCommandSubmission`)**:
   - `non-retryable` failures (400/403/409) release `commandId` immediately (`failed-editable`);
   - Network timeouts or uncertain responses enter `retry-locked`, freezing all form inputs so retrying re-sends the exact original `commandId` and payload unless the user explicitly clicks “Abandon & Refill” after refreshing view state.
3. **Workbench Surface & Governance Hierarchy**:
   - `CreateProject` navigates directly to `/p/:projectId` (Root Workbench);
   - **Conversation tab** renders clean GFM Markdown human/assistant turns alongside collapsible Planner micro-instruction & Executor tool cards (displaying deterministic previews for `> 4 KiB` outputs with one-click full `.blobs` expansion); **Transcript tab** renders incrementally paginated structured timelines;
   - **Collapsible Workspace Memory Panel** displays read-only session `WorkingNotes`, full view/edit/delete management of `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/` (`MEMORY.md` index + topic `.md` files), last Dreaming status, and a manual **"Consolidate Memory Now"** trigger;
   - **Unified Independent Verification Cards & Audit Panel**: Delivery turns in the Conversation stream render unforgeable OS-derived verification status badges (`Verified Pass` / `Verification Failed` / `Verification Unknown` / `No Code Changes`), expandable Independent Verifier results, `changesetDigest` cache-hit indicators, and auto-rework round indicators. The inspector Verification panel displays canonical SQLite `Verification` records (`DeliveryGate`, `WorkCompletion`, `HumanManual`) in one unified audit stream with structured criterion results, evidence outputs, a one-click **"Rework from Verification Failures"** handoff, and a manual re-verify button for external IDE edits (retiring the legacy collapsed duplicate record drawer and flat-JSON report viewer);
   - **Settings Extensions** expose the Dreaming auto-consolidation toggle & four-guardrail parameters (idle minutes, daily max runs per workspace, FinOps linkage) plus optional per-role model selectors (`Planner`, `Executor`, `Dreaming`);
   - **Workspace Tree Status** renders `SUSPENDED_WAIT_EXTERNAL` as a calm non-alert waiting badge without emitting a human Attention red dot;
   - **Inline Transparent Approval Card** displays unredacted `command`, `cwd`, and target (masking secrets only) with 3 actions: *Approve Once* (resuming WarmMainExecutor in-place), *Remember for Workspace*, *Reject with Feedback* (returning feedback to Planner);
   - Lightweight confirmations (Stop, Bypass opt-in, Archive) use centered `Dialog`; rich governance workflows (natural-language Steer, Diff + Verifier log Acceptance, Workspace Permissions) use right-hand `Sheet` drawers;
   - Self-healing cards cover all 4 blocking states: Linux sandbox repair, `OutcomeUnknown` disposition, Provider/network in-place retry, and `SealedReadOnly` / `LegacyUnknown` recovery.
4. **Dual-Theme & Bilingual (`zh-CN` / `en`) Accessibility**:
   - **Light / Dark (“Deep Forest Dark”) / System** theme toggle meeting WCAG 2.1 AA contrast, with CJK fallback on `--arbor-font-mono` (eliminating `□□□` tofu glyphs) and `>= 24×24px` interactive targets;
   - Complete type-safe `zh-CN` and `en` dictionaries (`Workspace` consistently translated as `工作区`), collapsing raw `ws_*`/`wrk_*`/`exe_*`/`ver_*` IDs into copyable badges and forbidding unmapped backend enum strings in the DOM.
