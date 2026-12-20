# Security Policy

> [!CAUTION]
> Arbor executes local shell and build commands on your behalf. Always run with native Linux `bwrap` + seccomp sandboxing enabled and the default `Ask` permission mode. Reserve `Bypass` for tightly scoped, disposable workspaces and never expose host credentials outside the workspace boundary.

## Supported Versions

Arbor targets Linux single-user environments. Security fixes are developed on `master` and released on the latest minor release line only. Older lines receive no fixes; upgrade with `arbor upgrade`, which backs up and migrates your data automatically (public upgrade baseline: `1.0.0`, SQLite schema `59`).

| Version | Supported |
|---|---|
| `3.2.x` (latest release line) | Yes |
| `master` (current integration head) | Yes |
| `< 3.2` | No — please upgrade |
| Historical `0.0.0-preview-*` snapshots | No |

When a new minor version is released, this table moves to that line.

## Automated Security Controls

The `marcas-G/Arbor` repository enforces continuous automated security gates:

- **GitHub Advanced Security (GHAS) CodeQL Ruleset**: CodeQL static analysis (`.github/workflows/codeql.yml`, required checks `analyze` and `CodeQL`) runs on pull requests and `master` under the active branch protection and repository Ruleset (`#28325221`).
- **Secret Scanning & Push Protection**: GitHub Secret Scanning with Push Protection is enabled on the repository to block accidental credential commits before they enter git history.
- **Dependency & Supply-Chain Hygiene**: Dependabot (`.github/dependabot.yml`), locked `pnpm-lock.yaml` installs, and production dependency audits (`pnpm audit --prod` in the CI `health` job) track known advisories.

## Security Boundaries in Scope

- **Workspace authorization and ceiling enforcement**: Dual-axis Workspace ceilings (`Sandbox Ceiling × Plan/Ask/Bypass`), persistent grants, revocation persistence, and parent-to-child authority ceilings.
- **Process and filesystem isolation**: Native Linux sandbox isolation (`linux-bwrap` + seccomp BPF filters), symlink/descriptor traversal checks, isolated execution roots (`ProjectRootDirect`, `IsolatedGitWorktree`, `IsolatedSnapshotCopy`), and fail-closed `NativeOsSupportedOnly` qualification boundaries.
- **Local daemon transport and control plane**: Loopback binding, per-launch access token (`daemon.token`) or configured authenticator, `HttpOnly` session cookies, `Host` / `Origin` validation, WebSocket authorization. The control plane must never be reachable from a workspace sandbox.
- **Network egress controls**: Proxy-mode destination validation (loopback, private, link-local and metadata blocking with per-connection DNS re-validation), `fetch` redirect re-validation, preview gateway credential stripping.
- **Extensions**: Command hooks, stdio MCP servers and browser automation running inside the workspace sandbox; repository-provided executable extensions gated by directory trust; extension output treated as untrusted data.
- **Credential handling**: Local provider, search, Git and MCP credential storage (`0600` / `0700` permissions) and absence of credential leakage into sandboxes, logs, projections, or evidence artifacts.

The v4.0 design adds further boundaries that are being implemented (default proxy-controlled network, read-only Git control files and `.arbor/` inside sandboxes, extension content fingerprints). Their status is listed in [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) §4. A bypass of a boundary that has already landed is in scope; the absence of one that has not landed yet is a known gap, not a vulnerability report.

## AI-Agent Threat Model & Out of Scope

Arbor is a local, single-user coding agent workbench. Security boundaries assume a non-compromised host user account and enforce OS sandboxing and explicit permission ceilings against unintended or untrusted agent actions. The following items are **out of scope** as standalone vulnerabilities unless paired with a sandbox escape or authorization bypass:

| Out-of-Scope Area | Rationale |
|---|---|
| **User-approved `Bypass` actions** | Actions explicitly permitted within a workspace's `Bypass` mode and OS sandbox ceiling are expected behavior. |
| **Explicit `Disabled` sandbox override** | Disabling native OS isolation removes OS process/filesystem containment by explicit operator choice. |
| **Third-party LLM provider data handling** | Prompt/response retention, model safety, and provider-side outages belong to the configured model provider. |
| **Same-UID local host processes** | Arbor is single-user local software; another process already running as the same OS user is outside its isolation boundary. |
| **Unverified or bulk AI-generated reports** | Automated scanner dumps or LLM-generated reports without a concrete, reproducible proof of concept will be closed without triage. |

## Reporting a Vulnerability

Do **not** open a public GitHub issue or pull request for an undisclosed security vulnerability.

Please report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/marcas-G/Arbor/security/advisories/new) on `marcas-G/Arbor`. Include:

1. Exact commit SHA (and OS/kernel/runtime details when sandbox- or platform-related).
2. Minimal, reproducible steps or proof-of-concept test case.
3. Affected package(s) or boundary (`domain`, `tool-runtime`, `sandbox-*`, `single-workspace/src/transport`, `web`, or CI workflows) and observed impact.

### Response SLA

- **Initial acknowledgement**: Within **48 hours** of submission via the private advisory thread.
- **Remediation target**: **30 days** for confirmed vulnerabilities (faster for critical sandbox escapes or credential exposure), shipped with regression tests before public disclosure.

Reports are triaged by the repository owner (`@marcas-G`). Confirmed issues are tracked privately, fixed with regression tests before public disclosure, and documented on remediation.
