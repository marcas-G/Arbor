# GitHub Copilot Instructions for Arbor

Follow [`AGENTS.md`](../AGENTS.md) as the canonical agent guide and [`GOVERNANCE.md`](../GOVERNANCE.md) for change control.

## Non-Negotiable Architecture & Code Rules

- **Frozen Design Chain**: `docs/design/**` is manually governed source of truth. Never silently alter product semantics or edit frozen design docs; surface conflicts as a Design Gap.
- **Package DAG**: Respect the strict acyclic dependency graph enforced by `tests/architecture/**`:
  - `domain` has zero infrastructure imports and uses `R = never` for domain transitions.
  - Runtime packages depend on `ports`, never concrete `adapters/*`; adapters never depend on `application` or runtime packages.
  - Export public APIs through each package's `index.ts` (no deep cross-package imports).
- **Effect v4 Typed Channels**: Preserve narrow typed errors and explicit capability requirements (`Effect<A, E, R>`). Do not introduce global service locators, catch-all `Error` unions, or silent fallbacks.
- **Security & No-TOCTOU Review**:
  - Maintain fail-closed Linux `bwrap` + seccomp boundaries, symlink/descriptor containment, and Workspace permission ceilings (`Plan` / `Ask` / `Bypass`).
  - Avoid check-then-use filesystem races (never call `existsSync`/`statSync`/`lstatSync` before `readFileSync` when direct open/read + error handling works).
  - Never leak credentials into logs, projections, or evidence artifacts, and never use fake providers to claim real-provider or release behavior.
- **Verification**: Run the narrowest tests while iterating, then `pnpm lint`, `pnpm typecheck`, `pnpm architecture`, `pnpm test`, `pnpm --filter @arbor/web test`, and `pnpm check:release` before claiming completion.
