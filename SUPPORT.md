# Support

This page routes questions, defect reports, proposals, and security disclosures for Arbor to the right channel.

## 1. Documentation & Self-Service

Before opening an issue, check the maintained documentation:

- **Overview & Quick Start**: [README.md](README.md) ([简体中文](README.zh-CN.md))
- **Documentation Hub**: [docs/README.md](docs/README.md)
- **Current Runtime State & Limits**: [docs/CURRENT_STATE.md](docs/CURRENT_STATE.md) and [docs/reports/RELEASE_PROGRESS.md](docs/reports/RELEASE_PROGRESS.md)
- **Linux First-Release Delivery Contract (中文)**: [docs/FIRST-RELEASE.md](docs/FIRST-RELEASE.md)
- **Architecture & Package Boundaries**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Backup, Verification & Restore**: [docs/guides/BACKUP_RESTORE.md](docs/guides/BACKUP_RESTORE.md)
- **Normative Design Contracts (v2.0)**: [docs/design/00-problem-goals.md](docs/design/00-problem-goals.md)

## 2. Bugs, Feature Proposals & Technical Debt

Blank issues are disabled to keep triage reproducible. Use the structured [GitHub Issue Forms](https://github.com/marcas-G/Arbor/issues/new/choose) (documented in [docs/engineering/issue-triage.md](docs/engineering/issue-triage.md)):

- **Bug Report** (`.github/ISSUE_TEMPLATE/bug_report.yml`): confirmed defects, regressions, performance issues, or non-sensitive security hardening. Always include the exact commit SHA, OS/runtime context (`ARBOR_DB`, authority root, provider mode), and reproduction steps.
- **Feature or Design Proposal** (`.github/ISSUE_TEMPLATE/feature_or_proposal.yml`): new capabilities within frozen contracts or Design Gaps requiring manual governance review (see [GOVERNANCE.md](GOVERNANCE.md)).
- **Technical Debt or Refactor** (`.github/ISSUE_TEMPLATE/technical_debt.yml`): structural cleanup, test infrastructure, CI hygiene, or documentation updates.

## 3. Security Vulnerabilities (Private Only)

**Do not open a public issue or pull request for an undisclosed security vulnerability.**

Report security issues privately via [GitHub Private Vulnerability Reporting](https://github.com/marcas-G/Arbor/security/advisories/new) following [SECURITY.md](SECURITY.md).

## 4. Contributing & Governance

- Contribution workflow and required checks: [CONTRIBUTING.md](CONTRIBUTING.md)
- Agent guide and non-negotiable engineering rules: [AGENTS.md](AGENTS.md)
- Governance authority and change control: [GOVERNANCE.md](GOVERNANCE.md)
- Community expectations: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
