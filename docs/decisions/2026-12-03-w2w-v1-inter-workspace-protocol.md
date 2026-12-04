# Decision Record — W2W v1 Inter-Workspace Communication Protocol & 2B Control Surface

- **Date**: 2026-12-03
- **Status**: ACCEPTED_AND_APPLIED
- **Owner Authorization**: User (`marcas-G`) explicitly approved the W2W v1 protocol specification, 2B control tool surface convergence, and governance landing (`/goal 完成slice w1-4`).

## Decision

1. **Strict Tree Inter-Workspace Protocol (`W2W v1`, `domains/08-inter-workspace-protocol.md`)**:
   - Standardize all inter-workspace coordination along strict parent-child tree edges (`Parent <-> Direct Child`, `Human <-> Root`, `Runtime -> Direct Parent`), retiring cross-sibling messaging and cross-sibling dependency declarations from the new-write model surface.
   - Define `WorkspaceEnvelopeV1` (`protocolVersion: "w2w/1"`) with a closed 7-primitive algebra: 4 Downward (`Assign`, `Guide`, `Review`, `Cancel`) and 3 Upward (`Deliver`, `Escalate`, `Alert`).
   - Converge all cross-workspace inbox deliveries onto sequenced inbox admission (`admitUpsertSequenced`) and unified `inboxSequence`-carrying wake signals (`EnvelopeArrived`), eliminating unsequenced admission gaps and string-prefix inspection hacks.
   - Surface runtime boundary deadlocks (`SandboxPolicyBlocked`, `SandboxAuthExpired`, `ProviderUnavailable`, `VerificationUnknown`, `OutcomeUnknown`) upward as automatic `Alert` envelopes to the direct Parent Workspace, and enforce strict `expiresAt` validation on `allocate_workspace_sandbox`.
2. **Episode-Invariant Parent Authority & Structured Error Contract (`W2WProtocolError`)**:
   - Ensure a direct Parent Workspace can invoke `Assign` (`assign_work`), `Guide` (`guide_child`), `Review` (`review_delivery`), and `Cancel` (`cancel_child_work`) consistently across `RootConversation`, `WorkEpisode`, and `InboxEpisode`.
   - Rejections return structured `W2WProtocolError` diagnostics (`{ code, reason, allowedNextActions, doNotMutate }`) so models never misdiagnose control rejections into destructive sandbox rewrites.
3. **2B Model-Facing Control Tool Surface & Read-Only Replay Compatibility**:
   - Converge model-visible communication controls across `RootConversation`, `WorkspaceWork`, and `WorkspaceInput` onto `assign_work`, `guide_child`, `review_delivery` (`Accept` | `Rework`), `cancel_child_work`, and `escalate` (while `Deliver` and `Alert` are emitted automatically by the runtime).
   - Keep legacy control decoders and command codecs (`send_message`, `accept_result`, `produce_deliverable`, `deliver`, `declare_dependency`, `resolve_work_blocker`, `arbor_*`) read-only compatible for audit/replay integrity.
