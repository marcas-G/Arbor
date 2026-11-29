# P1-DG-08 — resource_ownership persistence lifecycle

> [!NOTE]
> **Archived Design Gap (2026-11-29, [#72](https://github.com/marcas-G/Arbor/issues/72) / [#84](https://github.com/marcas-G/Arbor/issues/84))**: Historical pre-closure design gap record retained as audit evidence. All 44 `planning/gaps/` records are verified resolved/closed against `master`; active defects, proposals, and milestones are tracked in [GitHub Issues](https://github.com/marcas-G/Arbor/issues).

## Status

RESOLVED — P1 contract 04-sqlite-schema.md + 02-port-contracts.md (4-way review round 4, Blocking=0).

## Resolution

Release is a soft update (`released_at`, `WHERE released_at IS NULL`), rows
never hard-deleted; active predicate `released_at IS NULL`; partial indexes on
`(resource_space_id)` and `(workspace_id)`; `environment_revisions` anchor +
`EnvironmentRevisionStore` for the stale re-check; `ResourceOwnershipClaim`
record matches the DDL.

Authority: DID v1.6 §9.5/§1.4A/§1.5; `docs/design/implementation/P1/04-sqlite-schema.md`, `02-port-contracts.md`.


## Owning design document

`docs/design/03-detailed-implementation-design.md` §9.5, §1.4A, §1.5, §12.11.

## Symptom

§9.5:2816-2824 lists `resource_ownership` fields but only `created_at`.
It does not freeze: how a claim becomes inactive/released; whether an update
appends with a supersede link or updates in place; whether
`resource_boundary_revision` / `resolved_at_environment_revision` are CAS
columns; or the index supporting the `BEGIN IMMEDIATE` conflict load.
§1.4A:434 requires "no active ResourceOwnershipClaim" for retirement, which
presupposes a release concept.

## Evidence

```text
DID §9.5:2816   resource_ownership fields (created_at only)
DID §9.5:2828   BEGIN IMMEDIATE → conflict load → overlap → write
DID §1.4A:434   RetireWorkspace requires no active ResourceOwnershipClaim
DID §12.11      immutable durable records list excludes ownership (mutable)
```

## Why planning cannot decide this

Release/supersede semantics, CAS columns, and the conflict-load index are
**ownership persistence semantics** (the overlap algebra itself is already
frozen in P0/P1-DG region encoding).

## Required resolution

Freeze: claim release/supersede model; active-claim predicate; CAS column
set; and the index for conflict load.

## Affected P1 areas

`resource_ownership` DDL, ownership write transaction, retirement.
