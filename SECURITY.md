# Security Policy

## Supported Versions

Arbor is currently in pre-1.0 development (`0.0.0`, targeting Linux single-user environments). Security fixes are developed against `master` and are not backported to historical preview builds.

| Version | Supported |
|---|---|
| `master` (current integration head) | Yes |
| Historical `0.0.0-preview-*` snapshots | No |

## Security Boundaries in Scope

- **Workspace authorization and ceiling enforcement**: Workspace grants, revocation persistence, and parent-to-child authority ceilings.
- **Process and filesystem isolation**: Native Linux sandbox isolation (`linux-bwrap` + seccomp BPF filters), symlink/descriptor traversal checks, and fail-closed `NativeOsSupportedOnly` qualification boundaries.
- **Local daemon transport and egress controls**: Loopback binding, request authentication when configured, WebSocket authorization, and network proxy egress validation.
- **Credential handling**: Local provider configuration storage (`0600` / `0700` permissions) and absence of credential leakage into logs, projections, or evidence artifacts.

## Reporting a Vulnerability

Do **not** open a public GitHub issue or pull request for an undisclosed security vulnerability.

Please report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/marcas-G/Arbor/security/advisories/new) on `marcas-G/Arbor`. Include:

1. Exact commit SHA (and OS/kernel/runtime details when sandbox- or platform-related).
2. Minimal, reproducible steps or proof-of-concept test case.
3. Affected package(s) or boundary (`domain`, `tool-runtime`, `sandbox-*`, `single-workspace/src/transport`, `web`, or CI workflows) and observed impact.

Reports are triaged by the repository owner (`@marcas-G`). Confirmed issues are tracked privately, fixed with regression tests before public disclosure, and documented on remediation.
