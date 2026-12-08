# Decision Record — DRP-6 Same-Origin HttpOnly Session Cookie & Auth Fixes

- **Date**: 2026-12-08
- **Status**: ACCEPTED_AND_APPLIED
- **Baseline Scope**:
  - `docs/design/03-detailed-implementation-design.md` (v2.0)
  - `docs/design/implementation/domains/07-transport-and-web-surface.md` (v2.0)
  - `docs/design/v2-baseline-manifest.json`
- **Owner Authorization**: User governor explicitly approved Slice A including **DRP-6** (`可以，按顺序推进就可以`) on 2026-12-08 to eliminate browser F5/new-tab/restart 401 lockouts and close `ARBOR_SERVER_PASSWORD`, `ARBOR_AUTH_TOKENS`, and remote authenticated `/model-setup` usability bugs.

## Decision

1. **Same-Origin `POST /auth/exchange` & `POST /auth/logout` Backed by In-Memory `HttpOnly` Cookie (`arbor_session`)**:
   - The web transport maintains a per-process in-memory `SessionCookieStore` (random 256-bit `sid` mapped to `{ authorization, credentialToken, principal, expiresAt }`, 24-hour TTL, max 256 sessions; zero raw tokens or secrets stored in the cookie).
   - `POST /auth/exchange` validates the submitted credential (from JSON `{ token }` or `Authorization` header) through the configured `AuthenticatorService` and responds with `Set-Cookie: arbor_session=<sid>; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400` (plus `; Secure` when `x-forwarded-proto === "https"` or over TLS).
   - `POST /auth/logout` deletes the `sid` from the store and responds with `Set-Cookie: arbor_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` (plus `; Secure` when over HTTPS/TLS).
   - Browser JavaScript (`apps/web/src/**`) NEVER reads or writes `document.cookie`, `localStorage`, or `sessionStorage` for authentication credentials, preserving `P13-007` mechanically.
   - Same-origin HTTP requests carrying no `Authorization` header (or placeholder `"Bearer local"`) and same-origin `/ws` upgrades authenticate via the valid `arbor_session` `HttpOnly` cookie across page reloads, new tabs, and daemon restarts. Explicit non-placeholder `Authorization` headers are never overridden by session cookies.

2. **Uniform Auth & Model Setup Completion**:
   - `ARBOR_SERVER_PASSWORD` (`makeBasicAuthenticator`) accepts both standard HTTP `Basic` headers and direct plain password credentials submitted from Web UI `LoginCard` or `POST /auth/exchange`.
   - `ARBOR_AUTH_TOKENS` automatically populates parsed unique `user:*` principals into default governance `authenticatedHumans` membership when no explicit governance override is supplied.
   - Authenticated `POST /model-setup` is permitted on non-loopback listeners (`0.0.0.0` / remote binds) when `authenticatorConfigured` is `true` and the caller authenticates as the configured local principal.
