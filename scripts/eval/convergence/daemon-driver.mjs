import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { Duration, Effect, Option } from "effect";
import { buildSingleWorkspaceLayer } from "../../../apps/single-workspace/dist/composition.js";
import {
  admitExecution,
  evaluateAndSelect,
} from "../../../apps/single-workspace/dist/index.js";
import { runProductionDaemon } from "../../../apps/single-workspace/dist/main/daemon.js";
import { migrateUserDatabase } from "../../../apps/single-workspace/dist/maintenance/user-db-migrator.js";
import { defaultSandboxAuthoritySource } from "../../../apps/single-workspace/dist/sandbox/sandbox-authority-default.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../../apps/single-workspace/dist/settings/project-resource-profiles.js";
import { V1_NATIVE_MODEL_CATALOG } from "../../../apps/single-workspace/dist/settings/provider-adapters-v1.js";
import {
  CommandGateway,
  CommandHandlerRegistry,
  semanticRequestFingerprint,
} from "../../../packages/application/dist/index.js";
import {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  WorkId,
  WorkspaceId,
} from "../../../packages/domain/dist/index.js";
import { runExecution } from "../../../packages/execution-runtime/dist/index.js";
import {
  Clock,
  ResourceOwnershipRepository,
  TransactionPort,
} from "../../../packages/ports/dist/index.js";
import { resolveEvalProviderConfig } from "../provider-config.mjs";
import { collectConvergenceTelemetry } from "./metrics.mjs";

const hostSandboxAuthoritySource = defaultSandboxAuthoritySource();
const evalHuman = parse(Principal)("user:arbor-eval");
const repoRootDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

export const newId = (prefix) => {
  const chars = randomUUID().replaceAll("-", "").split("");
  chars[12] = "7";
  return `${prefix}_${chars.slice(0, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}-${chars.slice(16, 20).join("")}-${chars.slice(20).join("")}`;
};

const withTimeout = (promise, timeoutMs, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timeout after ${timeoutMs}ms (${label})`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

export const snapshotRepoHashes = (rootDir) => {
  const result = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === ".git" ||
        entry.name === "__pycache__" ||
        entry.name === ".pytest_cache"
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && statSync(full).isFile()) {
        const rel = relative(rootDir, full).replaceAll("\\", "/");
        result[rel] = createHash("sha256")
          .update(readFileSync(full))
          .digest("hex");
      }
    }
  };
  walk(rootDir);
  return result;
};

export const diffRepoHashes = (before, after) => {
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [path, digest] of Object.entries(after)) {
    if (!(path in before)) added.push(path);
    else if (before[path] !== digest) modified.push(path);
  }
  for (const path of Object.keys(before)) {
    if (!(path in after)) deleted.push(path);
  }
  return {
    added: added.sort(),
    modified: modified.sort(),
    deleted: deleted.sort(),
    allChanged: [...new Set([...added, ...modified, ...deleted])].sort(),
  };
};

export const executeCommand = (input) =>
  Effect.gen(function* () {
    const gateway = yield* CommandGateway;
    const registry = yield* CommandHandlerRegistry;
    const clock = yield* Clock;
    const handler = registry.lookup(input.commandType);
    const schemaVersion = Option.isSome(handler)
      ? handler.value.schemaVersion
      : "1";
    const commandId = parse(CommandId)(newId("cmd"));
    const issuedAt = yield* clock.now();
    const fingerprint = semanticRequestFingerprint({
      commandType: input.commandType,
      projectId: input.projectId,
      actor: input.actor,
      schemaVersion,
      payload: input.payload,
    });
    const receipt = yield* gateway.execute(
      {
        commandType: input.commandType,
        commandId,
        projectId: input.projectId,
        actor: input.actor,
        issuedAt,
        payload: input.payload,
      },
      input.submissionContext,
      {
        ...input.authority,
        principal: input.actor,
        commandId,
        semanticRequestFingerprint: fingerprint,
        projectId: input.projectId,
      },
    );
    if (receipt.resolution._tag !== "Committed") {
      throw new Error(
        `${input.commandType} rejected: ${JSON.stringify(receipt.resolution)}`,
      );
    }
    return receipt;
  });

export const createConvergenceRuntime = async (input) => {
  const providerConfig = input.providerConfig ?? resolveEvalProviderConfig();
  const runtimeBase = join(repoRootDir, ".test-results", "eval-runtime");
  mkdirSync(runtimeBase, { recursive: true, mode: 0o700 });
  chmodSync(runtimeBase, 0o700);
  const safeId = input.taskId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const tempRoot = join(
    runtimeBase,
    `conv-${safeId}-${randomUUID().slice(0, 8)}`,
  );
  mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  chmodSync(tempRoot, 0o700);
  const databaseFile = join(tempRoot, "eval.db");
  const blobRoot = join(tempRoot, "eval.db.blobs");
  await migrateUserDatabase({ databaseFile });

  const projectId = parse(ProjectId)(newId("prj"));
  const rootWorkspaceId = parse(WorkspaceId)(newId("ws"));
  const projectResourceProfiles = makeProjectResourceProfilePort(
    projectResourceProfilesFromEnvironment({
      ARBOR_PROJECT_ROOT: input.repoDir,
    }),
  );

  const appLayer = buildSingleWorkspaceLayer({
    databaseFile,
    blobRoot,
    requireRealProvider: true,
    processExecutionMode: "NativeOsSupportedOnly",
    trustedHostConfigurationSource: hostSandboxAuthoritySource,
    projectId,
    modelCatalog: V1_NATIVE_MODEL_CATALOG,
    modelRef: providerConfig.modelRef,
    deployment: providerConfig.deployment,
    secretStore: providerConfig.secretStore,
    projectResourceProfiles,
    governance: {
      authenticatedHumans: [evalHuman],
      directParentOf: [],
    },
  });

  return {
    tempRoot,
    databaseFile,
    blobRoot,
    projectId,
    rootWorkspaceId,
    projectResourceProfiles,
    providerConfig,
    appLayer,
  };
};

export const cleanupRuntime = (tempRoot) => {
  try {
    rmSync(tempRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    // Best-effort cleanup
  }
};

export const setupProjectAndRoot = (input) =>
  Effect.gen(function* () {
    const profiles = yield* input.projectResourceProfiles.list();
    const selected = profiles.find((entry) => entry.available);
    if (!selected) {
      throw new Error("No available project resource profile for task repo");
    }

    yield* executeCommand({
      commandType: "CreateProject",
      projectId: input.projectId,
      actor: evalHuman,
      payload: {
        rootWorkspaceId: input.rootWorkspaceId,
        name: `Convergence ${input.taskId}`,
        revision: 0,
        projectPolicy: {},
        projectPolicyRevision: 0,
        defaultConfiguration: {},
        environmentRef: "local",
        primarySession: {
          sessionId: newId("ses"),
          contextEpoch: 0,
        },
        rootWorkspace: {
          name: "root",
          responsibilityDefinition: input.rootResponsibility ?? {
            purpose: `Coordinate and complete ${input.taskId}`,
            ownedResponsibilities: [
              "Coordinate child workspaces, review changesets, and verify system integration",
            ],
            obligations: [
              "Verify full integration tests before claiming completion",
            ],
            includes: [],
            excludes: [],
            interfaces: [],
          },
          responsibilityRevision: 0,
          agentBinding: {
            _tag: "ResponsibilityBoundAgentBinding",
            workspaceId: input.rootWorkspaceId,
          },
          workspacePolicy: {},
          workspacePolicyRevision: 0,
          revision: 0,
          resourceSelection: {
            _tag: "Profile",
            resourceProfileRef: selected.resourceProfileRef,
            version: selected.version,
          },
        },
      },
      submissionContext: { _tag: "External", principal: evalHuman },
      authority: { _tag: "CreateProjectAuthority" },
    });

    const ownership = yield* ResourceOwnershipRepository;
    const tx = yield* TransactionPort;
    const resolvedRepo = realpathSync(input.repoDir);
    yield* tx.transact(
      ownership.insertClaim({
        claimId: newId("roc"),
        workspaceId: input.rootWorkspaceId,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: resolvedRepo },
        },
        sourceAddressSnapshot: { _tag: "FileTree", path: resolvedRepo },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        resolvedAtEnvironmentRevision: "local",
        createdAt: new Date().toISOString(),
        releasedAt: null,
      }),
    );

    yield* executeCommand({
      commandType: "SetWorkspacePermissionMode",
      projectId: input.projectId,
      actor: evalHuman,
      payload: {
        workspaceId: input.rootWorkspaceId,
        permissionMode: "Bypass",
      },
      submissionContext: { _tag: "External", principal: evalHuman },
      authority: {
        _tag: "SetWorkspacePermissionModeAuthority",
        workspaceId: input.rootWorkspaceId,
      },
    });
  });

const readWorkspaceRevision = (databaseFile, workspaceId) => {
  const db = new DatabaseSync(databaseFile, { open: true, readOnly: true });
  try {
    const row = db
      .prepare("SELECT revision FROM workspaces WHERE workspace_id = ?")
      .get(String(workspaceId));
    return Number(row?.revision ?? 0);
  } finally {
    db.close();
  }
};

export const createManagedChildWorkspace = (input) =>
  Effect.gen(function* () {
    const childWorkspaceId = parse(WorkspaceId)(newId("ws"));
    const childSessionId = newId("ses");
    const resolvedRepo = realpathSync(input.repoDir);
    const addresses = (input.includes ?? []).map((rel) => ({
      _tag: "FileTree",
      path: join(resolvedRepo, rel),
    }));

    yield* executeCommand({
      commandType: "CreateChildWorkspace",
      projectId: input.projectId,
      actor: evalHuman,
      payload: {
        workspaceId: childWorkspaceId,
        parentWorkspaceId: input.parentWorkspaceId,
        name: input.name,
        responsibilityDefinition: {
          purpose: input.purpose,
          ownedResponsibilities: [input.purpose],
          obligations: input.obligations ?? [
            "Stay strictly inside your includes responsibility scope and run tests before claiming completion",
          ],
          includes: input.includes ?? [],
          excludes: input.excludes ?? [],
          interfaces: input.interfaces ?? [],
        },
        responsibilityRevision: 0,
        resourceBoundary: {
          basisResponsibilityRevision: 0,
          addresses,
        },
        resourceBoundaryRevision: 0,
        agentBinding: {
          _tag: "ResponsibilityBoundAgentBinding",
          workspaceId: childWorkspaceId,
        },
        primarySession: {
          sessionId: childSessionId,
          contextEpoch: 0,
        },
        workspacePolicy: {},
        workspacePolicyRevision: 0,
        revision: 0,
      },
      submissionContext: {
        _tag: "System",
        principal: evalHuman,
        causationRef: `conv-child:${input.name}`,
      },
      authority: {
        _tag: "CreateChildWorkspaceAuthority",
        parentWorkspaceId: input.parentWorkspaceId,
      },
    });

    if (input.deployment) {
      yield* input.deployment.daemon.recoveryTick;
      yield* input.deployment.daemon.pollConsumers;
    }

    yield* executeCommand({
      commandType: "SetWorkspacePermissionMode",
      projectId: input.projectId,
      actor: evalHuman,
      payload: {
        workspaceId: childWorkspaceId,
        permissionMode: "Bypass",
      },
      submissionContext: { _tag: "External", principal: evalHuman },
      authority: {
        _tag: "SetWorkspacePermissionModeAuthority",
        workspaceId: childWorkspaceId,
      },
    });

    return childWorkspaceId;
  });

export const assignWork = (input) =>
  Effect.gen(function* () {
    const workId = parse(WorkId)(newId("wrk"));
    const expectedWorkspaceRevision = readWorkspaceRevision(
      input.databaseFile,
      input.workspaceId,
    );
    yield* executeCommand({
      commandType: "AssignWork",
      projectId: input.projectId,
      actor: evalHuman,
      payload: {
        workId,
        workspaceId: input.workspaceId,
        expectedWorkspaceRevision,
        objective: input.objective,
        why: input.why ?? `Convergence task ${input.taskId}`,
        constraints: input.constraints ?? [],
        completionExpectation:
          input.completionExpectation ??
          "All verification criteria and tests pass cleanly.",
        verificationMission: input.verificationMission ?? {
          goal: `Verify ${input.taskId}`,
          criteria: [],
          riskRequirements: [],
        },
        provenance: {
          predecessorWorkId: input.predecessorWorkId ?? null,
          reason: input.reason ?? "eval-assign",
        },
        revision: 0,
      },
      submissionContext: {
        _tag: "System",
        principal: evalHuman,
        causationRef: `conv-work:${input.taskId}`,
      },
      authority: {
        _tag: "AssignWorkAuthority",
        targetWorkspaceId: input.workspaceId,
      },
    });
    return workId;
  });

const readDaemonStateSnapshot = (databaseFile) => {
  const db = new DatabaseSync(databaseFile, { open: true, readOnly: true });
  try {
    const activeWorkspaces = db
      .prepare(
        "SELECT workspace_id, parent_workspace_id, name FROM workspaces WHERE lifecycle = 'Active'",
      )
      .all();
    const works = db
      .prepare("SELECT work_id, workspace_id, lifecycle, revision FROM works")
      .all();
    const activeExecs = db
      .prepare(
        "SELECT execution_id, workspace_id, binding_kind, episode_kind FROM executions WHERE settled_at IS NULL",
      )
      .all();
    const openVerifs = db
      .prepare(
        "SELECT verification_id, work_id FROM verifications WHERE state = 'Open'",
      )
      .all();
    const unconsumedInbox = db
      .prepare(
        "SELECT workspace_id, entry_key, kind FROM inbox_entries WHERE consumed_at IS NULL",
      )
      .all();
    const acceptances = db
      .prepare(
        "SELECT acceptance_id, work_id, verification_id FROM work_acceptances",
      )
      .all();
    const openBlockers = db
      .prepare(
        "SELECT blocker_id, workspace_id, work_id FROM work_blockers WHERE state = 'Open'",
      )
      .all();
    const passedVerifs = db
      .prepare(
        "SELECT work_id FROM verifications WHERE state = 'Concluded' AND verdict = 'Pass'",
      )
      .all();
    return {
      activeWorkspaces,
      works,
      activeExecs,
      openVerifs,
      unconsumedInbox,
      acceptances,
      openBlockers,
      passedWorkIds: passedVerifs.map((v) => v.work_id),
    };
  } finally {
    db.close();
  }
};

const formatUnknownError = (cause) =>
  cause instanceof Error
    ? `${cause.name}: ${cause.message}`
    : inspect(cause, { depth: 6, breakLength: 160 });

const isSqliteBusy = (cause) => {
  const msg = formatUnknownError(cause);
  return (
    msg.includes("SQLITE_BUSY") ||
    msg.includes("database is locked") ||
    msg.includes("LockTimeoutError")
  );
};

const runWithBusyRetry = (eff) =>
  eff.pipe(
    Effect.catch((cause) =>
      isSqliteBusy(cause)
        ? Effect.sleep(Duration.millis(100)).pipe(
            Effect.andThen(runWithBusyRetry(eff)),
          )
        : Effect.fail(cause),
    ),
  );

export const runArborDaemonUntil = async (input) => {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? 420_000;
  const maxTicks = input.maxTicks ?? 36;
  const runtime = await createConvergenceRuntime(input);
  let error = null;
  let ticks = 0;
  let stopReason = "max_ticks";
  const bypassedSet = new Set([String(runtime.rootWorkspaceId)]);

  try {
    const program = Effect.gen(function* () {
      const daemonState = yield* runProductionDaemon(
        {
          databaseFile: runtime.databaseFile,
          blobRoot: runtime.blobRoot,
          principalRef: "runtime:system",
        },
        { concurrentExecutions: true },
      );
      const { deployment, schedulerTick, conversationTick } = daemonState;

      yield* setupProjectAndRoot({
        taskId: input.taskId,
        projectId: runtime.projectId,
        rootWorkspaceId: runtime.rootWorkspaceId,
        repoDir: input.repoDir,
        projectResourceProfiles: runtime.projectResourceProfiles,
        rootResponsibility: input.rootResponsibility,
      });

      const ctx = {
        runtime,
        deployment,
        assignWork: (opts) =>
          assignWork({
            ...opts,
            projectId: runtime.projectId,
            databaseFile: runtime.databaseFile,
            taskId: input.taskId,
          }),
        createChild: (opts) =>
          createManagedChildWorkspace({
            ...opts,
            projectId: runtime.projectId,
            parentWorkspaceId:
              opts.parentWorkspaceId ?? runtime.rootWorkspaceId,
            repoDir: input.repoDir,
            deployment,
          }),
      };

      const setupOutput = input.setup ? yield* input.setup(ctx) : undefined;
      let quiescentTicks = 0;
      let dispatchTicks = 0;

      for (let poll = 0; poll < 1500 && dispatchTicks < maxTicks; poll += 1) {
        yield* runWithBusyRetry(deployment.daemon.pollConsumers);
        yield* runWithBusyRetry(deployment.daemon.recoveryTick);

        const snapBefore = readDaemonStateSnapshot(runtime.databaseFile);
        for (const ws of snapBefore.activeWorkspaces) {
          if (!bypassedSet.has(ws.workspace_id)) {
            yield* executeCommand({
              commandType: "SetWorkspacePermissionMode",
              projectId: runtime.projectId,
              actor: evalHuman,
              payload: {
                workspaceId: parse(WorkspaceId)(ws.workspace_id),
                permissionMode: "Bypass",
              },
              submissionContext: { _tag: "External", principal: evalHuman },
              authority: {
                _tag: "SetWorkspacePermissionModeAuthority",
                workspaceId: parse(WorkspaceId)(ws.workspace_id),
              },
            });
            bypassedSet.add(ws.workspace_id);
          }
        }

        if (input.onTickBeforeDispatch) {
          yield* input.onTickBeforeDispatch(snapBefore, ctx, setupOutput);
        }

        yield* runWithBusyRetry(conversationTick);
        yield* runWithBusyRetry(schedulerTick);
        yield* runWithBusyRetry(deployment.daemon.pollConsumers);
        yield* runWithBusyRetry(conversationTick);
        yield* runWithBusyRetry(deployment.daemon.recoveryTick);

        const snapAfter = readDaemonStateSnapshot(runtime.databaseFile);
        if (input.isDone?.(snapAfter, setupOutput)) {
          stopReason = "converged";
          break;
        }
        if (snapAfter.activeExecs.length > 0) {
          yield* Effect.sleep(Duration.millis(1500));
          continue;
        }
        dispatchTicks += 1;
        ticks = dispatchTicks;
        const nothingRunning =
          snapAfter.activeExecs.length === 0 &&
          snapAfter.openVerifs.length === 0 &&
          snapAfter.unconsumedInbox.length === 0;
        const allWorksSettledOrBlocked =
          snapAfter.works.length > 0 &&
          snapAfter.works.every(
            (w) =>
              w.lifecycle !== "Open" ||
              snapAfter.openBlockers.some((b) => b.work_id === w.work_id),
          );
        if (nothingRunning && allWorksSettledOrBlocked) {
          quiescentTicks += 1;
          if (quiescentTicks >= 2) {
            stopReason = "quiescent";
            break;
          }
        } else {
          quiescentTicks = 0;
        }
      }
      return setupOutput;
    });

    await withTimeout(
      Effect.runPromise(
        Effect.scoped(Effect.provide(program, runtime.appLayer)),
      ),
      timeoutMs,
      input.taskId,
    );
  } catch (err) {
    error = formatUnknownError(err);
    stopReason = "error";
  }

  const telemetry = collectConvergenceTelemetry(
    runtime.databaseFile,
    String(runtime.rootWorkspaceId),
  );
  cleanupRuntime(runtime.tempRoot);

  return {
    taskId: input.taskId,
    provider: runtime.providerConfig.publicSummary,
    elapsedMs: Date.now() - startedAt,
    ticks,
    stopReason,
    error,
    telemetry,
  };
};

export const runSingleAgentBaseline = async (input) => {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? 240_000;
  const maxExecutions = input.maxExecutions ?? 2;
  const runtime = await createConvergenceRuntime(input);
  let error = null;
  let lastSettlement = null;

  try {
    const program = Effect.gen(function* () {
      const daemonState = yield* runProductionDaemon({
        databaseFile: runtime.databaseFile,
        blobRoot: runtime.blobRoot,
        principalRef: "runtime:system",
      });
      yield* setupProjectAndRoot({
        taskId: input.taskId,
        projectId: runtime.projectId,
        rootWorkspaceId: runtime.rootWorkspaceId,
        repoDir: input.repoDir,
        projectResourceProfiles: runtime.projectResourceProfiles,
      });

      const workId = yield* assignWork({
        projectId: runtime.projectId,
        workspaceId: runtime.rootWorkspaceId,
        databaseFile: runtime.databaseFile,
        taskId: input.taskId,
        objective: input.objective,
        constraints: input.constraints ?? [],
        completionExpectation:
          input.completionExpectation ?? "All required tests pass.",
      });

      for (let i = 0; i < maxExecutions; i += 1) {
        yield* evaluateAndSelect(runtime.rootWorkspaceId, evalHuman, {
          _tag: "WorkSelected",
        });
        const execId = parse(ExecutionId)(newId("exe"));
        yield* admitExecution(
          runtime.rootWorkspaceId,
          execId,
          { _tag: "Work", workId },
          evalHuman,
        );
        lastSettlement = yield* runExecution(
          execId,
          { _tag: "WorkSelected" },
          evalHuman,
        );
        const raw = JSON.stringify(lastSettlement ?? {});
        if (
          raw.includes("CompletionClaimed") ||
          raw.includes("Completed") ||
          raw.includes("Blocked") ||
          raw.includes("TurnCeilingReached")
        ) {
          break;
        }
      }
      void daemonState;
    });

    await withTimeout(
      Effect.runPromise(
        Effect.scoped(Effect.provide(program, runtime.appLayer)),
      ),
      timeoutMs,
      input.taskId,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const telemetry = collectConvergenceTelemetry(
    runtime.databaseFile,
    String(runtime.rootWorkspaceId),
  );
  cleanupRuntime(runtime.tempRoot);

  return {
    taskId: input.taskId,
    provider: runtime.providerConfig.publicSummary,
    elapsedMs: Date.now() - startedAt,
    lastSettlement,
    error,
    telemetry,
  };
};

export const runFlatMultiAgentBaseline = async (input) => {
  const startedAt = Date.now();
  const workerRuns = [];
  for (const worker of input.workers) {
    const run = await runSingleAgentBaseline({
      taskId: `${input.taskId}-flat-${worker.name}`,
      repoDir: input.repoDir,
      objective: worker.objective,
      constraints: worker.constraints ?? [],
      completionExpectation: worker.completionExpectation,
      providerConfig: input.providerConfig,
      timeoutMs: worker.timeoutMs ?? input.perWorkerTimeoutMs ?? 180_000,
    });
    workerRuns.push({ name: worker.name, ...run });
  }
  const totalTokens = workerRuns.reduce(
    (s, r) => s + r.telemetry.tokens.totalTokens,
    0,
  );
  const totalTurns = workerRuns.reduce((s, r) => s + r.telemetry.turnCount, 0);
  return {
    taskId: input.taskId,
    provider: workerRuns[0]?.provider ?? null,
    elapsedMs: Date.now() - startedAt,
    workerCount: workerRuns.length,
    totalTokens,
    totalTurns,
    workerRuns,
  };
};
