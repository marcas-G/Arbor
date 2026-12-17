# Domain Contract 03 — Dual-Axis Permissions, Linux Sandbox & Network V2

**Version:** 3.1
**Owner:** `03-detailed-implementation-design.md` §4, §5
**Replaces historical fragments:** `P4/03..05`, `P5/01`, `P12/02`, `P12/13`

---

## 1. Dual-Axis Authorization Engine

Every tool invocation passes through two orthogonal, deterministic checks before effect execution:

### 1.1 Axis 1 — Workspace Sandbox & Capability Ceiling (Hard OS & Host Boundary)
1. **Baseline Initialization**: On qualified Linux hosts (`NativeOsSupportedOnly`), `CreateProject` and `CreateChildWorkspace` establish a `SystemInitialization` baseline of `linux-bwrap × WorkspaceWrite × Enabled` (for Child Workspaces, intersected with Parent's current effective ceiling).
2. **Monotonic Lineage & Sticky Human Revocation**:
   - `effectiveCeiling(ws) = intersect(ownAuthorization(ws), effectiveCeiling(parent(ws)))`.
   - If a Human revokes or narrows a Workspace's authorization (`HumanRevoked`), no Parent command (`allocate_workspace_sandbox` or `SetWorkspacePermissionMode`) can clear or bypass that lock; only an explicit Human restoration command can lift it.
3. **Complete Capability Enforcement**:
   - `fs:read` (`read`, `list`, `glob`, `grep`): requires active Workspace within admitted mount;
   - `fs:write` (`write`, `edit`, `patch`, `delete`, `move`): requires `WorkspaceWrite` ceiling;
   - `shell:exec` (`shell`): requires qualified `linux-bwrap` + `WorkspaceWrite` ceiling;
   - `net:read` (`fetch`, `websearch`): **requires Workspace network ceiling `Enabled`** (closing the empty-capability bypass).

### 1.2 Axis 2 — `WorkspacePermissionMode` (`Plan | Ask | Bypass`), Full Fence `shell@3` & Lightweight Audit Provenance
1. **`Plan`**: Allows only `ReadOnly` tools (`fs:read` / `net:read` / `transform` / static `assert`) and session-scoped `WorkingNotes` (`mem`, zero source writes); rejects `fs:write`, `shell:exec` (including command-based `assert`), and mutating organizational controls before invocation claim (except for `IndependentVerifier` running inside its isolated verification copy).
2. **`Ask` (Default) & In-Place Warm Executor Approval Resume**:
   - Auto-allows `fs:read`, `fs:write` inside the Workspace's isolated root across **both** `WorkEpisode` and `ConversationResponseEpisode`, `net:read` (`fetch` / configured `websearch`), routine intra-tree control actions (`assign_work` targeting already-approved child workspaces), and `shell@3` commands classified as `Allow` (including `ReadOnly` and routine `LocalBuildOrTest` commands) by `shell-risk-classifier` (after `$ref`/`{{ref}}` single-pass argument binding) or matched by an active `workspace_permission_rules` pattern in the current Workspace;
   - Suspends external-write, compound/multiline, or high-risk `shell@3` commands (`git push`, package publish, remote upload/mutation, `gh pr create/merge`, `scp`/`rsync`, etc.) as `ApprovalRequired`, pausing the active `WarmMainExecutor` **in-place** (persisted in `cpu_warm_sessions` to survive restarts) and emitting `ExecutableApprovalInspectionDto` (real `command`, `cwd`, target URL/path, masked secrets; `inspectable: false` if malformed JSON). Upon `ApproveOnce` / `ApproveAndRememberWorkspaceRule`, runtime re-verifies Axis-1/Axis-2 policy, atomically stamps `action_approvals.consumed_at`, and resumes the paused Executor in-place; upon `RejectWithFeedback`, runtime terminates the paused micro-instruction cleanly and returns feedback to `Planner`.
3. **`Bypass` (Strictly Intra-Workspace)**: Skips Axis-2 `ApprovalRequired` prompts strictly **inside the current Workspace's `bwrap` boundary** while keeping **L0 → L1 `propose_workspace` human `RecordDecision(Approve)` mandatory**, Axis-1 OS containment, Independent Verification, Human/Parent Acceptance, and `OutcomeUnknown` non-replay 100% enforced.
4. **Full Fence `shell@3` & Lightweight Audit Provenance**:
   - All `shell@3` and command-based `assert` invocations are locked to `SIDE_EFFECT` + Full Fence `BARRIER` + `non_idempotent = 1`: never parallelized, unconditionally entering `OutcomeUnknownBlocked` on post-spawn crash/interrupt.
   - `trustLevel` (`CONTROL | UNTRUSTED_DATA`), `sourceKind`, and monotonic OR `externalTainted` provenance are persisted end-to-end across `cpu_registers`, `cpu_working_notes`, `cpu_blob_pins`, and `cpu_irq_queue` for full auditability and privilege-escalation prevention (`UNTRUSTED_DATA` never alters permissions or forges approvals). Under v3.0 Lightweight Audit Mode, `Ask` approval prompting strictly follows `shell-risk-classifier` and `workspace_permission_rules` without adding extra taint-only approval popups.

---

## 2. Linux `bwrap` Sandbox & Workspace Network V2

1. **Process Containment (`adapters/sandbox-native-posix`)**:
   - Wrapped in per-invocation `systemd-run --user --scope` (`MemoryMax`, `MemorySwapMax=0`, `OOMPolicy=kill`, CPU quota) + `bwrap` (`--unshare-user`, `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--disable-userns`, `--cap-drop ALL`, `--die-with-parent`, read-only `/proc`).
   - **Three-Tier Network Semantics**:
     - `Disabled`: passes `--unshare-net` (fully offline; only intra-sandbox loopback TCP and private `/tmp`, `/run` pathname `AF_UNIX` sockets are available).
     - `Restricted`: passes `--unshare-net` and attaches the host `network-proxy-broker-v2` allowlist proxy (only allowlisted origins; blocks host loopback, RFC1918/private/special-use targets, and DNS rebinding).
     - `Enabled` (default): does **not** pass `--unshare-net` — shares the host network namespace directly (full TCP/UDP/DNS, package managers, `git` SSH, host proxy env passthrough, and VPN connectivity) while keeping all filesystem, PID, IPC, UTS, user-namespace, capability, and seccomp isolation unchanged. When host `SSH_AUTH_SOCK` points to an existing Unix socket, only that socket is explicitly bind-mounted read-only at `/run/arbor-ssh-agent.sock` with `SSH_AUTH_SOCK=/run/arbor-ssh-agent.sock`; when host `~/.ssh/known_hosts` exists as a regular file, only `known_hosts` is bind-mounted read-only at `$HOME/.ssh/known_hosts` (private keys `~/.ssh/id_*` are never mounted).
   - Read-only system toolchain mounts reject host `S_IFSOCK` files; private tmpfs `/tmp` and `/run` **permit internal pathname `AF_UNIX` sockets** alongside intra-sandbox loopback TCP (`127.0.0.1` / `::1`), enabling test runners, compilers, and local dev servers without arbitrary host socket leakage.
2. **Outbound Proxy (`network-proxy-broker-v2`, `Restricted` Mode)**:
   - Bridges sandbox traffic over a per-execution Unix socket to the host-trusted HTTP CONNECT / HTTP proxy:
     - **HTTPS `:443` (IPv4 & IPv6)**: end-to-end client TLS verification (no MITM CA generation), re-resolving all A/AAAA records per connection and blocking loopback, RFC1918, CGNAT, link-local, cloud metadata, and multicast ranges before dialing the verified numeric IP;
     - **Public Package HTTP `:80`**: permitted for standard Linux/language package mirrors under the same IP deny-set;
     - **Host Upstream Proxy**: optional user-configured corporate/local HTTP(S) proxy dialed from the host broker without exposing proxy credentials inside the sandbox;
     - **Non-MITM Project-Scoped Git Smart HTTP→HTTPS Proxy (`git-proxy.sock`)**: supersedes `git-cred.sock`; `network-proxy-helper.mjs` exposes a loopback `127.0.0.1:3129` TCP bridge inside `bwrap` configured via `GIT_TERMINAL_PROMPT=0`, `http.http://127.0.0.1:3129/.proxy=""`, and `url.http://127.0.0.1:3129/<host>/.insteadOf=https://<host>/`. The host broker accepts only strict Git Smart HTTP endpoints (`GET /<host>/<repo>/info/refs?service=git-{upload,receive}-pack` and `POST /<host>/<repo>/git-{upload,receive}-pack` with matching content-type), verifies canonical DNS + `networkPolicy` + rebinding-safe public IP targets, opens standard upstream TLS `:443` (zero MITM CA), injects `Authorization: Basic` exclusively on the host connection without following redirects, and strips upstream `set-cookie`/`www-authenticate`/`authorization` headers — ensuring zero plaintext Git secrets ever enter the sandbox while host `$HOME` and `~/.ssh` remain unmounted.
3. **Controlled Local Preview Gateway (`workspace-preview-gateway`)**:
   - Binds `127.0.0.1:<ephemeralPort>` (never `0.0.0.0`) only when explicitly enabled by the authenticated user for a target Workspace internal port;
   - Proxies HTTP and HMR WebSockets on an isolated Origin, strips Arbor control-plane auth headers, and tears down immediately upon `StopExecution`, Workspace revocation, or daemon shutdown.
