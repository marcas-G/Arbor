import type { ExecutableInvocationHandler } from "@arbor/agent-runtime";
import { type ExecutionId, executionEpisode } from "@arbor/domain";
import type {
  ClockService,
  ToolCatalogPortService,
  ToolIntent,
  ToolRuntimePortService,
  WorkspaceSandboxPolicyBindingOutcome,
} from "@arbor/ports";
import { Context, Effect, Option } from "effect";
import { executeToolRuntimeWithPreparationGuard } from "../../sandbox/verification-runtime-directory.js";
import {
  buildToolExecutionContext,
  type ExecutableApprovalDependencies,
  emitRuntimeOutcomeProbe,
  handleApprovalRequiredOutcome,
  handleToolRuntimeFailure,
  type IndependentVerificationPolicyPreparer,
  type LegacyInvocationLookup,
  lookupCurrentApproval,
  lookupRecoveryInvocationRecord,
  resolveExactRecoveryBindingIdentity,
  resolveExecutionFence,
  resolveIndependentVerificationTarget,
  resolveInvocationId,
  type SandboxPolicyMaterializer,
  type VerificationFinder,
} from "./helpers.js";
import {
  type ExecutableToolHandlerQualificationProbe,
  toExecutableOutcome,
} from "./outcome.js";

const VERIFIER_FORBIDDEN_SOURCE_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "delete",
  "move",
]);

export class ExecutableToolHandler extends Context.Service<
  ExecutableToolHandler,
  ExecutableInvocationHandler
>()("arbor/ExecutableToolHandler") {}

export const makeExecutableToolHandler = (
  tools: ToolRuntimePortService,
  clock: ClockService,
  catalog: ToolCatalogPortService,
  legacyLookup?: LegacyInvocationLookup,
  approvalDependencies?: ExecutableApprovalDependencies,
  qualificationProbe?: ExecutableToolHandlerQualificationProbe,
  materializeSandboxProcessPolicy?: SandboxPolicyMaterializer,
  findVerification?: VerificationFinder,
  prepareIndependentVerificationProcessPolicy?: IndependentVerificationPolicyPreparer,
  ensureWorkspacePolicy?: (
    executionId: ExecutionId,
  ) => Effect.Effect<WorkspaceSandboxPolicyBindingOutcome, unknown>,
): ExecutableInvocationHandler => ({
  handle: (input) =>
    Effect.gen(function* () {
      const { invocation, execution, context, action } = input;
      const requestedAt = yield* clock.now();
      const exactRecoveryBindingIdentity =
        resolveExactRecoveryBindingIdentity(input);
      const executionFence = resolveExecutionFence(
        context,
        execution.executionId,
      );
      if (executionFence === undefined) {
        return yield* Effect.fail({
          _tag: "AgentActionOperationalFailure" as const,
          operation: "ToolRuntime.LeaseFenceUnavailable",
          cause: "active ExecutionOrigin is missing its lease-holder triple",
        });
      }
      const invocationId = yield* resolveInvocationId(
        execution,
        invocation,
        legacyLookup,
      );
      const currentApproval = yield* lookupCurrentApproval(
        execution.executionId,
        action,
        approvalDependencies,
      );
      const visibleRefs = yield* catalog.visibleRefs().pipe(
        Effect.mapError((cause) => ({
          _tag: "AgentActionOperationalFailure" as const,
          operation: "ToolCatalog.visibleRefs",
          cause,
        })),
      );
      const matchingRefs = visibleRefs.filter(
        (ref) => ref.name === invocation.toolName,
      );
      if (qualificationProbe !== undefined) {
        yield* Effect.promise(() =>
          qualificationProbe({
            boundary: "P4ExecutableCatalogRefs",
            executionId: execution.executionId,
            toolName: invocation.toolName,
            matchingRefs,
          }),
        );
      }
      const recoveryInvocationRecord = yield* lookupRecoveryInvocationRecord({
        matchingRefsCount: matchingRefs.length,
        invocationId,
        input,
        exactIdentity: exactRecoveryBindingIdentity,
        currentApproval,
        legacyLookup,
      });
      const toolVersion =
        matchingRefs.length === 1
          ? (matchingRefs[0]?.version as string)
          : recoveryInvocationRecord?.toolVersion;
      if (
        (matchingRefs.length !== 1 && recoveryInvocationRecord === undefined) ||
        toolVersion === undefined
      ) {
        return yield* Effect.fail({
          _tag: "AgentActionRejected" as const,
          code: "action/tool-unavailable" as const,
          safeMessage:
            matchingRefs.length === 0
              ? `tool is not visible: ${invocation.toolName}`
              : `tool identity is ambiguous: ${invocation.toolName}`,
          correction: "ChooseAlternative" as const,
        });
      }
      const intent: ToolIntent = {
        callRef: invocation.callRef,
        toolName: invocation.toolName,
        toolVersion,
        argumentsJson: invocation.argumentsJson,
        invocationId,
        approvalId: currentApproval?.approvalId ?? null,
      };
      const currentEpisode = executionEpisode(execution);
      const independentVerificationTarget =
        yield* resolveIndependentVerificationTarget({
          toolName: invocation.toolName,
          execution,
          currentEpisode,
          findVerification,
        });
      if (
        execution.binding._tag === "ExecutionBoundAgentBinding" &&
        independentVerificationTarget === undefined
      ) {
        const isVerifier =
          findVerification !== undefined &&
          Option.isSome(
            yield* findVerification(execution.executionId).pipe(
              Effect.mapError((cause) => ({
                _tag: "AgentActionOperationalFailure" as const,
                operation: "ReadOnlySubagent.VerifierCheck",
                cause,
              })),
            ),
          );
        const toolRef = matchingRefs[0];
        if (isVerifier) {
          const resolvedTool =
            toolRef === undefined
              ? undefined
              : yield* catalog
                  .resolveForModel({
                    name: invocation.toolName,
                    version: toolVersion,
                    hash: toolRef.hash,
                  })
                  .pipe(
                    Effect.mapError((cause) => ({
                      _tag: "AgentActionOperationalFailure" as const,
                      operation: "VerifierGuard.CatalogResolve",
                      cause,
                    })),
                  );
          if (
            VERIFIER_FORBIDDEN_SOURCE_WRITE_TOOLS.has(invocation.toolName) ||
            resolvedTool === undefined ||
            resolvedTool.sideEffectSemantics !== "ReadOnly" ||
            resolvedTool.capabilityMetadata.includes("fs:write")
          ) {
            return yield* Effect.fail({
              _tag: "AgentActionRejected" as const,
              code: "action/tool-unavailable" as const,
              safeMessage: `Independent Verifier is prohibited from executing source-write or mutating tool: ${invocation.toolName}`,
              correction: "ChooseAlternative" as const,
            });
          }
        } else if (toolRef !== undefined) {
          const resolvedTool = yield* catalog
            .resolveForModel({
              name: invocation.toolName,
              version: toolVersion,
              hash: toolRef.hash,
            })
            .pipe(
              Effect.mapError((cause) => ({
                _tag: "AgentActionOperationalFailure" as const,
                operation: "ReadOnlySubagent.CatalogResolve",
                cause,
              })),
            );
          if (
            resolvedTool.sideEffectSemantics !== "ReadOnly" ||
            resolvedTool.capabilityMetadata.some((cap) => cap !== "fs:read")
          ) {
            return yield* Effect.fail({
              _tag: "AgentActionRejected" as const,
              code: "action/tool-unavailable" as const,
              safeMessage: `ReadOnlySubagent is restricted to read-only filesystem inspection tools; ${invocation.toolName} is prohibited`,
              correction: "ChooseAlternative" as const,
            });
          }
        }
      }
      if (
        invocation.toolName === "shell" &&
        ensureWorkspacePolicy !== undefined &&
        currentEpisode !== undefined
      ) {
        yield* ensureWorkspacePolicy(execution.executionId).pipe(
          Effect.mapError((cause) => ({
            _tag: "AgentActionOperationalFailure" as const,
            operation: "WorkspaceSandboxPolicyBinding",
            cause,
          })),
        );
      }
      const toolContext = buildToolExecutionContext({
        input,
        requestedAt,
        executionFence,
        currentEpisode,
        independentVerificationTarget,
        exactRecoveryBindingIdentity,
        currentApproval,
        prepareIndependentVerificationProcessPolicy,
        materializeSandboxProcessPolicy,
      });
      const invoked = yield* executeToolRuntimeWithPreparationGuard(
        tools.invoke(intent, toolContext),
      );
      yield* emitRuntimeOutcomeProbe({
        qualificationProbe,
        input,
        intent,
        currentApproval,
        exactRecoveryBindingIdentity,
        invoked,
      });
      if (invoked.ok !== true) {
        return yield* handleToolRuntimeFailure(invoked);
      }
      const result = invoked.value;
      if (result._tag === "ApprovalRequired") {
        return yield* handleApprovalRequiredOutcome({
          result,
          input,
          intent,
          toolVersion,
          requestedAt,
          independentVerificationTarget,
          approvalDependencies,
        });
      }
      const outcome = toExecutableOutcome(result, {
        context: toolContext,
        intent,
      });
      return outcome._tag === "Observation"
        ? { ...outcome, invocationId: intent.invocationId }
        : outcome;
    }),
});
