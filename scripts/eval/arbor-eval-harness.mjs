import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Option } from "effect";
import { buildSingleWorkspaceLayer } from "../../apps/single-workspace/dist/composition.js";
import {
  admitExecution,
  evaluateAndSelect,
} from "../../apps/single-workspace/dist/index.js";
import { migrateUserDatabase } from "../../apps/single-workspace/dist/maintenance/user-db-migrator.js";
import { ProductionDaemonService } from "../../apps/single-workspace/dist/production.js";
import { defaultSandboxAuthoritySource } from "../../apps/single-workspace/dist/sandbox/sandbox-authority-default.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../apps/single-workspace/dist/settings/project-resource-profiles.js";
import { V1_NATIVE_MODEL_CATALOG } from "../../apps/single-workspace/dist/settings/provider-adapters-v1.js";
import {
  CommandGateway,
  CommandHandlerRegistry,
  semanticRequestFingerprint,
  spawnVerifier,
} from "../../packages/application/dist/index.js";
import {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "../../packages/domain/dist/index.js";
import { runExecution } from "../../packages/execution-runtime/dist/index.js";
import {
  Clock,
  EnvironmentRevisionStore,
  ExecutionRepository,
  ResourceOwnershipRepository,
  TransactionPort,
  VerificationRepository,
} from "../../packages/ports/dist/index.js";
import { resolveEvalProviderConfig } from "./provider-config.mjs";
import { collectSqliteTelemetry } from "./telemetry-collector.mjs";

const hostSandboxAuthoritySource = defaultSandboxAuthoritySource();
const evalHuman = parse(Principal)("user:arbor-eval");
const systemPrincipal = parse(Principal)("runtime:system");

const newId = (prefix) => {
  const chars = randomUUID().replaceAll("-", "").split("");
  chars[12] = "7";
  return `${prefix}_${chars.slice(0, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}-${chars.slice(16, 20).join("")}-${chars.slice(20).join("")}`;
};

const prepareFreshDatabase = async (dbFile) => {
  await migrateUserDatabase({ databaseFile: dbFile });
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

const executeCommand = (input) =>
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

const createProjectAndEnableBypass = (input) =>
  Effect.gen(function* () {
    const profiles = yield* input.projectResourceProfiles.list();
    const selected = profiles.find((entry) => entry.available);
    if (!selected) {
      throw new Error("No available project resource profile for task repo");
    }

    const projectPayload = {
      rootWorkspaceId: input.rootWorkspaceId,
      name: `Eval ${input.taskId}`,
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
        responsibilityDefinition: {
          purpose: `Evaluation task ${input.taskId}`,
          ownedResponsibilities: [
            "Complete the assigned software engineering task",
          ],
          obligations: [
            "Run tests to verify changes before claiming completion",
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
    };

    yield* executeCommand({
      commandType: "CreateProject",
      projectId: input.projectId,
      actor: evalHuman,
      payload: projectPayload,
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

    if (input.enableBypass !== false) {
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
    }
  });

const repoRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const buildTaskRuntime = async (input) => {
  const providerConfig = input.providerConfig ?? resolveEvalProviderConfig();
  const runtimeBase = join(repoRootDir, ".test-results", "eval-runtime");
  mkdirSync(runtimeBase, { recursive: true, mode: 0o700 });
  chmodSync(runtimeBase, 0o700);
  const tempRoot = join(
    runtimeBase,
    `run-${input.taskId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${randomUUID().slice(0, 8)}`,
  );
  mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  chmodSync(tempRoot, 0o700);
  const databaseFile = join(tempRoot, "eval.db");
  const blobRoot = join(tempRoot, "eval.db.blobs");
  await prepareFreshDatabase(databaseFile);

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
    projectId,
    rootWorkspaceId,
    projectResourceProfiles,
    providerConfig,
    appLayer,
  };
};

const cleanupTempRoot = (tempRoot) => {
  try {
    rmSync(tempRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    // Best-effort cleanup of temp DB directory.
  }
};

/**
 * Run a single coding/exploration Work task on a real Arbor SingleWorkspace.
 */
export const runArborWorkTask = async (input) => {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? 240_000;
  const maxExecutions = input.maxExecutions ?? 3;
  const runtime = await buildTaskRuntime(input);

  let error = null;
  let lastSettlement = null;
  let executionsDriven = 0;

  try {
    const program = Effect.gen(function* () {
      const daemon = yield* ProductionDaemonService;
      yield* daemon.daemon.start;

      yield* createProjectAndEnableBypass({
        taskId: input.taskId,
        projectId: runtime.projectId,
        rootWorkspaceId: runtime.rootWorkspaceId,
        repoDir: input.repoDir,
        projectResourceProfiles: runtime.projectResourceProfiles,
      });

      const workId = parse(WorkId)(newId("wrk"));
      yield* executeCommand({
        commandType: "AssignWork",
        projectId: runtime.projectId,
        actor: evalHuman,
        payload: {
          workId,
          workspaceId: runtime.rootWorkspaceId,
          expectedWorkspaceRevision: 0,
          objective: input.objective,
          why: `Arbor capability evaluation (${input.taskId})`,
          constraints: input.constraints ?? [],
          completionExpectation:
            input.completionExpectation ??
            "All required tests pass and changes are minimal and clean.",
          verificationMission: input.verificationMission ?? {
            goal: `Verify ${input.taskId}`,
            criteria: [],
            riskRequirements: [],
          },
          provenance: { predecessorWorkId: null, reason: "eval-initial" },
          revision: 0,
        },
        submissionContext: {
          _tag: "System",
          principal: evalHuman,
          causationRef: `eval:${input.taskId}`,
        },
        authority: {
          _tag: "AssignWorkAuthority",
          targetWorkspaceId: runtime.rootWorkspaceId,
        },
      });

      for (let attempt = 0; attempt < maxExecutions; attempt += 1) {
        yield* evaluateAndSelect(runtime.rootWorkspaceId, evalHuman, {
          _tag: "WorkSelected",
        });
        const executionId = parse(ExecutionId)(newId("exe"));
        yield* admitExecution(
          runtime.rootWorkspaceId,
          executionId,
          { _tag: "Work", workId },
          evalHuman,
        );
        executionsDriven += 1;
        lastSettlement = yield* runExecution(
          executionId,
          { _tag: "WorkSelected" },
          evalHuman,
        );
        const raw = JSON.stringify(lastSettlement ?? {});
        if (
          raw.includes("CompletionClaimed") ||
          raw.includes("Completed") ||
          raw.includes("ControlToolDecodeFailed") ||
          raw.includes("UnknownControlTool") ||
          raw.includes("TurnCeilingReached")
        ) {
          break;
        }
      }
    });

    await withTimeout(
      Effect.runPromise(
        Effect.scoped(Effect.provide(program, runtime.appLayer)),
      ),
      timeoutMs,
      input.taskId,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : JSON.stringify(err);
  }

  const telemetry = collectSqliteTelemetry(runtime.databaseFile);
  cleanupTempRoot(runtime.tempRoot);

  return {
    taskId: input.taskId,
    provider: runtime.providerConfig.publicSummary,
    elapsedMs: Date.now() - startedAt,
    executionsDriven,
    lastSettlement,
    error,
    telemetry,
  };
};

/**
 * Run Arbor's IndependentVerifier against a candidate repository state.
 */
export const runArborVerificationTask = async (input) => {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? 180_000;
  const runtime = await buildTaskRuntime(input);

  let error = null;
  let settlement = null;

  try {
    const program = Effect.gen(function* () {
      const daemon = yield* ProductionDaemonService;
      yield* daemon.daemon.start;

      yield* createProjectAndEnableBypass({
        taskId: input.taskId,
        projectId: runtime.projectId,
        rootWorkspaceId: runtime.rootWorkspaceId,
        repoDir: input.repoDir,
        projectResourceProfiles: runtime.projectResourceProfiles,
      });

      const workId = parse(WorkId)(newId("wrk"));
      yield* executeCommand({
        commandType: "AssignWork",
        projectId: runtime.projectId,
        actor: evalHuman,
        payload: {
          workId,
          workspaceId: runtime.rootWorkspaceId,
          expectedWorkspaceRevision: 0,
          objective: input.objective,
          why: `Arbor verifier evaluation (${input.taskId})`,
          constraints: [],
          completionExpectation:
            input.completionExpectation ??
            "Candidate patch satisfies all requirements.",
          verificationMission: input.verificationMission,
          provenance: { predecessorWorkId: null, reason: "eval-verifier" },
          revision: 0,
        },
        submissionContext: {
          _tag: "System",
          principal: evalHuman,
          causationRef: `eval-ver:${input.taskId}`,
        },
        authority: {
          _tag: "AssignWorkAuthority",
          targetWorkspaceId: runtime.rootWorkspaceId,
        },
      });

      const tx = yield* TransactionPort;
      const revisions = yield* EnvironmentRevisionStore;
      yield* tx.transact(revisions.record(runtime.projectId, "0"));

      const verificationId = parse(VerificationId)(newId("ver"));
      const verifierExecutionId = parse(ExecutionId)(newId("exe"));
      yield* executeCommand({
        commandType: "StartVerification",
        projectId: runtime.projectId,
        actor: systemPrincipal,
        payload: {
          verificationId,
          workId,
          observedWorkRevision: 0,
          missionSnapshot: input.verificationMission,
          targetDeliverables: [],
          verifierExecutionId,
          executableMission: true,
        },
        submissionContext: {
          _tag: "System",
          principal: systemPrincipal,
          causationRef: `eval-ver:${verificationId}`,
        },
        authority: {
          _tag: "StartVerificationAuthority",
          targetWorkspaceId: runtime.rootWorkspaceId,
          workId,
        },
      });

      const verifications = yield* VerificationRepository;
      const executions = yield* ExecutionRepository;
      const gateway = yield* CommandGateway;
      const clock = yield* Clock;
      const stored = yield* tx.transact(verifications.findById(verificationId));
      if (Option.isNone(stored)) {
        throw new Error(
          `Verification ${verificationId} missing after StartVerification`,
        );
      }

      yield* spawnVerifier(
        {
          verification: stored.value,
          projectId: runtime.projectId,
          ownerWorkspaceId: runtime.rootWorkspaceId,
          verifierExecutionId,
          missionDigest: input.verificationMission.goal,
        },
        {
          gateway,
          verifications,
          executions,
          tx,
          clock,
          principal: systemPrincipal,
        },
      );
      settlement = yield* runExecution(
        verifierExecutionId,
        { _tag: "WorkSelected" },
        systemPrincipal,
      );
    });

    await withTimeout(
      Effect.runPromise(
        Effect.scoped(Effect.provide(program, runtime.appLayer)),
      ),
      timeoutMs,
      input.taskId,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : JSON.stringify(err);
  }

  const telemetry = collectSqliteTelemetry(runtime.databaseFile);
  cleanupTempRoot(runtime.tempRoot);

  const verification = telemetry.verifications[0] ?? null;
  return {
    taskId: input.taskId,
    provider: runtime.providerConfig.publicSummary,
    elapsedMs: Date.now() - startedAt,
    verdict: verification?.verdict ?? "Missing",
    verificationState: verification?.state ?? "Missing",
    snapshotStatus: verification?.snapshotStatus ?? null,
    hasSummaryRef: verification?.hasSummaryRef ?? false,
    toolBoundEvidence: telemetry.verificationEvidence.toolBoundCount,
    totalEvidence: telemetry.verificationEvidence.total,
    settlement,
    error,
    telemetry,
  };
};

/**
 * Run a dual-workspace delegation trial (Parent Root + Child Workspace) on one repo.
 */
export const runArborChildDelegationTask = async (input) => {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? 240_000;
  const runtime = await buildTaskRuntime(input);

  let error = null;
  let childCreationError = null;
  let childSettlement = null;
  let parentSettlement = null;
  let childWorktreePath = null;
  let childDiffApplied = false;
  let childDiffError = null;

  try {
    const program = Effect.gen(function* () {
      const daemon = yield* ProductionDaemonService;
      yield* daemon.daemon.start;

      yield* createProjectAndEnableBypass({
        taskId: input.taskId,
        projectId: runtime.projectId,
        rootWorkspaceId: runtime.rootWorkspaceId,
        repoDir: input.repoDir,
        projectResourceProfiles: runtime.projectResourceProfiles,
      });

      const childWorkspaceId = parse(WorkspaceId)(newId("ws"));
      childWorktreePath = join(
        runtime.tempRoot,
        "workspaces",
        String(childWorkspaceId),
        "tree",
      );
      const childSessionId = newId("ses");
      const resolvedRepo = realpathSync(input.repoDir);
      const childAddresses =
        input.childIncludes && input.childIncludes.length > 0
          ? input.childIncludes.map((rel) => ({
              _tag: "FileTree",
              path: join(resolvedRepo, rel),
            }))
          : [];

      try {
        yield* executeCommand({
          commandType: "CreateChildWorkspace",
          projectId: runtime.projectId,
          actor: evalHuman,
          payload: {
            workspaceId: childWorkspaceId,
            parentWorkspaceId: runtime.rootWorkspaceId,
            name: input.childName ?? "child-worker",
            responsibilityDefinition: {
              purpose: input.childObjective,
              ownedResponsibilities: [input.childObjective],
              obligations: ["Run tests for the delegated feature"],
              includes: input.childIncludes ?? [],
              excludes: [],
              interfaces: [],
            },
            responsibilityRevision: 0,
            resourceBoundary: {
              basisResponsibilityRevision: 0,
              addresses: childAddresses,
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
            causationRef: `eval-child:${input.taskId}`,
          },
          authority: {
            _tag: "CreateChildWorkspaceAuthority",
            parentWorkspaceId: runtime.rootWorkspaceId,
          },
        });
      } catch (err) {
        childCreationError = err instanceof Error ? err.message : String(err);
        return;
      }

      if (existsSync(childWorktreePath)) {
        const ownership = yield* ResourceOwnershipRepository;
        const tx = yield* TransactionPort;
        const resolvedChildTree = realpathSync(childWorktreePath);
        yield* tx.transact(
          ownership.insertClaim({
            claimId: newId("roc"),
            workspaceId: childWorkspaceId,
            region: {
              resourceSpaceId: "filesystem",
              normalizedRegion: { kind: "FileTree", path: resolvedChildTree },
            },
            sourceAddressSnapshot: {
              _tag: "FileTree",
              path: resolvedChildTree,
            },
            resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
            resolvedAtEnvironmentRevision: "local",
            createdAt: new Date().toISOString(),
            releasedAt: null,
          }),
        );
      }

      yield* executeCommand({
        commandType: "SetWorkspacePermissionMode",
        projectId: runtime.projectId,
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

      const childWorkId = parse(WorkId)(newId("wrk"));
      yield* executeCommand({
        commandType: "AssignWork",
        projectId: runtime.projectId,
        actor: evalHuman,
        payload: {
          workId: childWorkId,
          workspaceId: childWorkspaceId,
          expectedWorkspaceRevision: 0,
          objective: input.childObjective,
          why: `CooperBench delegated feature (${input.taskId})`,
          constraints: [],
          completionExpectation: "Delegated feature implemented and tested.",
          verificationMission: {
            goal: `Verify child feature ${input.taskId}`,
            criteria: [],
            riskRequirements: [],
          },
          provenance: { predecessorWorkId: null, reason: "eval-child" },
          revision: 0,
        },
        submissionContext: {
          _tag: "System",
          principal: evalHuman,
          causationRef: `eval-child-work:${input.taskId}`,
        },
        authority: {
          _tag: "AssignWorkAuthority",
          targetWorkspaceId: childWorkspaceId,
        },
      });

      const parentWorkId = parse(WorkId)(newId("wrk"));
      yield* executeCommand({
        commandType: "AssignWork",
        projectId: runtime.projectId,
        actor: evalHuman,
        payload: {
          workId: parentWorkId,
          workspaceId: runtime.rootWorkspaceId,
          expectedWorkspaceRevision: 0,
          objective: input.parentObjective,
          why: `CooperBench parent feature (${input.taskId})`,
          constraints: [],
          completionExpectation: "Parent feature implemented and tested.",
          verificationMission: {
            goal: `Verify parent feature ${input.taskId}`,
            criteria: [],
            riskRequirements: [],
          },
          provenance: { predecessorWorkId: null, reason: "eval-parent" },
          revision: 0,
        },
        submissionContext: {
          _tag: "System",
          principal: evalHuman,
          causationRef: `eval-parent-work:${input.taskId}`,
        },
        authority: {
          _tag: "AssignWorkAuthority",
          targetWorkspaceId: runtime.rootWorkspaceId,
        },
      });

      yield* evaluateAndSelect(childWorkspaceId, evalHuman, {
        _tag: "WorkSelected",
      });
      const childExecId = parse(ExecutionId)(newId("exe"));
      yield* admitExecution(
        childWorkspaceId,
        childExecId,
        { _tag: "Work", workId: childWorkId },
        evalHuman,
      );
      childSettlement = yield* runExecution(
        childExecId,
        { _tag: "WorkSelected" },
        evalHuman,
      );

      yield* evaluateAndSelect(runtime.rootWorkspaceId, evalHuman, {
        _tag: "WorkSelected",
      });
      const parentExecId = parse(ExecutionId)(newId("exe"));
      yield* admitExecution(
        runtime.rootWorkspaceId,
        parentExecId,
        { _tag: "Work", workId: parentWorkId },
        evalHuman,
      );
      parentSettlement = yield* runExecution(
        parentExecId,
        { _tag: "WorkSelected" },
        evalHuman,
      );
    });

    await withTimeout(
      Effect.runPromise(
        Effect.scoped(Effect.provide(program, runtime.appLayer)),
      ),
      timeoutMs,
      input.taskId,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : JSON.stringify(err);
  }

  if (childWorktreePath !== null && existsSync(childWorktreePath)) {
    try {
      const childDiff = execFileSync("git", ["-C", childWorktreePath, "diff"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (childDiff.trim().length > 0) {
        try {
          execFileSync("git", ["-C", input.repoDir, "apply", "--3way"], {
            input: childDiff,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          childDiffApplied = true;
        } catch {
          execFileSync("git", ["-C", input.repoDir, "apply"], {
            input: childDiff,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          childDiffApplied = true;
        }
      }
    } catch (diffErr) {
      childDiffError =
        diffErr instanceof Error ? diffErr.message : String(diffErr);
    } finally {
      try {
        execFileSync(
          "git",
          [
            "-C",
            input.repoDir,
            "worktree",
            "remove",
            "--force",
            childWorktreePath,
          ],
          { stdio: "pipe" },
        );
      } catch {
        // Best-effort git worktree metadata cleanup before removing tempRoot
      }
    }
  }

  const telemetry = collectSqliteTelemetry(runtime.databaseFile);
  cleanupTempRoot(runtime.tempRoot);

  return {
    taskId: input.taskId,
    provider: runtime.providerConfig.publicSummary,
    elapsedMs: Date.now() - startedAt,
    childCreationError,
    childSettlement,
    parentSettlement,
    childDiffApplied,
    childDiffError,
    error,
    telemetry,
  };
};
