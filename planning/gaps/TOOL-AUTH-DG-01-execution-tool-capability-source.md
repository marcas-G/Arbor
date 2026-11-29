# TOOL-AUTH-DG-01 — Execution Tool Capability Source

> [!NOTE]
> **Archived Design Gap (2026-11-29, [#72](https://github.com/marcas-G/Arbor/issues/72) / [#84](https://github.com/marcas-G/Arbor/issues/84))**: Historical pre-closure design gap record retained as audit evidence. All 44 `planning/gaps/` records are verified resolved/closed against `master`; active defects, proposals, and milestones are tracked in [GitHub Issues](https://github.com/marcas-G/Arbor/issues).

**Status:** RESOLVED — manual governance 2026-10-01; P4 `03` updated

The frozen InvocationAuthority requires a capability set, but no current
canonical rule grants baseline capabilities to a non-human Work Execution when
no PermissionGrant exists. Hardcoded broad capabilities are unsafe; requiring
explicit grants without a bootstrap/lifecycle rule makes existing Agent tools
unusable. Awaiting manual governance in
`planning/proposals/agent-core-gap-closure-decision-draft.md`.
