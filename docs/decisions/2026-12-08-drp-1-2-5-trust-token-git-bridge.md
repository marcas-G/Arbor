# Decision Record — DRP-1 TrustedProjectDirectories, DRP-2 Ephemeral Daemon Token & DRP-5 Non-MITM Git Smart Proxy

- **Date**: 2026-12-08
- **Status**: ACCEPTED_AND_APPLIED
- **Baseline Scope**:
  - `docs/design/03-detailed-implementation-design.md` (v2.0)
  - `docs/design/implementation/domains/03-permissions-sandbox-network.md` (v2.0)
  - `docs/design/implementation/domains/05-tools-and-providers.md` (v2.0)
  - `docs/design/implementation/domains/07-transport-and-web-surface.md` (v2.0)
  - `docs/design/v2-baseline-manifest.json`
- **Owner Authorization**: User governor explicitly selected and approved **DRP-1**, **DRP-2**, and **DRP-5** (`可以`) on 2026-12-08 to close workspace-trust UX gaps, eliminate zero-auth loopback CSRF/local-process risk, and remove plaintext Git credentials from sandboxed `bwrap` execution.

## Decision

1. **DRP-1 — First-Class `TrustedProjectDirectories` Registry & Sensitive Directory Denylist**:
   - Promote `${ARBOR_DATA_DIR}/trusted-workspaces.json` (`0600`, atomic write with `O_NOFOLLOW`) to a first-class persisted store managed by the host daemon (`TrustedProjectDirectories`), preventing unauthenticated/unintended loading of target-repository `.arbor/rules/*.md` and workspace customizations without hand-edited JSON files.
   - Enforce an unconditional sensitive host-directory denylist (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.config/gcloud`, `${ARBOR_DATA_DIR}`, and `/`) in both project-directory admission (`/project-directories`) and directory trust (`TrustedProjectDirectories`).
   - Expose authenticated local-human routes at `/api/v1/settings/trusted-directories` (`GET`, `POST`, `DELETE`) and a one-click trust/revoke toggle in Web Studio Settings (`StudioSettingsModal`), binding `workspace-customization-loader` to the runtime context's resolved `trustRegistryPath` without silently falling back to the host `~/.config` when an explicit runtime context is active.

2. **DRP-2 — Ephemeral `daemon.token` Loopback Auth & `#token=` Fragment Bootstrap**:
   - By default on single-user loopback startup, when neither `ARBOR_AUTH_TOKENS` nor `ARBOR_SERVER_PASSWORD` (nor the explicit test-only opt-in `ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1`) is set, the production daemon generates a 256-bit cryptographically random hex token, writes `${ARBOR_DATA_DIR}/daemon.token` atomically (`0600`), authenticates requests as `user:local`, preserves `authenticatedHumans: ["user:local"]` governance membership, and removes the matching token file on clean shutdown (preserving it across in-place `model-setup` restart).
   - Authenticated local `user:local` requests are permitted on loopback `POST /model-setup`; lightweight probe endpoints (`/healthz`, `/readyz`, `/runtime`) remain accessible for local CLI lifecycle checks without leaking secrets or user data.
   - CLI (`arbor open` / `arbor start`) reads `${ARBOR_DATA_DIR}/daemon.token` (`0600`, `O_NOFOLLOW`) and opens the browser with `/#token=<hex>`. `SessionContext` extracts `#token=` into React memory only and immediately strips the URL fragment with `window.history.replaceState(...)`, preserving `P13-007` (zero cookies, zero `localStorage`, zero `sessionStorage`).

3. **DRP-5 — Non-MITM Host HTTP→HTTPS Git Smart Proxy (`git-proxy.sock`) Replacing `git-cred.sock`**:
   - Retire `git-cred.sock` and `/arbor/runtime/git-credential-helper.mjs` (`GIT_CONFIG_* credential.helper`) so plaintext Git HTTPS tokens never enter sandbox memory, environment, or subprocesses.
   - Replace with a host-side HTTP→HTTPS Git Smart Proxy listening on `git-proxy.sock`, bridged inside `bwrap` by `network-proxy-helper.mjs` on `127.0.0.1:3129` with `GIT_TERMINAL_PROMPT=0`, `http.http://127.0.0.1:3129/.proxy=""`, and per-host `url.http://127.0.0.1:3129/<host>/.insteadOf=https://<host>/`.
   - The host proxy strictly whitelists Git Smart HTTP protocol endpoints (`GET /<host>/<repo>/info/refs?service=git-{upload,receive}-pack` and `POST /<host>/<repo>/git-{upload,receive}-pack` with matching content-type), validates canonical hostname, `networkPolicy`, and rebinding-safe public IP targets (`resolveEgressTargetsV2`), dials real upstream `:443` with full standard TLS verification (**zero MITM CA**), injects `Authorization: Basic` exclusively on the host→upstream TLS connection without following cross-host redirects, and strips sensitive upstream response headers (`set-cookie`, `www-authenticate`, `authorization`, `proxy-authenticate`).
