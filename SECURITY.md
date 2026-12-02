# Security Policy

## Supported Versions

Arbor targets Linux single-user environments starting from the `1.0.0` public baseline (SQLite runtime schema `59`). Security fixes are developed on `master` and released in `1.0.x` updates; historical pre-1.0 preview snapshots (`0.0.0-preview-*`) are not supported.

| Version | Supported |
|---|---|
| `1.0.x` | Yes |
| `master` (current integration head) | Yes |
| Historical `0.0.0-preview-*` snapshots | No |

## Automated Security Controls

The `marcas-G/Arbor` repository enforces continuous automated security gates:

- **GitHub Advanced Security (GHAS) CodeQL Ruleset**: CodeQL static analysis (`.github/workflows/codeql.yml`, required checks `analyze` and `CodeQL`) runs on pull requests and `master` under the active branch protection and repository Ruleset (`#28325221`).
- **Secret Scanning & Push Protection**: GitHub Secret Scanning with Push Protection is enabled on the repository to block accidental credential commits before they enter git history.
- **Dependency & Supply-Chain Hygiene**: Dependabot (`.github/dependabot.yml`), locked `pnpm-lock.yaml` installs, and production dependency audits (`pnpm audit --prod` in the CI `health` job) track known advisories.

## Security Boundaries in Scope

- **Workspace authorization and ceiling enforcement**: Dual-axis Workspace ceilings (`Sandbox Ceiling × Plan/Ask/Bypass`), persistent grants, revocation persistence, and parent-to-child authority ceilings.
- **Process and filesystem isolation**: Native Linux sandbox isolation (`linux-bwrap` + seccomp BPF filters), symlink/descriptor traversal checks, isolated execution roots (`ProjectRootDirect`, `IsolatedGitWorktree`, `IsolatedSnapshotCopy`), and fail-closed `NativeOsSupportedOnly` qualification boundaries.
- **Local daemon transport and egress controls**: Loopback binding, request authentication when configured, WebSocket authorization, and network proxy egress validation.
- **Credential handling**: Local provider configuration storage (`0600` / `0700` permissions) and absence of credential leakage into logs, projections, or evidence artifacts.

## Reporting a Vulnerability

Do **not** open a public GitHub issue or pull request for an undisclosed security vulnerability.

Please report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/marcas-G/Arbor/security/advisories/new) on `marcas-G/Arbor`. Include:

1. Exact commit SHA (and OS/kernel/runtime details when sandbox- or platform-related).
2. Minimal, reproducible steps or proof-of-concept test case.
3. Affected package(s) or boundary (`domain`, `tool-runtime`, `sandbox-*`, `single-workspace/src/transport`, `web`, or CI workflows) and observed impact.

Reports are triaged by the repository owner (`@marcas-G`). Confirmed issues are tracked privately, fixed with regression tests before public disclosure, and documented on remediation.
