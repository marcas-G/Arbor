import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SandboxPortLive } from "../../../adapters/sandbox-local/src/index.js";
import { TransportBoundary } from "../../../apps/single-workspace/src/production.js";
import { allocateWorkspaceSandboxHandler } from "../../../apps/single-workspace/src/runtime/control-actions/workspace.js";
import { defaultSandboxAuthoritySource } from "../../../apps/single-workspace/src/sandbox/sandbox-authority-default.js";
import { materializeCurrentSandboxProcessPolicy } from "../../../apps/single-workspace/src/sandbox/sandbox-process-policy-materializer.js";
import { installLinuxSandboxEnvironment } from "../../../apps/single-workspace/src/transport/linux-environment-install.js";
import {
  CommandGateway,
  CommandHandlerRegistry,
  type RevokeWorkspaceSandboxAuthorizationPayload,
} from "../../../packages/application/src/index.js";
import {
  Principal,
  parse,
  providerTurnInferenceId,
} from "../../../packages/domain/src/index.js";
import {
  Clock,
  CommandStore,
  CurrentSandboxAuthoritySnapshotPort,
  SandboxPolicyDecisionStore,
  SandboxPort,
  SandboxProcessPort,
  TransactionPort,
  WorkspacePlacementPort,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorkspaceSandboxPolicyBindingPort,
} from "../../../packages/ports/src/index.js";
import {
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../support/schema44-database.js";
import {
  buildSeedWorkspacesAndExecutions,
  buildTestLayer,
  CHILD_EXEC,
  CHILD_WS,
  cmdId,
  listActiveSandboxUnitsForPid,
  listTmpEntriesMatching,
  PARENT_EXEC,
  PROJECT_ID,
  ROOT_WS,
  submitExternalCommand,
} from "./workspace-sandbox-lifecycle-support.js";

let dbFactory: CurrentSchemaTestDatabaseFactory;
const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

beforeAll(async () => {
  dbFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-ws-sandbox-lifecycle-template-",
  });
}, 120_000);

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  dbFactory?.cleanup();
});

describe("Workspace Sandbox End-to-End Lifecycle Acceptance", () => {
  it("fails closed with zero residual policy decisions when no qualified host authority is installed", async () => {
    const db = dbFactory.create();
    const baseDir = makeTempDir("arbor-ws-sandbox-unqualified-");
    const projectRoot = join(baseDir, "project");
    const childDir = join(baseDir, "child");
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(childDir, { recursive: true });
    const now = new Date().toISOString();

    try {
      const layer = buildTestLayer({
        databaseFile: db.databaseFilename,
        projectRoot,
        authoritySource: undefined,
      });
      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* buildSeedWorkspacesAndExecutions({ childDir, now });
              const binding = yield* WorkspaceSandboxPolicyBindingPort;
              const decisions = yield* SandboxPolicyDecisionStore;
              const sandboxPort = yield* SandboxProcessPort;
              const tx = yield* TransactionPort;
              return {
                bindResult: yield* binding.ensureForExecution(CHILD_EXEC),
                persistedDecision: yield* tx.transact(
                  decisions.findCurrentForExecution(
                    PROJECT_ID,
                    CHILD_WS,
                    CHILD_EXEC,
                  ),
                ),
                materialized: yield* materializeCurrentSandboxProcessPolicy({
                  projectId: PROJECT_ID,
                  workspaceId: CHILD_WS,
                  executionId: CHILD_EXEC,
                  now,
                  source: undefined,
                }),
                capabilities: yield* sandboxPort.capabilities(),
              };
            }),
            layer,
          ),
        ),
      );
      expect(["AuthorizationRequired", "Unavailable"]).toContain(
        outcome.bindResult._tag,
      );
      expect(Option.isNone(outcome.persistedDecision)).toBe(true);
      expect(outcome.materialized).toBeUndefined();
      expect(
        outcome.capabilities.some(
          (cap) =>
            cap.providerId === "linux-bwrap" && cap.status === "Supported",
        ),
      ).toBe(false);
    } finally {
      db.cleanup();
    }
  }, 60_000);

  it.skipIf(
    process.env.ARBOR_RUN_NATIVE_POSIX !== "1" || process.platform !== "linux",
  )(
    "runs full allocate_workspace_sandbox -> BindWorkspaceSandboxPolicy -> real linux-bwrap execute -> failure-path teardown & revocation with zero leaked sandbox state",
    async () => {
      const db = dbFactory.create();
      const isolatedRoot = makeTempDir("arbor-ws-sandbox-native-");
      const authorityDir = join(isolatedRoot, "sandbox-authority");
      const checkOutputDir = join(isolatedRoot, "qualification-checks");
      const projectRoot = join(isolatedRoot, "project");
      const childDir = join(isolatedRoot, "child");
      const hostSecretPath = join(isolatedRoot, "host-secret.txt");
      mkdirSync(projectRoot, { recursive: true });
      mkdirSync(childDir, { recursive: true });
      writeFileSync(hostSecretPath, "HOST_SECRET_DO_NOT_LEAK\n", "utf8");

      const prevAuthorityEnv = process.env.ARBOR_SANDBOX_AUTHORITY_DIR;
      process.env.ARBOR_SANDBOX_AUTHORITY_DIR = authorityDir;

      try {
        const installed = await installLinuxSandboxEnvironment({
          outputDirectory: checkOutputDir,
        });
        expect(installed.installed).toBe(true);
        const authoritySource = defaultSandboxAuthoritySource();
        expect(authoritySource).toBeDefined();

        const now = new Date().toISOString();
        const layer = buildTestLayer({
          databaseFile: db.databaseFilename,
          projectRoot,
          authoritySource,
        });
        const tmpBrokerDirsBefore = listTmpEntriesMatching("arbor-network-v2-");

        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const { parentExecution, parentGeneration, primaryChildPath } =
                  yield* buildSeedWorkspacesAndExecutions({ childDir, now });

                const gateway = yield* CommandGateway;
                const boundary = yield* TransportBoundary;
                const commandHandlerRegistry = yield* CommandHandlerRegistry;
                const commandReceipts = yield* CommandStore;
                const workspaces = yield* WorkspaceRepository;
                const authorizations =
                  yield* WorkspaceSandboxAuthorizationStore;
                const placement = yield* WorkspacePlacementPort;
                const currentAuthoritySnapshot =
                  yield* CurrentSandboxAuthoritySnapshotPort;
                const clock = yield* Clock;
                const tx = yield* TransactionPort;
                const binding = yield* WorkspaceSandboxPolicyBindingPort;
                const decisions = yield* SandboxPolicyDecisionStore;
                const sandboxPort = yield* SandboxProcessPort;

                // Root Workspace receives qualified baseline authorization on creation.
                const rootAuth = yield* tx.transact(
                  authorizations.findCurrent(PROJECT_ID, ROOT_WS),
                );
                expect(Option.isSome(rootAuth)).toBe(true);
                if (Option.isSome(rootAuth)) {
                  expect(rootAuth.value.state).toBe("Granted");
                  if (rootAuth.value.state === "Granted") {
                    expect(rootAuth.value.profile).toBe("WorkspaceWrite");
                    expect(rootAuth.value.providerId).toBe("linux-bwrap");
                    expect(rootAuth.value.networkPolicy.mode).toBe(
                      "Restricted",
                    );
                  }
                }

                const snapshot = yield* placement.list({
                  rootWorkspaceId: ROOT_WS,
                });
                const childPlacement = snapshot.directChildren.find(
                  (entry) => entry.name === "child-sandbox",
                );
                expect(childPlacement).toBeDefined();
                const childRef = childPlacement?.ref ?? "";

                const initialChildAuth = yield* tx.transact(
                  authorizations.findCurrent(PROJECT_ID, CHILD_WS),
                );
                const initialChildRev = Option.isSome(initialChildAuth)
                  ? initialChildAuth.value.authorizationRevision
                  : 0;

                const allocateHandler = allocateWorkspaceSandboxHandler({
                  gateway,
                  commandHandlerRegistry,
                  commandReceipts,
                  workspaces,
                  authorizations,
                  placement,
                  currentAuthoritySnapshot,
                  clock,
                  tx,
                });
                const parentContext = {
                  _tag: "ExecutionOrigin" as const,
                  executionId: PARENT_EXEC,
                  principal: parse(Principal)(`workspace:${ROOT_WS}`),
                  fencingGeneration: parentGeneration,
                };
                const runAllocate = (
                  mode: "Disabled" | "Restricted" | "Enabled",
                  turnNo: number,
                ) =>
                  allocateHandler.handle({
                    action: {
                      _tag: "AllocateWorkspaceSandbox",
                      targetWorkspaceRef: childRef,
                      profile: "WorkspaceWrite",
                      networkPolicy: { version: 1, mode, destinations: [] },
                      expiresAt: null,
                    },
                    invocation: {
                      toolName: "allocate_workspace_sandbox",
                      providerTurnId: providerTurnInferenceId(
                        PARENT_EXEC,
                        turnNo,
                      ),
                      outputPosition: 0,
                    } as never,
                    execution: parentExecution,
                    context: parentContext as never,
                  });

                // Failure path 1: Reject unqualified tuple (WorkspaceWrite x Disabled)
                // before gateway.execute with zero policy decisions persisted.
                const unqualified = yield* Effect.result(
                  runAllocate("Disabled", 1),
                );
                expect(unqualified._tag).toBe("Failure");
                expect(
                  Option.isNone(
                    yield* tx.transact(
                      decisions.findCurrentForExecution(
                        PROJECT_ID,
                        CHILD_WS,
                        CHILD_EXEC,
                      ),
                    ),
                  ),
                ).toBe(true);

                // Failure path 1b: Parent on default Restricted baseline cannot
                // widen Child to Enabled (exceeds parent ceiling).
                const exceedingCeiling = yield* Effect.result(
                  runAllocate("Enabled", 2),
                );
                expect(exceedingCeiling._tag).toBe("Failure");

                // Step 1: Parent allocates qualified (WorkspaceWrite x Restricted) tuple to Child.
                const allocated = yield* runAllocate("Restricted", 3);
                expect(allocated._tag).toBe("Observation");
                const childAuth = yield* tx.transact(
                  authorizations.findCurrent(PROJECT_ID, CHILD_WS),
                );
                expect(Option.isSome(childAuth)).toBe(true);
                if (Option.isSome(childAuth)) {
                  expect(childAuth.value.state).toBe("Granted");
                  if (childAuth.value.state === "Granted") {
                    expect(childAuth.value.profile).toBe("WorkspaceWrite");
                    expect(childAuth.value.networkPolicy.mode).toBe(
                      "Restricted",
                    );
                  }
                  expect(childAuth.value.authorizationRevision).toBeGreaterThan(
                    initialChildRev,
                  );
                }

                // Step 2: BindWorkspaceSandboxPolicy commits canonical execution policy
                // and is idempotent on repeat ensureForExecution.
                const bind1 = yield* binding.ensureForExecution(CHILD_EXEC);
                expect(bind1._tag).toBe("Ready");
                expect(yield* binding.ensureForExecution(CHILD_EXEC)).toEqual(
                  bind1,
                );
                const boundDecision = yield* tx.transact(
                  decisions.findCurrentForExecution(
                    PROJECT_ID,
                    CHILD_WS,
                    CHILD_EXEC,
                  ),
                );
                expect(Option.isSome(boundDecision)).toBe(true);
                if (Option.isSome(boundDecision)) {
                  expect(boundDecision.value.decision.authorityKind).toBe(
                    "WorkspaceAuthorization",
                  );
                  expect(boundDecision.value.decision.providerId).toBe(
                    "linux-bwrap",
                  );
                  expect(boundDecision.value.decision.profile).toBe(
                    "WorkspaceWrite",
                  );
                }

                // Step 3: Materialize OsEnforcedProcessPolicyV2, open handle & run real linux-bwrap.
                const materialized =
                  yield* materializeCurrentSandboxProcessPolicy({
                    projectId: PROJECT_ID,
                    workspaceId: CHILD_WS,
                    executionId: CHILD_EXEC,
                    now: yield* clock.now(),
                    source: authoritySource,
                  });
                expect(materialized).toBeDefined();
                if (materialized === undefined) return;
                expect(materialized.policy.kind).toBe(
                  "OsEnforcedProcessPolicyV2",
                );
                expect(materialized.policy.providerId).toBe("linux-bwrap");
                if (materialized.policy.kind !== "OsEnforcedProcessPolicyV2") {
                  return;
                }
                const osPolicy = materialized.policy;

                yield* Effect.provide(
                  Effect.gen(function* () {
                    const sandbox = yield* SandboxPort;
                    const handle = yield* sandbox.open({
                      executionId: CHILD_EXEC,
                      workspaceId: CHILD_WS,
                      mounts: materialized.mounts,
                    });
                    try {
                      const execOk = yield* sandboxPort.run({
                        policy: osPolicy,
                        handle,
                        executable: "bash",
                        args: [
                          "-lc",
                          [
                            "set -eu",
                            'printf "kp016-ok\\n" > proof.txt',
                            `if cat "${hostSecretPath}" >/dev/null 2>&1; then exit 91; fi`,
                            "if printenv ARBOR_TEST_HOST_SECRET >/dev/null 2>&1; then exit 92; fi",
                            'printf "ISOLATION_VERIFIED\\n"',
                          ].join("\n"),
                        ],
                        cwd: { mount: "workspace", path: "." },
                        timeoutMs: 30_000,
                        ambientEnvironment: {
                          ARBOR_TEST_HOST_SECRET: "TOP_SECRET_MUST_BE_STRIPPED",
                        },
                      });
                      expect(execOk._tag).toBe("Completed");
                      if (execOk._tag === "Completed") {
                        expect(execOk.exitCode).toBe(0);
                        expect(execOk.stdout).toContain("ISOLATION_VERIFIED");
                      }
                      expect(
                        existsSync(join(primaryChildPath, "proof.txt")),
                      ).toBe(true);
                      expect(
                        readFileSync(
                          join(primaryChildPath, "proof.txt"),
                          "utf8",
                        ),
                      ).toBe("kp016-ok\n");

                      // Step 4: Failure paths — non-zero exit & timeout teardown.
                      const execFail = yield* sandboxPort.run({
                        policy: osPolicy,
                        handle,
                        executable: "bash",
                        args: ["-lc", "echo failing-path >&2; exit 42"],
                        cwd: { mount: "workspace", path: "." },
                        timeoutMs: 15_000,
                        ambientEnvironment: {},
                      });
                      expect(execFail._tag).toBe("Completed");
                      if (execFail._tag === "Completed") {
                        expect(execFail.exitCode).toBe(42);
                        expect(execFail.stderr).toContain("failing-path");
                      }

                      const execTimedOut = yield* sandboxPort.run({
                        policy: osPolicy,
                        handle,
                        executable: "bash",
                        args: ["-lc", "sleep 30 & wait"],
                        cwd: { mount: "workspace", path: "." },
                        timeoutMs: 1_500,
                        ambientEnvironment: {},
                      });
                      expect(execTimedOut._tag).toBe("Completed");
                      if (execTimedOut._tag === "Completed") {
                        expect(execTimedOut.timedOut).toBe(true);
                      }
                    } finally {
                      yield* sandbox.close(handle);
                    }
                  }),
                  SandboxPortLive,
                );

                // Step 5: User revocation tears down future bindings & blocks Parent re-allocation.
                const revokePayload: RevokeWorkspaceSandboxAuthorizationPayload =
                  {
                    workspaceId: CHILD_WS,
                    expectedAuthorizationRevision: Option.isSome(childAuth)
                      ? childAuth.value.authorizationRevision
                      : 1,
                  };
                const revoked = yield* submitExternalCommand(boundary, {
                  commandType: "RevokeWorkspaceSandboxAuthorization",
                  commandId: cmdId("5"),
                  issuedAt: yield* clock.now(),
                  payload: revokePayload,
                });
                expect(revoked).toMatchObject({
                  ok: true,
                  body: { resolution: "Committed" },
                });
                expect(
                  (yield* binding.ensureForExecution(CHILD_EXEC))._tag,
                ).toBe("AuthorizationRequired");
                expect(
                  yield* materializeCurrentSandboxProcessPolicy({
                    projectId: PROJECT_ID,
                    workspaceId: CHILD_WS,
                    executionId: CHILD_EXEC,
                    now: yield* clock.now(),
                    source: authoritySource,
                  }),
                ).toBeUndefined();
                expect(
                  (yield* Effect.result(runAllocate("Restricted", 4)))._tag,
                ).toBe("Failure");
              }),
              layer,
            ),
          ),
        );

        // Teardown verification: zero lingering systemd sandbox units or broker dirs.
        expect(await listActiveSandboxUnitsForPid(process.pid)).toEqual([]);
        const leakedBrokerDirs = [
          ...listTmpEntriesMatching("arbor-network-v2-"),
        ].filter((entry) => !tmpBrokerDirsBefore.has(entry));
        expect(leakedBrokerDirs).toEqual([]);
      } finally {
        if (prevAuthorityEnv === undefined) {
          delete process.env.ARBOR_SANDBOX_AUTHORITY_DIR;
        } else {
          process.env.ARBOR_SANDBOX_AUTHORITY_DIR = prevAuthorityEnv;
        }
        db.cleanup();
      }
    },
    120_000,
  );
});
