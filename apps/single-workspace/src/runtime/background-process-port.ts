import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  parse,
  type WorkspaceId,
} from "@arbor/domain";
import {
  type BackgroundProcessEntrySnapshot,
  BackgroundProcessPort,
  SANDBOX_ENV_ALLOWLIST,
  SandboxProcessPort,
  type SandboxProcessRunner,
  sha256Hex,
  TransactionPort,
  TrustedLocalProcessPort,
  type TrustedLocalUnconfinedRuntimePolicy,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { createEnvironmentRecheckService } from "../transport/v1-environment-handlers.js";
import {
  sharedBackgroundProcessManager,
  type WorkspaceBackgroundProcessManager,
} from "./background-process-manager.js";
import { makeWorkspaceTerminalRunnerFactory } from "./workspace-terminal-runner.js";

const toSnapshot = (
  entry: ReturnType<
    WorkspaceBackgroundProcessManager["listForWorkspace"]
  >[number],
): BackgroundProcessEntrySnapshot => ({
  processId: entry.processId,
  workspaceId: entry.workspaceId,
  command: entry.command,
  cwd: entry.cwd,
  status: entry.status,
  exitCode: entry.exitCode,
  startedAt: entry.startedAt,
  endedAt: entry.endedAt,
  outputTail: entry.outputTail,
});

export interface BackgroundProcessPortLayerOptions {
  readonly manager?: WorkspaceBackgroundProcessManager;
  readonly allowTrustedLocalForFunctionalTests?: boolean;
}

export const makeWorkspaceProcessRunnerResolver = (
  options: Pick<
    BackgroundProcessPortLayerOptions,
    "allowTrustedLocalForFunctionalTests"
  > = {},
): Effect.Effect<
  (workspaceId: WorkspaceId) => SandboxProcessRunner | undefined
> =>
  Effect.gen(function* () {
    const sqlOpt = yield* Effect.serviceOption(SqlClient);
    const sandboxProcessOpt = yield* Effect.serviceOption(SandboxProcessPort);
    const trustedLocalOpt = yield* Effect.serviceOption(
      TrustedLocalProcessPort,
    );
    const workspacesOpt = yield* Effect.serviceOption(WorkspaceRepository);
    const txOpt = yield* Effect.serviceOption(TransactionPort);

    const sandboxRunnerFactory =
      Option.isSome(sandboxProcessOpt) && Option.isSome(sqlOpt)
        ? makeWorkspaceTerminalRunnerFactory({
            sql: sqlOpt.value,
            sandboxProcessPort: sandboxProcessOpt.value,
            environmentService: createEnvironmentRecheckService(),
          })
        : undefined;

    const makeTrustedLocalRunner = (
      workspaceId: WorkspaceId,
    ): SandboxProcessRunner | undefined => {
      if (
        options.allowTrustedLocalForFunctionalTests !== true ||
        Option.isNone(trustedLocalOpt) ||
        Option.isNone(workspacesOpt) ||
        Option.isNone(txOpt)
      ) {
        return undefined;
      }
      const trustedLocal = trustedLocalOpt.value;
      const workspaces = workspacesOpt.value;
      const tx = txOpt.value;
      return (invocation) =>
        Effect.gen(function* () {
          const wsOpt = yield* tx
            .transact(workspaces.findById(workspaceId))
            .pipe(Effect.orDie);
          if (Option.isNone(wsOpt)) {
            return {
              _tag: "Rejected" as const,
              failureCode: "MountBindingMismatch" as const,
            };
          }
          const addr = wsOpt.value.resourceBoundary.addresses.find(
            (entry) =>
              entry._tag === "FileTree" || entry._tag === "GitWorktree",
          );
          if (addr === undefined) {
            return {
              _tag: "Rejected" as const,
              failureCode: "MountBindingMismatch" as const,
            };
          }
          const rootPath = addr.path;
          const executionId = parse(ExecutionId)(
            `exe_${newUuid7("bgproc", `${workspaceId}:${Date.now()}:${crypto.randomUUID()}`)}`,
          );
          const handleId = `sbx_bg_${executionId}`;
          const region: CanonicalResourceRegion = {
            resourceSpaceId: "filesystem",
            normalizedRegion: { _tag: "FileTree", path: rootPath },
          };
          const timeoutMs = invocation.requestedTimeoutMs ?? 30_000;
          const policy: TrustedLocalUnconfinedRuntimePolicy = {
            kind: "TrustedLocalUnconfinedRuntimePolicy",
            executionId,
            episodeBinding: {
              _tag: "InboxEpisode",
              entryKey: `bgproc:${workspaceId}:${executionId}`,
              inputKind: "HumanInput",
            },
            sandboxHandleId: handleId,
            policyRevision: 1,
            policyDigest: sha256Hex(`trusted-local:${workspaceId}`),
            admittedMounts: [
              { ref: "workspace", rootPath, access: "ReadWrite" },
            ],
            environmentAllowlist: [...SANDBOX_ENV_ALLOWLIST],
            limits: {
              wallTimeMs: timeoutMs,
              stdoutBytes: 1_048_576,
              stderrBytes: 1_048_576,
              processCount: 64,
              memoryBytes: 2_147_483_648,
              cpuTimeMs: timeoutMs,
            },
            auditRefs: [],
            profile: "FullAccess",
            providerId: "TrustedLocal",
            providerVersion: "builtin-v1",
            capabilityRevision: "builtin-v1",
            boundary: "TrustedLocal",
            trustedRuntimeIdentity: "TrustedLocal",
            trustedRuntimeVersion: "builtin-v1",
            networkBoundary: "Unconfined",
          };
          return yield* trustedLocal.run({
            policy,
            handle: {
              handleId,
              rootPath,
              mounts: [
                { ref: "workspace", rootPath, region, access: "ReadWrite" },
              ],
              writableRegions: [region],
            },
            executable: invocation.executable,
            args: invocation.args,
            cwd: invocation.cwd,
            ambientEnvironment: invocation.ambientEnvironment,
            timeoutMs,
          });
        });
    };

    return (workspaceId: WorkspaceId): SandboxProcessRunner | undefined =>
      sandboxRunnerFactory !== undefined
        ? sandboxRunnerFactory(String(workspaceId))
        : makeTrustedLocalRunner(workspaceId);
  });

/** Exposes managed workspace background processes to `background_process@1` via
 * the same shared registry and sandboxed process runner used by the terminal routes. */
export const makeBackgroundProcessPortLayer = (
  options: BackgroundProcessPortLayerOptions = {},
): Layer.Layer<BackgroundProcessPort> =>
  Layer.effect(
    BackgroundProcessPort,
    Effect.gen(function* () {
      const manager = options.manager ?? sharedBackgroundProcessManager;
      const runnerForWorkspace = yield* makeWorkspaceProcessRunnerResolver({
        ...(options.allowTrustedLocalForFunctionalTests === undefined
          ? {}
          : {
              allowTrustedLocalForFunctionalTests:
                options.allowTrustedLocalForFunctionalTests,
            }),
      });

      return BackgroundProcessPort.of({
        list: (workspaceId) =>
          Effect.sync(() =>
            manager.listForWorkspace(String(workspaceId)).map(toSnapshot),
          ),
        start: (input) =>
          Effect.promise(async () => {
            const runner = runnerForWorkspace(input.workspaceId);
            const result = await manager.runCommand({
              workspaceId: String(input.workspaceId),
              command: input.command,
              ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
              background: true,
              ...(input.timeoutMs === undefined
                ? {}
                : { timeoutMs: input.timeoutMs }),
              ...(runner === undefined ? {} : { runner }),
            });
            return {
              processId: result.processId,
              status: result.unavailable ? "exited" : "running",
              exitCode: result.exitCode,
              outputTail: result.stderr || result.stdout,
              ...(result.unavailable ? { unavailable: true } : {}),
            };
          }),
        inspect: (workspaceId, processId) =>
          Effect.sync(() => {
            const found = manager
              .listForWorkspace(String(workspaceId))
              .find((entry) => entry.processId === processId);
            return found === undefined ? undefined : toSnapshot(found);
          }),
        stop: (workspaceId, processId) =>
          Effect.sync(() => {
            const stopped = manager.stopProcess(String(workspaceId), processId);
            return stopped === null ? undefined : toSnapshot(stopped);
          }),
      });
    }),
  );
