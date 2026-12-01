import type { Execution, ProviderTurnId } from "@arbor/domain";
import {
  projectSessionTimeline,
  type SessionTimelineProjection,
} from "@arbor/model-context";
import type {
  AgentLoopStepIdentity,
  PortableInputItem,
  SessionEntryRecord,
  SettledProviderTurnResult,
} from "@arbor/ports";
import { Effect } from "effect";
import type { decodeUniqueNativePortableFrontier } from "../../checkpoint/native-evidence.js";
import type { DecisionCursor } from "../startup-recovery.js";
import type { NativePortableFrontierError } from "./errors.js";
import {
  type PortableFrontierDependencies,
  resolveNativeCheckpointSource,
  validateNativeManifestAndReceipt,
} from "./native-portable-frontier-helpers.js";

/** Reconstruct the exact portable context of a native checkpoint whose model
 * binding no longer matches, without committing the replacement checkpoint. */
export const reconstructNativePortableFrontier = (
  dependencies: PortableFrontierDependencies,
  phase: {
    readonly cursor: DecisionCursor;
    readonly nativeCheckpoint: NonNullable<
      SessionTimelineProjection["nativeCheckpoint"]
    >;
    readonly nativeCheckpointIsInherited: boolean;
    readonly nativeCheckpointProviderTurnId: string;
    readonly nativeProviderTurnId: ProviderTurnId;
    readonly expectedCheckpointOwnerExecutionId: Execution["executionId"];
    readonly checkpointSourceIdentity: AgentLoopStepIdentity;
    readonly checkpointFrontier: ReturnType<
      typeof decodeUniqueNativePortableFrontier
    >;
    readonly checkpointReceipt: SettledProviderTurnResult;
    readonly checkpointManifestJson: Record<string, unknown> | undefined;
    readonly checkpointNativeProviderTurnId: ProviderTurnId;
    readonly currentBindingFingerprint: string;
    readonly providerNativeSupported: boolean;
    readonly recentSessionEntries: ReadonlyArray<SessionEntryRecord>;
    readonly reasoningProjectionBinding: Parameters<
      typeof projectSessionTimeline
    >[3];
    readonly reasoningAttachmentBlobs: ReadonlyMap<string, Uint8Array>;
  },
) =>
  Effect.gen(function* () {
    let { turn, repairAttempt } = phase.cursor;
    const resolved = yield* resolveNativeCheckpointSource(dependencies, phase);
    if (!phase.nativeCheckpointIsInherited) {
      turn = resolved.sourceStepIdentity.logicalStepNo;
      repairAttempt = resolved.sourceStepIdentity.repairAttempt;
    }
    const validated = yield* validateNativeManifestAndReceipt(dependencies, {
      nativeCheckpoint: phase.nativeCheckpoint,
      nativeCheckpointProviderTurnId: phase.nativeCheckpointProviderTurnId,
      nativeProviderTurnId: phase.nativeProviderTurnId,
      expectedCheckpointOwnerExecutionId:
        phase.expectedCheckpointOwnerExecutionId,
      nativeManifest: resolved.nativeManifest,
      sourceStepIdentity: resolved.sourceStepIdentity,
      sourceStep: resolved.sourceStep,
    });
    const postCheckpointEntries = phase.recentSessionEntries.filter(
      (entry) => entry.sequence > phase.nativeCheckpoint.sequence,
    );
    const postCheckpointProjection = projectSessionTimeline(
      postCheckpointEntries,
      phase.currentBindingFingerprint,
      phase.providerNativeSupported,
      phase.reasoningProjectionBinding,
      phase.reasoningAttachmentBlobs,
    );
    if (postCheckpointProjection.nativeCheckpoint !== undefined) {
      return yield* Effect.fail<NativePortableFrontierError>({
        _tag: "AgentLoopStepReplayBindingMismatch",
      });
    }
    const portableContextRefs = [
      ...validated.nativeContextRefs,
      ...postCheckpointProjection.contextRefs,
    ];
    if (
      portableContextRefs.length === 0 ||
      new Set(portableContextRefs).size !== portableContextRefs.length
    ) {
      return yield* Effect.fail<NativePortableFrontierError>({
        _tag: "AgentLoopStepReplayBindingMismatch",
      });
    }
    const firstSequence =
      typeof validated.nativeInputFrontier.firstSequence === "number"
        ? validated.nativeInputFrontier.firstSequence
        : postCheckpointProjection.frontier.firstSequence;
    const lastSequence =
      postCheckpointProjection.frontier.lastSequence ??
      (typeof validated.nativeInputFrontier.lastSequence === "number"
        ? validated.nativeInputFrontier.lastSequence
        : null);
    if (
      (firstSequence === null) !== (lastSequence === null) ||
      (firstSequence !== null &&
        lastSequence !== null &&
        lastSequence < firstSequence)
    ) {
      return yield* Effect.fail<NativePortableFrontierError>({
        _tag: "AgentLoopStepReplayBindingMismatch",
      });
    }
    const portableItems = [
      ...(validated.nativeInputItems as ReadonlyArray<PortableInputItem>),
      ...postCheckpointProjection.inputItems,
    ];
    return {
      cursor: { turn, repairAttempt },
      sourceStepIdentity: resolved.sourceStepIdentity,
      sourceStep: resolved.sourceStep,
      sourceStepLinks: resolved.sourceStepLinks,
      nativeManifestJson: validated.nativeManifestJson,
      portableContextRefs,
      firstSequence,
      lastSequence,
      portableItems,
    };
  });
