import type { ArtifactId, CanonicalResourceRegion } from "@arbor/domain";
import type {
  BackgroundProcessPortService,
  SandboxPortService,
  ToolDefinition,
  ToolExecutionContext,
  ToolIntent,
  ToolRuntimeError,
} from "@arbor/ports";
import { Effect, Exit, Scope } from "effect";
import type { FilesystemAddress } from "../requested-resources.js";
import { bounded, operationalFailure } from "./errors.js";
import type { makeProcessRunner } from "./process-runner.js";
import type {
  ReadArtifactOutcome,
  ToolExecutionResult,
  ToolExecutor,
  ToolLifecycleHookRunner,
} from "./types.js";

const extractHookTargetPath = (argumentsJson: string): string | undefined => {
  try {
    const parsed = JSON.parse(argumentsJson) as Record<string, unknown>;
    if (typeof parsed.path === "string" && parsed.path.length > 0) {
      return parsed.path;
    }
    if (typeof parsed.filePath === "string" && parsed.filePath.length > 0) {
      return parsed.filePath;
    }
    const target = parsed.target as Record<string, unknown> | undefined;
    if (typeof target?.path === "string" && target.path.length > 0) {
      return target.path;
    }
    const source = parsed.source as Record<string, unknown> | undefined;
    if (typeof source?.path === "string" && source.path.length > 0) {
      return source.path;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/** Execute inside the admitted sandbox, or reuse the exact recovered outcome.
 *
 * The sandbox handle is a scoped resource (E07): its close runs under the
 * invocation's own Scope on success, typed failure, defect and interruption
 * alike. The prior hand-written close covered only the typed paths, so an
 * interrupted executor leaked the adapter handle. Close keeps its existing
 * typed contract: a failed close still wins over the executor outcome as
 * `ToolRuntimeCleanupFailure`, and `priorFailure` is preserved when the
 * executor also failed. */
export const executeAdmittedTool = (
  intent: ToolIntent,
  context: ToolExecutionContext,
  processExecutionContext: ToolExecutionContext,
  definition: ToolDefinition,
  executor: ToolExecutor,
  sandbox: SandboxPortService,
  address: FilesystemAddress | undefined,
  region: CanonicalResourceRegion | undefined,
  regions: ReadonlyArray<CanonicalResourceRegion>,
  recoveredToolOutcome: ToolExecutionResult | undefined,
  runProcessFor: ReturnType<typeof makeProcessRunner>,
  webSearch?: import("@arbor/ports").WebSearchPortService,
  readArtifact?: (
    artifactId: ArtifactId,
  ) => Effect.Effect<ReadArtifactOutcome, unknown>,
  backgroundProcess?: BackgroundProcessPortService,
  runToolLifecycleHook?: ToolLifecycleHookRunner,
): Effect.Effect<ToolExecutionResult, ToolRuntimeError> => {
  if (recoveredToolOutcome !== undefined) {
    return Effect.succeed(recoveredToolOutcome);
  }
  const acquire = sandbox
    .open(
      executor.processCapability === "SandboxProcess" &&
        processExecutionContext.sandboxProcessMountBindings !== undefined
        ? {
            executionId: context.executionId,
            workspaceId: context.workspaceId,
            mounts: processExecutionContext.sandboxProcessMountBindings,
          }
        : address === undefined || region === undefined
          ? {
              executionId: context.executionId,
              workspaceId: context.workspaceId,
              regions,
            }
          : {
              executionId: context.executionId,
              workspaceId: context.workspaceId,
              mounts: [
                {
                  ref: "workspace",
                  address,
                  region,
                  access: executor.write ? "ReadWrite" : "ReadOnly",
                },
              ],
            },
    )
    .pipe(
      Effect.mapError(
        operationalFailure("SandboxOpen", String(intent.invocationId)),
      ),
    );
  return Effect.scopedWith((scope) =>
    Effect.gen(function* () {
      const handle = yield* acquire;
      let closed: Exit.Exit<void, unknown> | undefined;
      yield* Scope.addFinalizerExit(scope, (exit) =>
        Effect.match(sandbox.close(handle), {
          onFailure: (cause) => {
            closed = Exit.die({ _tag: "SandboxCloseFailed", cause });
            return Effect.void;
          },
          onSuccess: (value) => {
            if (exit._tag !== "Failure") closed = Exit.succeed(value);
            return Effect.void;
          },
        }),
      );
      const targetPath = extractHookTargetPath(intent.argumentsJson);
      const hookProcessRunner =
        executor.processCapability === "SandboxProcess"
          ? runProcessFor(processExecutionContext, handle, intent)
          : undefined;
      if (runToolLifecycleHook !== undefined) {
        const preHook = yield* runToolLifecycleHook({
          event: "PreToolUse",
          intent,
          context: processExecutionContext,
          definition,
          ...(targetPath !== undefined ? { targetPath } : {}),
          ...(hookProcessRunner !== undefined
            ? { processRunner: hookProcessRunner }
            : {}),
        });
        if (!preHook.allowed) {
          yield* Scope.close(scope, Exit.void);
          const feedback =
            preHook.feedbackToModel?.trim() ||
            `Blocked by PreToolUse hook ${preHook.blockedByHookId ?? "unknown"}`;
          return {
            settlement: {
              _tag: "ExpectedFailure" as const,
              code: "lifecycle_hook_blocked",
              summary: feedback.slice(0, 240),
            },
            observation: bounded(feedback),
            resultRef: null,
          };
        }
      }
      const executed = yield* Effect.match(
        executor.execute({
          intent,
          definition,
          context: processExecutionContext,
          sandbox: handle,
          regions,
          ...(hookProcessRunner !== undefined
            ? { runProcess: hookProcessRunner }
            : {}),
          ...(webSearch === undefined ? {} : { webSearch }),
          ...(readArtifact === undefined ? {} : { readArtifact }),
          ...(backgroundProcess === undefined ? {} : { backgroundProcess }),
        }),
        {
          onFailure: (cause) => ({ ok: false as const, cause }),
          onSuccess: (value) => ({ ok: true as const, value }),
        },
      );
      let postHookOutcome: ToolExecutionResult | undefined;
      if (executed.ok && runToolLifecycleHook !== undefined) {
        const postHook = yield* runToolLifecycleHook({
          event: "PostToolUse",
          intent,
          context: processExecutionContext,
          definition,
          outcome: executed.value,
          ...(targetPath !== undefined ? { targetPath } : {}),
          ...(hookProcessRunner !== undefined
            ? { processRunner: hookProcessRunner }
            : {}),
        });
        if (!postHook.allowed) {
          const feedback =
            postHook.feedbackToModel?.trim() || "Blocked by PostToolUse hook";
          postHookOutcome = {
            ...executed.value,
            observation: bounded(
              `${executed.value.observation.text}\n\n[PostToolUse hook ${postHook.blockedByHookId ?? "hook"} feedback]\n${feedback}`,
            ),
          };
        }
      }
      // The scope closes here (releasing the handle); the recorded close
      // outcome keeps the typed CleanupFailure contract. Interruption and
      // defect paths release the handle through this same finalizer without
      // reaching the observation code below.
      yield* Scope.close(scope, Exit.void);
      if (closed !== undefined && closed._tag === "Failure") {
        return yield* Effect.fail<ToolRuntimeError>({
          _tag: "ToolRuntimeCleanupFailure",
          stage: "SandboxClose",
          effectDisposition: "OutcomeUncertain",
          invocationRef: String(intent.invocationId),
          cause: closed.cause,
          ...(!executed.ok
            ? {
                priorFailure: {
                  _tag: "ToolRuntimeOperationalFailure" as const,
                  stage: "Executor" as const,
                  effectDisposition: "OutcomeUncertain" as const,
                  invocationRef: String(intent.invocationId),
                  cause: executed.cause,
                },
              }
            : {}),
        });
      }
      if (!executed.ok) {
        return yield* Effect.fail<ToolRuntimeError>({
          _tag: "ToolRuntimeOperationalFailure",
          stage: "Executor",
          effectDisposition: "OutcomeUncertain",
          invocationRef: String(intent.invocationId),
          cause: executed.cause,
        });
      }
      return postHookOutcome ?? executed.value;
    }),
  );
};
