import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  LegacyDirectiveHandler,
  LegacyDirectiveOutcome,
} from "@arbor/agent-runtime";
import {
  deriveFormationIds,
  formationAssignPlan,
  formationCreatePlan,
  formationPathOf,
  isChildWorkspaceProposal,
  newFormationProposalId,
  newUuid7,
  semanticRequestFingerprint,
  validateCapabilityCeiling,
} from "@arbor/application";
import {
  admitFormationProposal,
  CommandId,
  ExecutionId,
  parse,
  READ_ONLY_SUBAGENT_MOUNT_ACCESS,
  SessionId,
  ToolInvocationId,
  validateReadOnlySubagentSpec,
} from "@arbor/domain";
import type {
  CanonicalToolObservation,
  ExecutionDriverError,
} from "@arbor/ports";
import { bounded } from "@arbor/tool-runtime";
import { Effect, Option } from "effect";
import {
  defaultGlobalCustomizationRoots,
  discoverSubagentProfilesFromRoots,
  isWorkspaceRootTrusted,
} from "../settings/workspace-customization-loader.js";

const driverError = (cause: unknown): ExecutionDriverError => ({
  _tag: "ExecutionDriverOperationalFailure",
  stage: "ActionLedger",
  sourceTag: "LegacyDirectiveHandler",
  cause,
});

const observation = (
  source: "Runtime" | "Tool",
  text: string,
): LegacyDirectiveOutcome => ({
  _tag: "Observation",
  source,
  observation: bounded(text),
});

const _toOutcome = (
  result: CanonicalToolObservation,
): LegacyDirectiveOutcome => {
  switch (result._tag) {
    case "Success":
    case "ExpectedFailure":
      return {
        _tag: "Observation",
        source: "Tool",
        observation: result.observation,
      };
    case "Denied":
      return observation("Runtime", `tool denied: ${result.reason}`);
    case "ApprovalRequired":
      return observation(
        "Runtime",
        "executable approval handoff requires the AgentLoop action route",
      );
    case "Interrupted":
      return observation("Runtime", "tool invocation interrupted");
    case "OutcomeUnknown":
      return observation("Runtime", "tool outcome unknown");
    case "RuntimeFailure":
      return observation("Runtime", `tool runtime failure: ${result.cause}`);
    case "SandboxProviderUnavailable":
      return observation("Runtime", "sandbox process provider unavailable");
    case "SandboxPolicyRequiredInterruption":
      return {
        _tag: "Unsupported",
        reason:
          "sandbox policy decision requires the durable AgentLoop action route",
      };
    case "ReconciledNoEffect":
      return {
        _tag: "Observation",
        source: "Tool",
        observation: result.observation,
      };
  }
};

/** Deterministic 12-hex tail for a ToolInvocationId: model-returned call
 * refs are arbitrary strings (e.g. OpenAI-style "call_0_..."), so the id is
 * derived through a stable hash — same callRef converges on the same
 * invocationId across replays, and the result is always a valid uuid-v7
 * tail ([0-9a-f]{12}). */
const _toolInvocationIdFor = (callRef: string) =>
  parse(ToolInvocationId)(
    `tin_018f2b3c-4d5e-7abc-8def-${createHash("sha256")
      .update(callRef)
      .digest("hex")
      .slice(0, 12)}`,
  );

export interface ProposeChildWorkspaceDependencies {
  readonly gateway: import("@arbor/application").CommandGatewayService;
  readonly workspaces: import("@arbor/ports").WorkspaceRepositoryService;
  readonly proposals: import("@arbor/ports").FormationProposalStoreService;
  readonly tx: import("@arbor/ports").TransactionPortService;
  readonly clock: import("@arbor/ports").ClockService;
  readonly ids?: import("@arbor/ports").IdGeneratorService;
}

/** P6 `01` §4: first-layer proposals go to the governance gate (D1);
 * deep-layer formation executes directly under the projected
 * `CreateChildWorkspaceAuthority` (P6 `03` §3). Exported for task-level
 * tests; wired into the slice handler set below. */
export const makeProposeChildWorkspaceHandler = (
  dependencies: ProposeChildWorkspaceDependencies,
): LegacyDirectiveHandler => ({
  kind: "ProposeChildWorkspace",
  handle: ({ directive, execution, context }) =>
    Effect.gen(function* () {
      if (directive._tag !== "ProposeChildWorkspace") {
        return {
          _tag: "Unsupported" as const,
          reason: "not a ProposeChildWorkspace",
        };
      }
      if (!isChildWorkspaceProposal(directive.spec)) {
        return observation(
          "Runtime",
          "formation proposal rejected: malformed ChildWorkspaceProposal payload",
        );
      }
      const spec = directive.spec;
      const proposalSeed =
        dependencies.ids === undefined
          ? `${execution.executionId}:${JSON.stringify(spec)}`
          : yield* dependencies.ids.generate<string>("FormationProposalId");
      const proposalId = newFormationProposalId(proposalSeed);
      const record = admitFormationProposal({
        proposalId,
        parentWorkspaceId: execution.workspaceId,
        proposal: spec,
      });
      const parent = yield* dependencies.tx.transact(
        dependencies.workspaces.findById(execution.workspaceId),
      );
      if (Option.isNone(parent)) {
        return observation(
          "Runtime",
          "formation rejected (non-fatal): proposing workspace not found",
        );
      }
      const ceilingError = validateCapabilityCeiling({
        parentBoundary: parent.value.resourceBoundary,
        draftBoundary: spec.resourceBoundaryDraft,
      });
      if (ceilingError !== null) {
        return observation(
          "Runtime",
          `formation rejected (non-fatal): ${JSON.stringify(ceilingError)}`,
        );
      }
      const path = formationPathOf(parent.value);
      if (path === "FirstLayer") {
        yield* dependencies.tx.transact(dependencies.proposals.insert(record));
        return observation(
          "Runtime",
          `governance: formation proposal ${proposalId} admitted (revision 1); human approval is required before the workspace is created — do NOT call this or any other tool again for this request. Reply to the user NOW in plain text: state that the proposal was submitted and is awaiting their approval (they can approve it on the Queue page).`,
        );
      }
      const formationIds = deriveFormationIds(proposalId, 1);
      const create = formationCreatePlan({
        snapshot: record,
        ids: formationIds,
        projectId: execution.projectId,
        actor: context.principal as never,
        principal: context.principal,
      });
      const createReceipt = yield* dependencies.gateway.execute(
        {
          commandType: "CreateChildWorkspace",
          commandId: formationIds.createCommandId,
          projectId: execution.projectId,
          actor: context.principal as never,
          issuedAt: yield* dependencies.clock.now(),
          payload: create.payload,
        },
        context,
        create.authority,
      );
      if (createReceipt.resolution._tag !== "Committed") {
        const reason =
          createReceipt.resolution._tag === "TerminalRejected"
            ? JSON.stringify(createReceipt.resolution.error)
            : "operational failure";
        return observation(
          "Runtime",
          `formation rejected (non-fatal): ${reason}`,
        );
      }
      const assign = formationAssignPlan({
        snapshot: record,
        ids: formationIds,
        projectId: execution.projectId,
        actor: context.principal as never,
        principal: context.principal,
      });
      if (assign !== null) {
        yield* dependencies.gateway.execute(
          {
            commandType: "AssignWork",
            commandId: formationIds.assignCommandId,
            projectId: execution.projectId,
            actor: context.principal as never,
            issuedAt: yield* dependencies.clock.now(),
            payload: assign.payload,
          },
          context,
          assign.authority,
        );
      }
      return observation(
        "Runtime",
        `formed child workspace ${formationIds.workspaceId} (deep layer)`,
      );
    }).pipe(Effect.mapError(driverError)),
});

/** v2.0 BE-P0-17: `spawn_specialist` / `Specialist` is retired for new writes.
 * Use `makeSpawnReadOnlySubagentHandler` (`spawn_agent` / `ReadOnlySubagent`)
 * which enforces read-only mount (`--ro-bind`) and strictly read-only tools. */
export const makeSpawnSpecialistHandler = (
  _dependencies: ProposeChildWorkspaceDependencies,
): LegacyDirectiveHandler => ({
  kind: "SpawnSpecialist",
  handle: ({ directive }) => {
    if (directive._tag !== "SpawnSpecialist") {
      return Effect.succeed({
        _tag: "Unsupported" as const,
        reason: "not a SpawnSpecialist",
      });
    }
    return Effect.succeed(
      observation(
        "Runtime",
        "spawn_specialist is retired in v2.0; use spawn_agent (ReadOnlySubagent) with read-only mount and no write/shell tools",
      ),
    );
  },
});

/** v2.0 BE-P0-17: Strictly read-only `ReadOnlySubagent` (`spawn_agent`).
 * Enforces `ReadOnly` mount access (`--ro-bind`) and forbids `fs:write` / `shell:exec`. */
export interface SpawnReadOnlySubagentHandler {
  readonly kind: "SpawnReadOnlySubagent";
  readonly handle: (input: {
    readonly directive: {
      readonly _tag: "SpawnReadOnlySubagent";
      readonly spec: unknown;
    };
    readonly execution: Parameters<
      LegacyDirectiveHandler["handle"]
    >[0]["execution"];
    readonly context: Parameters<
      LegacyDirectiveHandler["handle"]
    >[0]["context"];
  }) => ReturnType<LegacyDirectiveHandler["handle"]>;
}

export const makeSpawnReadOnlySubagentHandler = (
  dependencies: ProposeChildWorkspaceDependencies,
): SpawnReadOnlySubagentHandler => ({
  kind: "SpawnReadOnlySubagent",
  handle: ({ directive, execution, context }) =>
    Effect.gen(function* () {
      const validated = validateReadOnlySubagentSpec(directive.spec);
      if (!validated.ok) {
        return observation(
          "Runtime",
          `spawn_agent rejected: ${validated.error._tag === "AuthorityDenied" ? validated.error.reason : validated.error._tag}`,
        );
      }
      if (execution.stopRequestedAt !== null) {
        return observation(
          "Runtime",
          "spawn_agent refused: execution is in quiescence (stop requested)",
        );
      }
      const spec = validated.value;
      let resolvedMission = spec.mission;
      if (spec.agentProfile !== undefined) {
        const workspaceRecord = yield* Effect.match(
          dependencies.tx.transact(
            dependencies.workspaces.findById(execution.workspaceId),
          ),
          {
            onFailure: () => Option.none(),
            onSuccess: (found) => found,
          },
        );
        const workspaceAddresses = Option.isSome(workspaceRecord)
          ? workspaceRecord.value.resourceBoundary?.addresses
          : undefined;
        const rootAddress = Array.isArray(workspaceAddresses)
          ? workspaceAddresses.find(
              (entry) =>
                (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
                typeof entry.path === "string" &&
                entry.path.length > 0,
            )
          : undefined;
        const workspaceRoot =
          rootAddress && "path" in rootAddress ? rootAddress.path : undefined;
        const profileRoots = [
          ...defaultGlobalCustomizationRoots().agentRoots,
          ...(workspaceRoot !== undefined &&
          isWorkspaceRootTrusted(workspaceRoot)
            ? [join(workspaceRoot, ".arbor", "agents")]
            : []),
        ];
        const profile = discoverSubagentProfilesFromRoots(profileRoots).find(
          (candidate) => candidate.name === spec.agentProfile,
        );
        if (profile !== undefined) {
          resolvedMission = `[Subagent Profile: ${profile.name} (${profile.description})]\n${profile.instructions}\n\n[Mission]\n${spec.mission}`;
        }
      }
      const spawnSeed = `${execution.executionId}:${randomUUID()}`;
      const executionId = parse(ExecutionId)(
        `exe_${newUuid7("subagent", spawnSeed)}`,
      );
      const sessionId = parse(SessionId)(
        `ses_${newUuid7("subagent", spawnSeed)}`,
      );
      const commandId = parse(CommandId)(
        `cmd_${newUuid7("subagent-admit", spawnSeed)}`,
      );
      const payload = {
        _tag: "ExecutionBound" as const,
        executionId,
        workspaceId: execution.workspaceId,
        parentExecutionId: execution.executionId,
        mission: resolvedMission,
        sessionId,
      };
      const authority = {
        _tag: "AdmitExecutionAuthority" as const,
        submissionOrigin: "ExecutionOrigin" as const,
        principal: context.principal,
        commandId,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "AdmitExecution",
          projectId: execution.projectId,
          actor: context.principal as never,
          schemaVersion: "1",
          payload,
        }),
        projectId: execution.projectId,
        commandKind: "AdmitExecution" as const,
        workspaceId: execution.workspaceId,
        bindingKind: "ExecutionBound" as const,
      };
      const receipt = yield* dependencies.gateway.execute(
        {
          commandType: "AdmitExecution",
          commandId,
          projectId: execution.projectId,
          actor: context.principal as never,
          issuedAt: yield* dependencies.clock.now(),
          payload,
        },
        context,
        authority,
      );
      if (receipt.resolution._tag !== "Committed") {
        const reason =
          receipt.resolution._tag === "TerminalRejected"
            ? JSON.stringify(receipt.resolution.error)
            : "operational failure";
        return observation(
          "Runtime",
          `spawn_agent rejected (non-fatal): ${reason}`,
        );
      }
      return observation(
        "Runtime",
        `ReadOnlySubagent admitted ${executionId} (mountAccess=${READ_ONLY_SUBAGENT_MOUNT_ACCESS}, capabilities=${spec.allowedCapabilities.join(",")}, mission: ${spec.mission})`,
      );
    }).pipe(Effect.mapError(driverError)),
});
