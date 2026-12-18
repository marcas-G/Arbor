# Arbor Linux First-Release Delivery Contract

This document defines the user-visible contract that Arbor's Linux first release (`v1.0.0`) delivers to end users. It intentionally separates end-user installation from developer source-run commands.

## 1. First-Release Product

Arbor is a local, single-user coding agent targeting Linux first. End users must be able to:

1. Download the official release bundle or run the official `install.sh` installer;
2. Start Arbor and open the local Web workbench in their browser;
3. Configure a real model provider with live connectivity verification on first launch;
4. Select an existing host project directory or create a new project folder;
5. Have agents read, modify, and verify files, and execute builds and tests inside an OS sandbox;
6. Resume work cleanly across permissions, approvals, stops, provider interruptions, and daemon restarts;
7. Upgrade Arbor across public versions while preserving projects, history, verification records, and durable attachments.

`v1.0.0` established the public release lineage and `v3.1.0` is the current official release on GitHub Releases with Linux `x64` and `arm64` bundles, CycloneDX SBOMs, `install.sh`, checksums, and SLSA provenance. Remaining clean-host E2E qualification items are tracked in [`docs/reports/RELEASE_PROGRESS.md`](reports/RELEASE_PROGRESS.md) and GitHub Issues.

## 2. Release Artifacts & Installation

Official releases provide:

- Self-contained Linux `x64` and `arm64` `.tar.gz` bundles;
- A bundled Node.js runtime requiring no pre-installed Node.js or `pnpm`;
- Automatic first-run initialization of the user data directory, SQLite database, durable `.blobs` store, and configuration entry point;
- Built-in CLI commands (`arbor open`, `arbor start`, `arbor stop`, `arbor status`, `arbor doctor`, `arbor sandbox`, `arbor models`, `arbor backup`, `arbor upgrade`);
- A signed/verifiable release manifest (`release-manifest.json`, `SHA256SUMS`, per-artifact `.sha256`, CycloneDX SBOMs, and SLSA attestation) binding version, commit SHA, platform, and SHA-256 digests.

End users must never need to configure `ARBOR_DB`, `ARBOR_PROJECT_ROOT`, `ARBOR_CONFIG`, or internal ports for normal installation and daily use.

## 3. Real Model Providers

Without a configured real provider, the workbench exposes only model setup and diagnostics and refuses to start conversations, `Work`, or tool execution. Fake and test-echo providers are strictly excluded from production compositions and reserved for automated tests.

The active production protocol matrix (`v3.1.0`) covers **three native protocol families**: OpenAI Responses (`openai-responses`, including Responses-compatible endpoints), Anthropic Messages (`anthropic-messages`, including Anthropic-compatible gateways such as DeepSeek, Qwen, GLM, Kimi, MiniMax, and OpenRouter), and Google Gemini (`gemini-generate-content`); legacy `openai-chat-completions` / `openai-compatible` configs are retired and fail closed on load. Qualified flagship combinations are recorded in `apps/single-workspace/src/qualified-models.manifest.json` and surfaced as **Verified**; protocol compatibility alone is never presented as L3 qualification proof.

## 4. User Data, Blobs & Database Upgrades

SQLite Schema `59` is the `v1.0.0` public format baseline (recorded in `arbor_release_lineage`), upgraded non-destructively to Schema `60` in `v3.0.0` and Schema `61` in `v3.1.0`. End users never need to inspect or manipulate schema numbers manually.

The user data directory consolidates:

- The SQLite database;
- Durable `.blobs` storage for conversations, verifications, attachments, and artifacts;
- `.project-directories` registrations;
- Pre-migration backups and upgrade reports.

Durable blobs must never live in `/tmp`. The database and `.blobs` are always backed up, verified, restored, migrated, and uninstalled together.

`v1.0.0` establishes the public upgrade baseline. Upgrades from `v1.0.0` onward create an automatic consistent pre-migration backup before migrating the database schema; if migration fails, the original database and backup remain intact and startup halts with recovery instructions. Pre-release development schemas (`1–58`) are outside public user migration commitments.

## 5. Linux Coding-Agent Execution Boundary

Production compositions wire a qualified Linux file and process execution boundary (`NativeOsSupportedOnly`, `bwrap` + seccomp) covering:

- File reading, creation, editing, patching, moving, and deletion inside the Workspace boundary;
- Sandboxed `shell`, builds, tests, and compiler invocations;
- Controlled outbound networking (`Linux Workspace Network V2`), environment isolation, resource limits, and process-tree containment;
- Stop, timeout, crash recovery, and lease takeover;
- Dual-axis permissions (`Sandbox Ceiling × Plan/Ask/Bypass`), approvals, auditing, and fail-closed enforcement.

Unqualified runtime environments fail closed to `Disabled` and never fall back to test-only `TrustedLocal` or fabricate success via fake providers.

Once a qualified Linux isolation environment passes qualification checks, initializing a Project/Workspace automatically establishes its bounded `WorkspaceWrite × Enabled` baseline (default `Ask` mode) so routine Work and restarts do not re-prompt for baseline execution. If the environment is missing, invalidated, or revoked, Arbor blocks executable Work and surfaces setup/repair or blocked diagnostics. The baseline never grants `FullAccess`, `TrustedLocal`, cross-Workspace access, or exemption from sensitive external-action approvals.

## 6. Release Acceptance Gate

Every release candidate commit must pass on the exact candidate SHA:

```bash
pnpm check
pnpm test:functional
```

alongside clean-environment Linux verification of installation, first-run model setup, real-provider coding tasks, file mutations, sandboxed process execution, builds/tests, independent verification, acceptance, restart recovery, database upgrade, and backup/restore. Every qualification record attaches the exact commit SHA, provider/model, platform, retry status, and final outcome.
