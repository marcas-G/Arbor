import {
  Actor,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  VerificationId,
  WorkId,
  WorkspaceId,
  type WorkspacePermissionMode,
  type WorkspacePermissionModeRecord,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import {
  Clock,
  ProjectEnvironmentPort,
  ResourceAdmission,
  SandboxPort,
  type ToolDefinition,
  ToolDefinitionStore,
  type ToolExecutionContext,
  type ToolInvocationIntent,
  type ToolInvocationRecord,
  type ToolInvocationSettlement,
  ToolInvocationStore,
  type ToolInvocationStoreService,
  ToolRuntimePort,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  createShellExecutor,
  type ToolExecutor,
  ToolRuntimeLive,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789c1");
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c1");
const verificationId = parse(VerificationId)(
  "ver_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const principal = parse(Principal)("worker:perm-test");
const actor = parse(Actor)("worker:perm-test");

const readDefinition: ToolDefinition = {
  name: "read",
  version: "1",
  hash: "read-v1",
  description: "Read workspace file",
  inputSchemaJson: JSON.stringify({ type: "object" }),
  resultSchemaJson: JSON.stringify({ type: "object" }),
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

const fetchDefinition: ToolDefinition = {
  name: "fetch",
  version: "1",
  hash: "fetch-v1",
  description: "Read-only web fetch",
  inputSchemaJson: JSON.stringify({ type: "object" }),
  resultSchemaJson: JSON.stringify({ type: "object" }),
  capabilityMetadata: [],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

const makeSourceWriteDefinition = (
  name: string,
  version = "1",
): ToolDefinition => ({
  name,
  version,
  hash: `${name}-v${version}`,
  description: `Source write tool ${name}`,
  inputSchemaJson: JSON.stringify({ type: "object" }),
  resultSchemaJson: JSON.stringify({ type: "object" }),
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
});

const sourceWriteDefinitions: ReadonlyArray<ToolDefinition> = [
  makeSourceWriteDefinition("write"),
  makeSourceWriteDefinition("edit"),
  makeSourceWriteDefinition("multi_edit"),
  makeSourceWriteDefinition("patch", "2"),
  makeSourceWriteDefinition("delete"),
  makeSourceWriteDefinition("move"),
];

const shellDefinition: ToolDefinition = {
  name: "shell",
  version: "2",
  hash: "shell-v2",
  description: "Run shell command",
  inputSchemaJson: JSON.stringify({ type: "object" }),
  resultSchemaJson: JSON.stringify({ type: "object" }),
  capabilityMetadata: ["fs:read", "fs:write", "shell:exec"],
  sideEffectSemantics: "Reconcilable",
  source: "Builtin",
};

const definitions = [
  readDefinition,
  fetchDefinition,
  ...sourceWriteDefinitions,
  shellDefinition,
];

const modeRecord = (
  workspaceId: WorkspaceId,
  mode: WorkspacePermissionMode,
): WorkspacePermissionModeRecord => ({
  workspaceId,
  projectId,
  mode,
  humanLocked: false,
  revision: 1,
  updatedAt: "2026-11-29T00:00:00.000Z",
  updatedBy: principal,
  reason: null,
});

const toOption = <T>(value: T | undefined): Option.Option<T> =>
  value === undefined ? Option.none() : Option.some(value);

const runWithRuntime = async (input: {
  readonly workspaceId?: WorkspaceId;
  readonly modes: ReadonlyArray<WorkspacePermissionModeRecord>;
  readonly rules?: ReadonlyArray<WorkspacePermissionRule>;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly argumentsJson?: string;
  readonly verifier?: boolean;
  readonly timedOut?: boolean;
}) => {
  const workspaceId = input.workspaceId ?? parentWorkspaceId;
  const invocationId = parse(ToolInvocationId)(
    "tin_018f2b3c-4d5e-7abc-8def-0123456789c1",
  );
  const executedCommands: Array<string> = [];
  const recordedRecords = new Map<string, ToolInvocationRecord>();
  const def = definitions.find((d) => d.name === input.toolName);
  if (def === undefined) {
    throw new Error(`Unknown test tool definition: ${input.toolName}`);
  }
  const readExecutor: ToolExecutor = {
    name: "read",
    write: false,
    requiresApproval: () => false,
    execute: () =>
      Effect.succeed({
        settlement: { _tag: "Success" },
        observation: { text: "read-ok", truncated: false },
        resultRef: null,
      }),
  };
  const fetchExecutor: ToolExecutor = {
    name: "fetch",
    write: false,
    requiresApproval: () => false,
    execute: () =>
      Effect.succeed({
        settlement: { _tag: "Success" },
        observation: { text: "fetch-ok", truncated: false },
        resultRef: null,
      }),
  };
  const sourceWriteExecutors: ReadonlyArray<ToolExecutor> =
    sourceWriteDefinitions.map((definition) => ({
      name: definition.name,
      write: true,
      requiresApproval: () => false,
      execute: () =>
        Effect.succeed({
          settlement: { _tag: "Success" as const },
          observation: { text: `${definition.name}-ok`, truncated: false },
          resultRef: null,
        }),
    }));
  const shellExecutor = createShellExecutor();
  const baseShellExecute = shellExecutor.execute;
  const wrappedShellExecutor: ToolExecutor = {
    ...shellExecutor,
    execute: (execInput) => {
      const parsed = JSON.parse(execInput.intent.argumentsJson) as {
        command?: string;
      };
      executedCommands.push(parsed.command ?? "");
      return baseShellExecute({
        ...execInput,
        runProcess: () =>
          Effect.succeed({
            _tag: "Completed" as const,
            exitCode: input.timedOut ? 124 : 0,
            stdout: input.timedOut ? "partial" : "ok",
            stderr: "",
            timedOut: input.timedOut === true,
            truncated: false,
          }),
      });
    },
  };

  const deps = Layer.mergeAll(
    Layer.succeed(TransactionPort, {
      transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "perm-test" },
        }),
    }),
    Layer.succeed(ToolDefinitionStore, {
      definition: (name) =>
        Effect.succeed(toOption(definitions.find((d) => d.name === name))),
      all: () => Effect.succeed(definitions),
    }),
    Layer.succeed(SandboxPort, {
      open: () =>
        Effect.succeed({
          handleId: "sb_perm",
          rootPath: "/repo",
          writableRegions: [],
        }),
      close: () => Effect.void,
    }),
    Layer.succeed(ResourceAdmission, {
      admit: () => Effect.succeed({ _tag: "Admitted" as const }),
    }),
    Layer.succeed(ProjectEnvironmentPort, {
      resolve: (_pid, addresses) =>
        Effect.succeed({
          regions: addresses.map((address) => ({
            resourceSpaceId: "filesystem",
            normalizedRegion: address,
          })),
          observedEnvironmentRevision: "env-perm",
        }),
    }),
    Layer.succeed(WorkspaceRepository, {
      findById: (id: WorkspaceId) =>
        Effect.succeed(
          id === parentWorkspaceId
            ? Option.some({
                workspaceId: parentWorkspaceId,
                projectId,
                parentWorkspaceId: null,
                resourceBoundaryRevision: 0,
                resourceBoundary: {
                  addresses: [{ _tag: "GitWorktree", path: "/repo" }],
                },
              })
            : id === childWorkspaceId
              ? Option.some({
                  workspaceId: childWorkspaceId,
                  projectId,
                  parentWorkspaceId,
                  resourceBoundaryRevision: 0,
                  resourceBoundary: {
                    addresses: [{ _tag: "GitWorktree", path: "/repo" }],
                  },
                })
              : Option.none(),
        ),
    } as never),
    Layer.succeed(WorkspacePermissionStore, {
      getMode: (id) =>
        Effect.succeed(toOption(input.modes.find((m) => m.workspaceId === id))),
      listModesByProject: () => Effect.succeed(input.modes),
      setMode: () => Effect.succeed(Option.none()),
      listRules: (id, options) =>
        Effect.succeed(
          (input.rules ?? []).filter(
            (rule) =>
              rule.workspaceId === id &&
              (options?.includeRevoked === true || rule.revokedAt === null),
          ),
        ),
      findRuleById: () => Effect.succeed(Option.none()),
      putRule: (rule) => Effect.succeed(rule),
      revokeRule: () => Effect.succeed(Option.none()),
    }),
    Layer.succeed(ToolInvocationStore, {
      findById: (id: ToolInvocationId) =>
        Effect.succeed(toOption(recordedRecords.get(id))),
      findUnsettled: () => Effect.succeed([]),
      recordIntent: (record: ToolInvocationIntent) => {
        recordedRecords.set(record.invocationId, {
          ...record,
          effectAdmissionState: "NotAdmitted",
          settledAt: null,
          settlement: null,
          resultRef: null,
        });
        return Effect.succeed("Recorded" as const);
      },
      recordNoEffectDenial: (
        record: ToolInvocationIntent,
        reasonCode: import("@arbor/domain").NoEffectDenialCode,
        settledAt: string,
      ) => {
        const denied: ToolInvocationRecord = {
          ...record,
          effectAdmissionState: "NotAdmitted",
          settledAt,
          settlement: { _tag: "Denied", reasonCode },
          resultRef: null,
        };
        recordedRecords.set(record.invocationId, denied);
        return Effect.succeed(denied);
      },
      recordNoEffectInterruption: () => Effect.succeed(true),
      admitEffect: (id: ToolInvocationId) => {
        const current = recordedRecords.get(id);
        if (current !== undefined) {
          recordedRecords.set(id, {
            ...current,
            effectAdmissionState: "MayHaveStarted",
          });
        }
        return Effect.succeed({ _tag: "Admitted" as const });
      },
      settle: (
        id: ToolInvocationId,
        settlement: ToolInvocationSettlement,
        resultRef: string | null,
        settledAt: string,
      ) => {
        const current = recordedRecords.get(id);
        if (current !== undefined) {
          recordedRecords.set(id, {
            ...current,
            settlement,
            resultRef,
            settledAt,
          });
        }
        return Effect.succeed(true);
      },
      consumeApproval: () => Effect.succeed(true),
      findApproval: () => Effect.succeed(Option.none()),
    } as unknown as ToolInvocationStoreService),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-11-29T00:00:00.000Z"),
    }),
  );

  const layer = Layer.provideMerge(
    ToolRuntimeLive(
      [
        readExecutor,
        fetchExecutor,
        ...sourceWriteExecutors,
        wrappedShellExecutor,
      ],
      {
        processExecutionMode: "NativeOsSupportedOnly",
        nativeOsSupportedTupleAvailable: true,
        testOnlyAllowTrustedLocalProcessExecution: true,
      },
    ),
    deps,
  );

  const context: ToolExecutionContext = {
    executionId,
    workspaceId,
    sessionId,
    projectId,
    actor,
    authenticatedPrincipal: principal,
    ...(input.verifier
      ? {
          independentVerificationTarget: {
            verificationId,
            workId,
            targetWorkRevision: 1 as never,
          },
        }
      : {}),
    authority: {
      principal,
      workspaceId,
      executionId,
      toolName: input.toolName,
      toolVersion: def.version,
      sourceRevision: "fixture-authority-revision",
      resourceSpaceIds: ["filesystem"],
      allowedCapabilities: def.capabilityMetadata,
      controlBasisDigest: "basis-perm",
      expiresAt: "2999-01-01T00:00:00.000Z",
      delegationDepth: 0,
    },
    controlBasisDigest: "basis-perm",
    executionFence: {
      executionId,
      workerId: "worker:perm-test",
      workerIncarnationId: "inc:perm-test",
      fencingGeneration: 0 as never,
    },
    requestedAt: "2026-11-29T00:00:00.000Z",
  };

  const observation = await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* ToolRuntimePort;
      return yield* runtime.invoke(
        {
          callRef: "call-perm",
          toolName: input.toolName,
          toolVersion: input.toolVersion ?? def.version,
          argumentsJson: input.argumentsJson ?? "{}",
          invocationId,
          approvalId: null,
        },
        context,
      );
    }).pipe(Effect.provide(layer)),
  );

  return { observation, executedCommands };
};

describe("ToolRuntimeLive workspace 3-tier permission modes", () => {
  it("Plan mode denies write and shell while allowing read and ReadOnly fetch", async () => {
    const modes = [modeRecord(parentWorkspaceId, "Plan")];
    const readResult = await runWithRuntime({ modes, toolName: "read" });
    expect(readResult.observation._tag).toBe("Success");

    const fetchResult = await runWithRuntime({ modes, toolName: "fetch" });
    expect(fetchResult.observation._tag).toBe("Success");

    const writeResult = await runWithRuntime({ modes, toolName: "write" });
    expect(writeResult.observation).toMatchObject({
      _tag: "Denied",
      reasonCode: "InvocationAuthorityDenied",
    });

    const shellResult = await runWithRuntime({
      modes,
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "pnpm test",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(shellResult.observation).toMatchObject({
      _tag: "Denied",
      reasonCode: "InvocationAuthorityDenied",
    });
    expect(shellResult.executedCommands).toEqual([]);
  });

  it("hard-denies independent Verifier on all source-write tools across Plan/Ask/Bypass while allowing read and isolated-copy shell, and clamps child Bypass ceiling (INV-05)", async () => {
    for (const mode of ["Plan", "Ask", "Bypass"] as const) {
      for (const writeTool of [
        "write",
        "edit",
        "multi_edit",
        "patch",
        "delete",
        "move",
      ] as const) {
        const denied = await runWithRuntime({
          modes: [modeRecord(parentWorkspaceId, mode)],
          toolName: writeTool,
          verifier: true,
        });
        expect(denied.observation).toMatchObject({
          _tag: "Denied",
          reasonCode: "InvocationAuthorityDenied",
        });
      }
    }

    const verifierRead = await runWithRuntime({
      modes: [modeRecord(parentWorkspaceId, "Plan")],
      toolName: "read",
      verifier: true,
    });
    expect(verifierRead.observation._tag).toBe("Success");

    const verifierShell = await runWithRuntime({
      modes: [modeRecord(parentWorkspaceId, "Plan")],
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "pnpm test",
        cwd: { mount: "workspace", path: "." },
      }),
      verifier: true,
    });
    expect(verifierShell.observation._tag).toBe("Success");
    expect(verifierShell.executedCommands).toEqual(["pnpm test"]);

    const childWrite = await runWithRuntime({
      workspaceId: childWorkspaceId,
      modes: [
        modeRecord(parentWorkspaceId, "Plan"),
        modeRecord(childWorkspaceId, "Bypass"),
      ],
      toolName: "write",
    });
    expect(childWrite.observation).toMatchObject({
      _tag: "Denied",
      reasonCode: "InvocationAuthorityDenied",
    });
  });

  it("Ask mode auto-allows read-only tools, intra-workspace writes, and read-only/local-build shell, gates outbound shell, and honors remembered rules (V3.1-D4)", async () => {
    const modes = [modeRecord(parentWorkspaceId, "Ask")];
    const readTool = await runWithRuntime({ modes, toolName: "read" });
    expect(readTool.observation._tag).toBe("Success");

    const readOnlyShell = await runWithRuntime({
      modes,
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "git status --short",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(readOnlyShell.observation._tag).toBe("Success");

    const writeTool = await runWithRuntime({ modes, toolName: "write" });
    expect(writeTool.observation._tag).toBe("Success");

    const testRun = await runWithRuntime({
      modes,
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "pnpm test",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(testRun.observation._tag).toBe("Success");

    const promptPush = await runWithRuntime({
      modes,
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "git push origin main",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(promptPush.observation._tag).toBe("ApprovalRequired");

    const rememberedPush = await runWithRuntime({
      modes,
      toolName: "shell",
      rules: [
        {
          ruleId: "wpr_1",
          workspaceId: parentWorkspaceId,
          projectId,
          toolName: "shell",
          commandPattern: "git push origin main",
          createdAt: "2026-11-29T00:00:00.000Z",
          createdBy: principal,
          revokedAt: null,
          revokedBy: null,
        },
      ],
      argumentsJson: JSON.stringify({
        command: "git push origin main",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(rememberedPush.observation._tag).toBe("Success");

    const revokedPush = await runWithRuntime({
      modes,
      toolName: "shell",
      rules: [
        {
          ruleId: "wpr_2",
          workspaceId: parentWorkspaceId,
          projectId,
          toolName: "shell",
          commandPattern: "git push origin main",
          createdAt: "2026-11-29T00:00:00.000Z",
          createdBy: principal,
          revokedAt: "2026-11-29T00:05:00.000Z",
          revokedBy: principal,
        },
      ],
      argumentsJson: JSON.stringify({
        command: "git push origin main",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(revokedPush.observation._tag).toBe("ApprovalRequired");
  });

  it("Bypass mode skips interactive prompts while still hard-denying dangerous commands and settling timeouts as OutcomeUnknown", async () => {
    const modes = [modeRecord(parentWorkspaceId, "Bypass")];

    const pushBypassed = await runWithRuntime({
      modes,
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "git push origin main",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(pushBypassed.observation._tag).toBe("Success");

    const hardDenied = await runWithRuntime({
      modes,
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "sudo rm -rf /",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(hardDenied.observation._tag).toBe("ExpectedFailure");
    if (hardDenied.observation._tag === "ExpectedFailure") {
      expect(hardDenied.observation.observation.text).toContain("denied");
    }

    const timedOutResult = await runWithRuntime({
      modes,
      toolName: "shell",
      timedOut: true,
      argumentsJson: JSON.stringify({
        command: "git push origin main",
        cwd: { mount: "workspace", path: "." },
      }),
    });
    expect(timedOutResult.observation._tag).toBe("OutcomeUnknown");
  });
});
