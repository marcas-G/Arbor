import { Effect, Layer, Option } from "effect";
import {
  CommandHandlerRegistry,
  makeWorkspaceWorkCommandHandlers,
} from "../../packages/application/src/index.js";
import { makeExecutionLifecycleCommandHandlers } from "../../packages/execution-runtime/src/index.js";
import {
  Clock,
  ExecutableApprovalStore,
  ExecutionRepository,
  ProjectRepository,
  ProjectResourceProfilePort,
  SessionRepository,
  WorkContractRevisionRepository,
  WorkReadmissionGateStore,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkWaitStore,
} from "../../packages/ports/src/index.js";

/** Test-only subset registry for workspace/work commands. */
export const WorkspaceWorkCommandRegistryTestLayer: Layer.Layer<
  CommandHandlerRegistry,
  never,
  ProjectRepository | WorkspaceRepository | SessionRepository | WorkRepository
> = Layer.effect(
  CommandHandlerRegistry,
  Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    const activations = yield* Effect.serviceOption(
      WorkspaceResourceActivationStore,
    );
    const works = yield* WorkRepository;
    const workContractRevisions = yield* Effect.serviceOption(
      WorkContractRevisionRepository,
    );
    const projectResourceProfiles = yield* Effect.serviceOption(
      ProjectResourceProfilePort,
    );
    const clock = yield* Effect.serviceOption(Clock);
    const handlers = makeWorkspaceWorkCommandHandlers({
      ...(Option.isSome(clock) ? { clock: clock.value } : {}),
      projects,
      workspaces,
      sessions,
      ...(Option.isSome(activations) ? { activations: activations.value } : {}),
      works,
      ...(Option.isSome(projectResourceProfiles)
        ? { projectResourceProfiles: projectResourceProfiles.value }
        : {}),
      ...(Option.isSome(workContractRevisions)
        ? { workContractRevisions: workContractRevisions.value }
        : {}),
    });
    return CommandHandlerRegistry.of({
      lookup: (commandType) => {
        const handler = handlers.find(
          (candidate) => candidate.commandType === commandType,
        );
        return handler === undefined ? Option.none() : Option.some(handler);
      },
    });
  }),
);

/** Test-only subset registry for execution lifecycle commands. */
export const ExecutionLifecycleCommandRegistryTestLayer: Layer.Layer<
  CommandHandlerRegistry,
  never,
  | ProjectRepository
  | WorkspaceRepository
  | SessionRepository
  | ExecutionRepository
  | WorkReadmissionGateStore
  | WorkWaitStore
> = Layer.effect(
  CommandHandlerRegistry,
  Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    const executions = yield* ExecutionRepository;
    const readmissionGate = yield* WorkReadmissionGateStore;
    const workWaits = yield* WorkWaitStore;
    const executableApprovals = yield* Effect.serviceOption(
      ExecutableApprovalStore,
    );
    const handlers = makeExecutionLifecycleCommandHandlers({
      projects,
      workspaces,
      sessions,
      executions,
      readmissionGate,
      workWaits,
      ...(Option.isSome(executableApprovals)
        ? { executableApprovals: executableApprovals.value }
        : {}),
    });
    return CommandHandlerRegistry.of({
      lookup: (commandType) => {
        const handler = handlers.find(
          (candidate) => candidate.commandType === commandType,
        );
        return handler === undefined ? Option.none() : Option.some(handler);
      },
    });
  }),
);
