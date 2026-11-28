## Change

Describe the user-visible behavior or engineering contract changed by this PR.

## Evidence

- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm build`
- [ ] `pnpm architecture`
- [ ] `pnpm test:manifest`
- [ ] `pnpm test`
- [ ] Web typecheck, build and tests (`pnpm --filter @arbor/web typecheck && pnpm --filter @arbor/web build && pnpm --filter @arbor/web test`)
- [ ] `node scripts/governance/check-design-chain.mjs`
- [ ] `pnpm audit --prod --audit-level high`
- [ ] The CI `health` artifact was reviewed when applicable: coverage, churn,
      complexity, duplication, hotspot risk, change coupling, security, new
      severe defects and known P0/P1 problems.
- [ ] If this PR changes a high-complexity hotspot, focused tests are included.

## Scope and safety

- [ ] No direct default-branch push or merge around required CI.
- [ ] Design semantics are unchanged, or the accepted governance landing is linked.
- [ ] Tests cover the changed observable behavior.
- [ ] Unrelated working-tree changes are not included.
