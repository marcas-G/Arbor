# Decision Record — Unified Active-Workspace Conversation & Inline Composer Steering

- **Date**: 2026-12-04
- **Status**: ACCEPTED_AND_APPLIED
- **Baseline Scope**:
  - `docs/design/03-detailed-implementation-design.md` (v2.0)
  - `docs/design/implementation/domains/04-conversation-context-runtime.md` (v2.0)
  - `docs/design/v2-baseline-manifest.json`
- **Owner Authorization**: User governor explicitly selected and approved **方案 1** (`方案1`) to restore direct human conversation across active Child Workspaces and unify `SteerWork` into the same conversational composer.

## Decision

1. **Active-Workspace `SubmitHumanMessage` & `ConversationResponseEpisode`**:
   - Lift the legacy root-only restriction on `SubmitHumanMessage`. Any authenticated human may submit `SubmitHumanMessage` targeting **any `Active` Workspace (`Root` or `Child`) belonging to the open `Project`** (retired, missing, or cross-project workspaces fail closed with `GovernanceOverrideDenied` / `AuthorityDenied`).
   - `runConversationResponseTrigger` schedules `ConversationResponseEpisode` against each job's bound target `WorkspaceId` (stored in the existing `root_workspace_id` column without altering SQLite Schema 59), preserving the one-active-main-execution-per-Workspace invariant independently per Workspace.
   - Inside a Child Workspace's `ConversationResponseEpisode`, the agent operates strictly within that Child Workspace's isolated filesystem root and dual-axis permission ceiling (`effectiveCapability(Child) ⊆ effectiveCapability(Parent)` and `effectivePermissionMode(Child) <= effectivePermissionMode(Parent)`), and any produced `Work` deliverables remain subject to `Changeset` scope guards and Parent/Human acceptance.
2. **Unified Conversational Input & Seamless Natural-Language `SteerWork`**:
   - Retire the artificial split between a read-only Child Workspace banner and a separate hidden Steer drawer. Every active Workspace (`Root` or `Child`) exposes a unified conversational composer:
     - When no `Open Work` is active on the Workspace, submitting from the composer dispatches `SubmitHumanMessage` (`HumanConversation`, `≠ HumanInput`).
     - When an `Open Work` is active on the Workspace, submitting from the same composer dispatches natural-language `SteerWork` (`DirectionGuidance` at `Normal` urgency by default, or `Critical` when the user toggles urgent interrupt), preserving canonical separation between `HumanConversation` and `SteerWork` at the command and event layers while giving the user one natural conversation surface.
   - Retired Workspaces (`lifecycle = "Retired"`) render read-only history with zero composer.
