# Engineering health gate

Arbor uses a hard gate plus a trend snapshot. The snapshot is useful for
finding hotspots; it cannot turn a failed release gate green.

The hard gate is red when any of these fail:

- `pnpm lint`
- `pnpm typecheck`
- `pnpm build`
- `pnpm architecture`
- `pnpm test`
- Web typecheck, build or tests
- `pnpm audit --prod --audit-level high` reports a high or critical vulnerability
- the package dependency graph contains a cycle
- the PR adds a new P0 problem or upgrades an existing problem to P0
- the PR diff contains whitespace errors
- the coverage report is missing
- production-code duplication exceeds 5%
- the required CodeQL SAST job fails; code-scanning findings must be resolved or
  explicitly accepted under the repository's security policy before merge

Every PR records the requested engineering-health metrics in the uploaded JSON
artifact:

| Priority | Metric | Source | Merge behavior |
|---|---|---|---|
| P0 | Build and test status | CI commands | Required check |
| P0 | New severe defects | Known-problem delta plus static checks | A new/upgraded P0 blocks |
| P0 | Severe security vulnerabilities | CodeQL and `pnpm audit --prod --audit-level high` | Required check; high/critical SCA blocks |
| P0 | Complexity distribution | TypeScript AST | Per-function branch ceiling (>80) ratcheted on touched files; hotspot changes require focused tests |
| P0 | Duplication | jscpd | More than 5% blocks |
| P0 | Coverage | Vitest V8 | Missing report or below sanity floor in full mode blocks; production percentage is reported |
| P1 | Structural / Technical Debt | Repository structural inventory | Reported per run (`filesOver800Lines`, `functionsOver80Branches`, open P0/P1 counts) |
| P1 | Code Churn | Git diff | Reported per PR |
| P1 | Hotspot Risk | Git history plus AST | Reported per changed production file |
| P1 | Circular Dependencies | Package dependency graph | Any cycle blocks |
| P1 | Change Coupling | Git co-change history | Co-changed pairs and missing coupled partners reported per PR |
| P1 | PR Cycle Time | GitHub pull-request event | Reported while the PR is open |

Every pull request and merge queue entry runs the multi-job `Arbor CI` workflow
(`plan`, `static`, `build`, `unit`, `functional`, `functional-ui`, `web`, and
`health`, gated by `Arbor Merge Gate`) and computes all twelve metrics. Ordinary
pull requests run active impact selection while `merge_group`, `push` to
`master`, `workflow_dispatch`, and `full-ci`-labeled PRs run full regression and
V8 coverage. The snapshot is produced by:

```bash
node scripts/ci/health-metrics.mjs > health-metrics.json
```

The PR and merge-queue gate uses `node scripts/ci/health-metrics.mjs --enforce`.
The `health` job runs as soon as `static` and `unit` settle even when upstream
lanes fail, so the uploaded artifact records missing or failed checks instead of
making a failed run look complete. In enforce mode,
a new P0 in `docs/KNOWN_PROBLEMS.md`, a high/critical dependency vulnerability,
a missing coverage report or failed coverage sanity floor (in `full` coverage
mode), a touched production file worsening per-function AST branch complexity
above the 80-branch ceiling relative to baseline, a package dependency cycle, a
duplication ratio over 5%, whitespace errors, or a missing audit report returns
a nonzero status and blocks merge through `Arbor Merge Gate`. The total P0/P1
inventory remains visible in the report so existing release blockers cannot be
mistaken as resolved work, but historical backlog does not make every unrelated
PR permanently unmergeable. Aggregate file complexity, churn, hotspot risk,
change coupling (including missing co-changed partners), PR cycle time and
structural debt inventory are always recorded as review evidence. Once
branch-protection status checks are enabled (see `GOVERNANCE.md`), the
repository settings must require the `Arbor Merge Gate` check and the `analyze`
CodeQL job for the protected default branch; the workflow alone cannot change
GitHub branch protection settings.

It records the commit, dirty-tree state, PR base, changed lines/churn, file and
per-function AST branch complexity, large-file count, production-code
duplication, production-scoped coverage, package count/cycles, changed-file
hotspot risk, Git change coupling, PR cycle time, structural debt summary and
the current P0/P1 problem counts. The audit result is included in the same JSON
report. Tests and build results remain separate required CI steps because they
are executable checks rather than source metrics.

The current working tree is intentionally not a release baseline: it contains
pre-existing uncommitted work. A baseline may be adopted only from a clean
commit. Until then, the numbers are diagnostic and must not be presented as a
quality trend.

Structural debt summarizes live repository facts (files exceeding 800 lines,
functions exceeding 80 AST branches, and open P0/P1 problem counts) directly
from the checked-out tree rather than relying on an external server report. PR
cycle time is measured on pull-request events, while merge queues report it as
unavailable because a merge-group event has no single PR.

The `Arbor Merge Gate` check must be configured as a required status check on
the protected default branch, together with the `analyze` CodeQL job (see
`GOVERNANCE.md` for current branch-protection rollout status). GitHub branch
protection is repository administration and cannot be changed by a workflow
file. Direct pushes to the protected branch are prohibited by policy; all
changes enter through a PR and its required CI results. The same workflows also
run on the default branch after a merge so a bad merge is visible immediately.
The repository settings must also require the `merge_group` event when merge
queue is enabled; otherwise the required checks are not re-run on the temporary
merge ref.

Pull-request (`pull_request`), merge-queue (`merge_group`), default hosted
`workflow_dispatch`, and CodeQL (`analyze`) jobs use GitHub-hosted Ubuntu 24.04
(`ubuntu-24.04`) runners; post-merge `push` runs on `master` (and explicit
`runner_pool: local` dispatches) use the dedicated `arbor-ci` Linux runner pool.
P39 SQLite qualification still requires the checkout on a canonical, runner-owned
local filesystem. The runner preflight accepts ext2/3/4, XFS, Btrfs, F2FS,
exFAT and FAT and rejects overlayfs, tmpfs, symlinked workspaces, and
group/world-writable workspaces. A preflight failure is an environment
failure and must be fixed before merge. The functional journey installs
Playwright Chromium and its dependencies before execution. Hosted CI is not
by itself evidence of a qualified deployment-specific Native OS tuple or
real-provider acceptance; those claims require the existing exact-context
qualification evidence.

Complexity and duplication are trend metrics. A reduction is not allowed to
weaken behavior, remove required tests or move logic into a less visible file.
Changes to the four highest-complexity files require focused tests and a full
release gate before merge.
