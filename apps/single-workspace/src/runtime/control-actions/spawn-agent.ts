import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentActionHandler } from "@arbor/agent-runtime";
import type { CommandGatewayService } from "@arbor/application";
import { newUuid7, semanticRequestFingerprint } from "@arbor/application";
import {
  CommandId,
  ExecutionId,
  type ExecutionSettlement,
  parse,
  READ_ONLY_SUBAGENT_MOUNT_ACCESS,
  readOnlySubagentSettlementEntryKey,
  SessionId,
  settlementFingerprint,
  specialistSettlementEntryKey,
  validateReadOnlySubagentSpec,
} from "@arbor/domain";
import type {
  ClockService,
  InboxProjectionStoreService,
  SessionRepositoryService,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  defaultGlobalCustomizationRoots,
  discoverSubagentProfilesFromRoots,
  isWorkspaceRootTrusted,
} from "../../settings/workspace-customization-loader.js";
import { actionOperationalFailure } from "./command-receipts.js";

export const SUBAGENT_EXECUTION_TIMEOUT_MS = 300_000;
const MAX_SUBAGENT_OUTPUT_CHARS = 12_000;

export interface SpawnAgentActionDependencies {
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly sessions: Pick<SessionRepositoryService, "listEntries"> &
    Partial<Pick<SessionRepositoryService, "listRecentEntries">>;
  readonly inbox?: Partial<
    Pick<InboxProjectionStoreService, "admitUpsert" | "markConsumed">
  >;
  readonly runSubagentExecution?: (
    executionId: ExecutionId,
  ) => Effect.Effect<ExecutionSettlement | null, unknown>;
}

const observation = (text: string) => ({
  _tag: "Observation" as const,
  source: "Runtime" as const,
  observation: {
    text,
    truncated: false,
  },
});

const extractAssistantText = (payload: unknown): string | undefined => {
  if (typeof payload !== "object" || payload === null) return undefined;
  const record = payload as Readonly<Record<string, unknown>>;
  if (
    record._tag === "AssistantMessage" &&
    typeof record.text === "string" &&
    record.text.trim().length > 0
  ) {
    return record.text.trim();
  }
  if (typeof record.text === "string" && record.text.trim().length > 0) {
    return record.text.trim();
  }
  if (
    typeof record.modelText === "string" &&
    record.modelText.trim().length > 0
  ) {
    return record.modelText.trim();
  }
  return undefined;
};

const summarizeSettlement = (
  settlement: ExecutionSettlement | null,
): string => {
  if (settlement === null) {
    return "Subagent did not produce a terminal settlement.";
  }
  if (settlement._tag === "Completed") {
    return "Subagent completed read-only inspection.";
  }
  if (settlement._tag === "Failed") {
    return `Subagent failed: ${settlement.failure.reason}`;
  }
  if (settlement._tag === "Interrupted") {
    const reason =
      "reason" in settlement.result &&
      typeof settlement.result.reason === "string"
        ? settlement.result.reason
        : settlement.result._tag;
    return `Subagent interrupted: ${reason}`;
  }
  return `Subagent settled (${settlement._tag}).`;
};

export const spawnAgentHandler = (
  dependencies: SpawnAgentActionDependencies,
): AgentActionHandler => ({
  action: "SpawnReadOnlySubagent",
  handle: ({ action, execution, context }) =>
    Effect.gen(function* () {
      if (action._tag !== "SpawnReadOnlySubagent") {
        return yield* Effect.fail({
          _tag: "AgentActionOperationalFailure" as const,
          operation: "SpawnReadOnlySubagent.dispatch",
          cause:
            "SpawnReadOnlySubagent handler received a different AgentAction",
        });
      }
      if (execution.binding._tag === "ExecutionBoundAgentBinding") {
        return yield* Effect.fail({
          _tag: "AgentActionRejected" as const,
          code: "action/not-applicable" as const,
          safeMessage:
            "nested spawn_agent calls inside a subagent or verifier are prohibited",
          correction: "ChooseAlternative" as const,
        });
      }
      if (execution.stopRequestedAt !== null) {
        return observation(
          JSON.stringify({
            ok: false,
            rejected: true,
            reason: "execution is in quiescence (stop requested)",
          }),
        );
      }

      const validated = validateReadOnlySubagentSpec({
        mission: action.mission,
        constraints: action.constraints,
        mountAccess: READ_ONLY_SUBAGENT_MOUNT_ACCESS,
        allowedCapabilities: ["fs:read"],
        ...(action.agentProfile !== undefined
          ? { agentProfile: action.agentProfile }
          : {}),
      });
      if (!validated.ok) {
        return observation(
          JSON.stringify({
            ok: false,
            rejected: true,
            reason:
              validated.error._tag === "AuthorityDenied"
                ? validated.error.reason
                : validated.error._tag,
          }),
        );
      }
      const spec = validated.value;
      const constraintsSection =
        spec.constraints.length > 0
          ? `\n\n[Constraints]\n${spec.constraints.map((c) => `- ${c}`).join("\n")}`
          : "";
      let resolvedMission = `${spec.mission}${constraintsSection}`;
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
          resolvedMission = `[Subagent Profile: ${profile.name} (${profile.description})]\n${profile.instructions}\n\n[Mission]\n${resolvedMission}`;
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
          JSON.stringify({
            ok: false,
            rejected: true,
            reason,
          }),
        );
      }

      if (dependencies.runSubagentExecution === undefined) {
        return observation(
          JSON.stringify({
            ok: true,
            executionId,
            sessionId,
            status: "Admitted",
            mountAccess: READ_ONLY_SUBAGENT_MOUNT_ACCESS,
            capabilities: spec.allowedCapabilities,
            mission: spec.mission,
          }),
        );
      }

      const runOutcome = yield* Effect.match(
        dependencies
          .runSubagentExecution(executionId)
          .pipe(Effect.timeoutOption(SUBAGENT_EXECUTION_TIMEOUT_MS)),
        {
          onFailure: (cause) => ({
            _tag: "Error" as const,
            message: cause instanceof Error ? cause.message : String(cause),
          }),
          onSuccess: (maybeSettlement) =>
            Option.isNone(maybeSettlement)
              ? { _tag: "TimedOut" as const }
              : { _tag: "Settled" as const, settlement: maybeSettlement.value },
        },
      );

      if (runOutcome._tag === "Error") {
        return observation(
          JSON.stringify({
            ok: false,
            executionId,
            sessionId,
            status: "Error",
            summary: `Subagent execution failed: ${runOutcome.message}`,
            output: null,
          }),
        );
      }
      if (runOutcome._tag === "TimedOut") {
        return observation(
          JSON.stringify({
            ok: false,
            executionId,
            sessionId,
            status: "TimedOut",
            summary: `Subagent execution timed out after ${SUBAGENT_EXECUTION_TIMEOUT_MS}ms.`,
            output: null,
          }),
        );
      }

      const entries = yield* dependencies.tx.transact(
        dependencies.sessions.listRecentEntries !== undefined
          ? dependencies.sessions.listRecentEntries(sessionId, 32)
          : dependencies.sessions.listEntries(sessionId, 0, 200),
      );
      let latestOutput: string | null = null;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (entry === undefined || entry.entryKind !== "ModelOutput") continue;
        const text = extractAssistantText(entry.payload);
        if (text !== undefined) {
          latestOutput =
            text.length > MAX_SUBAGENT_OUTPUT_CHARS
              ? `${text.slice(0, MAX_SUBAGENT_OUTPUT_CHARS)}\n...[truncated]`
              : text;
          break;
        }
      }

      const settlement = runOutcome.settlement;
      // Synchronous spawn_agent delivers the subagent output directly into the
      // parent execution's tool observation. Pre-mark the specialist settlement
      // inbox keys as consumed so workflow-signal-consumer's ON CONFLICT DO
      // NOTHING never triggers a redundant phantom InboxEpisode wakeup.
      if (
        settlement !== null &&
        dependencies.inbox?.admitUpsert !== undefined &&
        dependencies.inbox.markConsumed !== undefined
      ) {
        const admitUpsert = dependencies.inbox.admitUpsert;
        const markConsumed = dependencies.inbox.markConsumed;
        const fingerprint = settlementFingerprint(settlement);
        const now = yield* dependencies.clock.now();
        const summary = `Specialist ${executionId} settled ${settlement._tag}`;
        const keys = [
          specialistSettlementEntryKey(executionId, fingerprint),
          readOnlySubagentSettlementEntryKey(executionId, fingerprint),
        ];
        yield* Effect.match(
          dependencies.tx.transact(
            Effect.forEach(keys, (entryKey) =>
              Effect.gen(function* () {
                yield* admitUpsert({
                  recipientWorkspaceId: execution.workspaceId,
                  entryKey,
                  kind: "SpecialistSettled",
                  summary,
                  admittedAt: now,
                });
                yield* markConsumed(execution.workspaceId, entryKey);
              }),
            ),
          ),
          {
            onFailure: () => undefined,
            onSuccess: () => undefined,
          },
        );
      }
      return observation(
        JSON.stringify({
          ok: settlement?._tag === "Completed",
          executionId,
          sessionId,
          status: settlement?._tag ?? "Unknown",
          summary: summarizeSettlement(settlement),
          output: latestOutput,
        }),
      );
    }).pipe(Effect.mapError(actionOperationalFailure("SpawnReadOnlySubagent"))),
});
