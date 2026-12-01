import type { DecideSandboxPolicyPreparation } from "@arbor/application";
import {
  decodeSandboxNetworkPolicySelectionV1,
  produceSandboxBoundaryV1,
} from "@arbor/domain";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  capture,
  evaluateCurrentPreconditions,
  limitsForProfile,
  primaryAddressOf,
  readCurrentSourceRows,
  resolvedObservationIsConsistent,
} from "./sandbox-policy-decision/queries.js";
import {
  buildEffectivePolicySummary,
  selectSandboxPolicyProvider,
  validateAuthorityForDecision,
} from "./sandbox-policy-decision/summary.js";
import {
  type DecisionAuthority,
  errorMessage,
  makeProbeReporter,
  operationalFailure,
  type PreparedInputs,
  type SandboxPolicyDecisionPreparationDependencies,
  type SandboxPolicyDecisionPreparationQualificationProbe,
  type SandboxPolicyPreparationReasonCode,
} from "./sandbox-policy-decision/types.js";

export type {
  SandboxPolicyDecisionPreparationDependencies,
  SandboxPolicyDecisionPreparationQualificationProbe,
  SandboxPolicyPreparationReasonCode,
};

/** Production boundary materializer. Captures repositories in short read
 * transactions, resolves the complete boundary outside SQLite, then computes
 * provider-neutral/path-free decision material. */
export const makeSandboxPolicyDecisionPreparation = (
  dependencies: SandboxPolicyDecisionPreparationDependencies,
): DecideSandboxPolicyPreparation => {
  const preparedByPayload = new WeakMap<object, PreparedInputs>();
  const probe = makeProbeReporter(dependencies.qualificationProbe);

  return {
    prepare: (payload, authority: DecisionAuthority) =>
      Effect.gen(function* () {
        const captured = yield* capture(dependencies, payload).pipe(
          Effect.tapError((error) => probe("Capture", "Failure", error)),
          Effect.tap(() => probe("Capture", "Pass")),
        );
        const sourceRequirement = yield* dependencies.transaction.transact(
          dependencies.requirements
            .findPendingByExecution({
              projectId: payload.projectId,
              workspaceId: payload.workspaceId,
              executionId: payload.executionId,
            })
            .pipe(
              Effect.mapError((error) =>
                operationalFailure(
                  `pre-intent source read failed: ${errorMessage(error)}`,
                ),
              ),
            ),
        );
        const preIntentRequirement =
          Option.isSome(sourceRequirement) &&
          sourceRequirement.value._tag === "SandboxPolicyPreIntentRequirementV1"
            ? sourceRequirement.value
            : undefined;
        const { authoritySnapshot } = yield* validateAuthorityForDecision({
          payload,
          authority,
          captured,
          authoritySnapshot: dependencies.authoritySnapshot,
          probe,
        });
        const selection = decodeSandboxNetworkPolicySelectionV1(
          payload.networkPolicy,
        );
        if (selection === undefined) {
          yield* probe(
            "Selection",
            "Failure",
            operationalFailure("network policy is invalid"),
          );
          return yield* Effect.fail(
            operationalFailure("network policy is invalid"),
          );
        }
        const { selectedOsEntry, selectedPolicySchema, policyKind, profile } =
          yield* selectSandboxPolicyProvider({
            dependencies,
            payload,
            authoritySnapshot,
            selection,
            probe,
          });
        yield* probe("Selection", "Pass");

        const workspace = captured.workspace;
        const primaryAddress = primaryAddressOf(workspace, captured.worktrees);
        if (primaryAddress === undefined) {
          yield* probe(
            "PrimaryWorktree",
            "Failure",
            operationalFailure(
              "exactly one primary managed Worktree or admitted FileTree is required",
            ),
          );
          return yield* Effect.fail(
            operationalFailure(
              "exactly one primary managed Worktree or admitted FileTree is required",
            ),
          );
        }
        yield* probe("PrimaryWorktree", "Pass");
        const resolved = yield* dependencies.environmentResolver
          .observe(workspace.projectId, workspace.resourceBoundary.addresses)
          .pipe(
            Effect.mapError((cause) =>
              operationalFailure(
                `complete boundary observation failed: ${errorMessage(cause)}`,
              ),
            ),
            Effect.tapError((error) =>
              probe("CompleteBoundary", "Failure", error),
            ),
            Effect.tap(() => probe("CompleteBoundary", "Pass")),
          );
        if (!resolvedObservationIsConsistent(resolved)) {
          yield* probe(
            "CompleteBoundary",
            "Failure",
            operationalFailure(
              "observation entries and normalized region set differ",
            ),
          );
          return yield* Effect.fail(
            operationalFailure(
              "observation entries and normalized region set differ",
            ),
          );
        }
        const primary = yield* dependencies.environmentResolver
          .observe(workspace.projectId, [primaryAddress])
          .pipe(
            Effect.mapError((cause) =>
              operationalFailure(
                `primary workspace resource observation failed: ${errorMessage(cause)}`,
              ),
            ),
            Effect.tapError((error) =>
              probe("PrimaryWorktreeObservation", "Failure", error),
            ),
            Effect.tap(() => probe("PrimaryWorktreeObservation", "Pass")),
          );
        if (primary.entries.length !== 1 || primary.entries[0] === undefined) {
          yield* probe(
            "PrimaryWorktreeObservation",
            "Failure",
            operationalFailure(
              "primary workspace resource did not resolve exactly once",
            ),
          );
          return yield* Effect.fail(
            operationalFailure(
              "primary managed Worktree did not resolve exactly once",
            ),
          );
        }
        if (!resolvedObservationIsConsistent(primary)) {
          yield* probe(
            "PrimaryWorktreeObservation",
            "Failure",
            operationalFailure(
              "primary workspace resource observation entries and normalized set differ",
            ),
          );
          return yield* Effect.fail(
            operationalFailure(
              "primary observation entries and normalized set differ",
            ),
          );
        }
        const primaryRegion = primary.entries[0].resolved;
        const boundary = produceSandboxBoundaryV1(
          {
            workspaceId: workspace.workspaceId,
            resourceBoundaryRevision: workspace.resourceBoundaryRevision,
            responsibilityRevision: workspace.responsibilityRevision,
            boundary: workspace.resourceBoundary,
            resolvedRegions: resolved.entries.map((entry) => entry.resolved),
            primaryResourceRegion: primaryRegion,
            ownershipClaims: captured.ownershipClaims,
            policyKind,
            profile,
          },
          sha256Hex,
        );
        const limits = limitsForProfile(authoritySnapshot, profile);
        if (boundary === undefined) {
          yield* probe(
            "BoundaryMaterialization",
            "Failure",
            operationalFailure("boundary materialization failed"),
          );
          return yield* Effect.fail(
            operationalFailure(
              "boundary or operator policy materialization failed",
            ),
          );
        }
        yield* probe("BoundaryMaterialization", "Pass");
        if (limits === undefined) {
          yield* probe(
            "Limits",
            "Failure",
            operationalFailure("operator profile limits are missing"),
          );
          return yield* Effect.fail(
            operationalFailure(
              "boundary or operator policy materialization failed",
            ),
          );
        }
        yield* probe("Limits", "Pass");
        const summary = buildEffectivePolicySummary({
          payload,
          authority,
          captured,
          authoritySnapshot,
          boundary,
          limits,
          policyKind,
          selectedOsEntry,
          selectedPolicySchema,
          selection,
        });
        preparedByPayload.set(payload, {
          captured,
          boundary: workspace.resourceBoundary,
          resolvedRegions: resolved.entries.map((entry) => entry.resolved),
          primaryAddress,
          primaryRegion,
          summary,
          kind: policyKind,
          profile,
          ...(preIntentRequirement === undefined
            ? {}
            : { preIntentRequirement }),
        });
        return summary;
      }),

    preIntentSourceStaleField: (payload, trustedNow) => {
      const expected = preparedByPayload.get(payload)?.preIntentRequirement;
      return expected === undefined
        ? Effect.succeed(undefined)
        : dependencies.requirements.comparePreIntentSource({
            expected,
            trustedNow,
          });
    },

    currentPreconditions: (payload) =>
      readCurrentSourceRows(dependencies, payload).pipe(
        Effect.tapError((error) =>
          probe("CurrentPreconditions", "Failure", error),
        ),
        Effect.map((rows) =>
          evaluateCurrentPreconditions(
            payload,
            rows,
            preparedByPayload,
            dependencies.authoritySnapshot,
          ),
        ),
        Effect.tap(() => probe("CurrentPreconditions", "Pass")),
      ),
  };
};
