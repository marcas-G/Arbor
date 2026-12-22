import {
  Actor,
  ExecutionId,
  type NoEffectDenialCode,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  WorkspaceId,
  type WorkspacePermissionMode,
  type WorkspacePermissionModeRecord,
} from "@arbor/domain";
import {
  Clock,
  ProjectEnvironmentPort,
  ResourceAdmission,
  SandboxPort,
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
  BROWSER_DEFINITION,
  type BrowserInspectionDriver,
  makeBrowserExecutor,
  ToolRuntimeLive,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678445");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-012345678445",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345678445",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678445");
const principal = parse(Principal)("worker:browser-v4-test");
const actor = parse(Actor)("worker:browser-v4-test");

const makeRuntimeFixture = (input: {
  readonly mode: WorkspacePermissionMode;
  readonly seedInFlight?: ToolInvocationRecord;
  readonly driverCalls: string[];
  readonly authorizeDomain?: NonNullable<
    Parameters<typeof makeBrowserExecutor>[0]
  >["authorizeDomain"];
}) => {
  const records = new Map<string, ToolInvocationRecord>();
  if (input.seedInFlight !== undefined) {
    records.set(String(input.seedInFlight.invocationId), input.seedInFlight);
  }
  const driver: BrowserInspectionDriver = {
    isAvailable: () => true,
    executeAction: async (action) => {
      input.driverCalls.push(`${action.action}:${action.url ?? ""}`);
      return {
        ok: true,
        ...(action.url !== undefined ? { url: action.url } : {}),
        title: "OK",
        statusCode: 200,
      };
    },
  };
  const executor = makeBrowserExecutor({
    driver,
    isEnabled: () => true,
    resolveAllowedPreviewPorts: () => new Set([4173]),
    validatePublicUrl: async () => true,
    ...(input.authorizeDomain !== undefined
      ? { authorizeDomain: input.authorizeDomain }
      : {}),
  });

  const modeRecord: WorkspacePermissionModeRecord = {
    workspaceId,
    projectId,
    mode: input.mode,
    humanLocked: false,
    revision: 1,
    updatedAt: "2026-12-22T00:00:00.000Z",
    updatedBy: principal,
    reason: null,
  };

  const invocationStore = {
    findById: (id: ToolInvocationId) => {
      const found = records.get(String(id));
      return Effect.succeed(
        found === undefined ? Option.none() : Option.some(found),
      );
    },
    findUnsettled: () => Effect.succeed([]),
    recordIntent: (record: ToolInvocationIntent) => {
      records.set(String(record.invocationId), {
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
      reasonCode: NoEffectDenialCode,
      settledAt: string,
    ) => {
      const denied: ToolInvocationRecord = {
        ...record,
        effectAdmissionState: "NotAdmitted",
        settledAt,
        settlement: { _tag: "Denied", reasonCode },
        resultRef: null,
      };
      records.set(String(record.invocationId), denied);
      return Effect.succeed(denied);
    },
    recordNoEffectInterruption: () => Effect.succeed(true),
    admitEffect: (id: ToolInvocationId) => {
      const current = records.get(String(id));
      if (current !== undefined) {
        records.set(String(id), {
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
      const current = records.get(String(id));
      if (current !== undefined) {
        records.set(String(id), {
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
  } as unknown as ToolInvocationStoreService;

  const deps = Layer.mergeAll(
    Layer.succeed(TransactionPort, {
      transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "browser-v4" },
        }),
    }),
    Layer.succeed(ToolDefinitionStore, {
      definition: (name) =>
        Effect.succeed(
          name === "browser" ? Option.some(BROWSER_DEFINITION) : Option.none(),
        ),
      all: () => Effect.succeed([BROWSER_DEFINITION]),
    }),
    Layer.succeed(SandboxPort, {
      open: () =>
        Effect.succeed({
          handleId: "sb_browser_v4",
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
          observedEnvironmentRevision: "env-browser-v4",
        }),
    }),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-22T00:00:00.000Z"),
    }),
    Layer.succeed(ToolInvocationStore, invocationStore),
    Layer.succeed(WorkspaceRepository, {
      findById: (id: WorkspaceId) =>
        Effect.succeed(
          id === workspaceId
            ? Option.some({
                workspaceId,
                projectId,
                parentWorkspaceId: null,
                resourceBoundaryRevision: 0,
                resourceBoundary: {
                  addresses: [{ _tag: "GitWorktree", path: "/repo" }],
                },
              })
            : Option.none(),
        ),
    } as never),
    Layer.succeed(WorkspacePermissionStore, {
      getMode: () => Effect.succeed(Option.some(modeRecord)),
      listModesByProject: () => Effect.succeed([modeRecord]),
      setMode: () => Effect.succeed(Option.none()),
      listRules: () => Effect.succeed([]),
      findRuleById: () => Effect.succeed(Option.none()),
      putRule: (rule) => Effect.succeed(rule),
      revokeRule: () => Effect.succeed(Option.none()),
    }),
  );

  const layer = Layer.provideMerge(
    ToolRuntimeLive([executor], {
      processExecutionMode: "NativeOsSupportedOnly",
      nativeOsSupportedTupleAvailable: true,
      testOnlyAllowTrustedLocalProcessExecution: true,
    }),
    deps,
  );
  return { layer, records };
};

const makeContext = (): ToolExecutionContext => ({
  projectId,
  workspaceId,
  executionId,
  sessionId,
  authenticatedPrincipal: principal,
  actor,
  controlBasisDigest: "basis-browser-v4",
  executionFence: {
    executionId,
    workerId: "worker:browser-v4-test",
    workerIncarnationId: "inc:browser-v4-test",
    fencingGeneration: 0 as never,
  },
  requestedAt: "2026-12-22T00:00:00.000Z",
  authority: {
    principal,
    workspaceId,
    executionId,
    toolName: "browser",
    toolVersion: "1",
    sourceRevision: "fixture-authority-revision",
    resourceSpaceIds: ["filesystem"],
    allowedCapabilities: ["shell:exec", "net:read"],
    controlBasisDigest: "basis-browser-v4",
    expiresAt: "2999-01-01T00:00:00.000Z",
    delegationDepth: 0,
  },
});

describe("V4-S3 #445 — browser@1 reclassification, Plan denial, OutcomeUnknown crash recovery, and unified domain allowlist", () => {
  it("declares browser@1 as capabilityMetadata ['shell:exec', 'net:read'] and sideEffectSemantics 'NonIdempotent'", () => {
    expect(BROWSER_DEFINITION.capabilityMetadata).toEqual([
      "shell:exec",
      "net:read",
    ]);
    expect(BROWSER_DEFINITION.sideEffectSemantics).toBe("NonIdempotent");
  });

  it("denies browser@1 invocation in Plan mode without touching the browser driver", async () => {
    const driverCalls: string[] = [];
    const { layer } = makeRuntimeFixture({ mode: "Plan", driverCalls });
    const invocationId = parse(ToolInvocationId)(
      "tin_018f2b3c-4d5e-7abc-8def-012345678441",
    );
    const observation = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const runtime = yield* ToolRuntimePort;
          return yield* runtime.invoke(
            {
              callRef: "call-browser-plan",
              invocationId,
              toolName: "browser",
              toolVersion: "1",
              argumentsJson: JSON.stringify({
                action: "navigate",
                url: "http://127.0.0.1:4173/",
              }),
              approvalId: null,
            },
            makeContext(),
          );
        }),
        layer,
      ),
    );
    expect(observation).toMatchObject({
      _tag: "Denied",
      reasonCode: "InvocationAuthorityDenied",
    });
    expect(driverCalls).toEqual([]);
  });

  it("settles an interrupted in-flight browser@1 invocation to OutcomeUnknown without auto-replaying", async () => {
    const driverCalls: string[] = [];
    const invocationId = parse(ToolInvocationId)(
      "tin_018f2b3c-4d5e-7abc-8def-012345678442",
    );
    const argsJson = JSON.stringify({
      action: "navigate",
      url: "https://github.com/org/repo",
    });
    const seedInFlight: ToolInvocationRecord = {
      invocationId,
      executionId,
      workspaceId,
      toolName: "browser",
      toolVersion: "1",
      sideEffectSemantics: "NonIdempotent",
      argumentsJson: argsJson,
      resolvedRegions: [
        {
          resourceSpaceId: "filesystem",
          normalizedRegion: { _tag: "GitWorktree", path: "/repo" },
        },
      ],
      approvalId: null,
      intentAt: "2026-12-22T00:00:00.000Z",
      effectAdmissionState: "MayHaveStarted",
      settlement: null,
      resultRef: null,
      settledAt: null,
    };
    const { layer } = makeRuntimeFixture({
      mode: "Ask",
      seedInFlight,
      driverCalls,
      authorizeDomain: async () => ({ allowed: true }),
    });

    const observation = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const runtime = yield* ToolRuntimePort;
          return yield* runtime.invoke(
            {
              callRef: "call-browser-crash",
              invocationId,
              toolName: "browser",
              toolVersion: "1",
              argumentsJson: argsJson,
              approvalId: null,
            },
            makeContext(),
          );
        }),
        layer,
      ),
    );
    expect(observation._tag).toBe("OutcomeUnknown");
    expect(driverCalls).toEqual([]);
  });

  it("routes external browser navigations through authorizeDomain while permitting active loopback preview ports", async () => {
    const driverCalls: string[] = [];
    const checkedHosts: string[] = [];
    const { layer } = makeRuntimeFixture({
      mode: "Ask",
      driverCalls,
      authorizeDomain: async ({ url }) => {
        checkedHosts.push(url.hostname);
        return url.hostname === "github.com"
          ? { allowed: true }
          : { allowed: false, reason: "sandbox/network-denied" };
      },
    });

    const invokeBrowser = (idSuffix: string, url: string) => {
      const invocationId = parse(ToolInvocationId)(
        `tin_018f2b3c-4d5e-7abc-8def-012345678${idSuffix}`,
      );
      return Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const runtime = yield* ToolRuntimePort;
            return yield* runtime.invoke(
              {
                callRef: `call-browser-${idSuffix}`,
                invocationId,
                toolName: "browser",
                toolVersion: "1",
                argumentsJson: JSON.stringify({ action: "navigate", url }),
                approvalId: null,
              },
              makeContext(),
            );
          }),
          layer,
        ),
      );
    };

    const blocked = await invokeBrowser("443", "https://unlisted.example.com/");
    expect(blocked._tag).toBe("ExpectedFailure");
    if (blocked._tag === "ExpectedFailure") {
      expect(blocked.observation.text).toContain("browser/url-blocked");
      expect(blocked.observation.text).toContain("sandbox/network-denied");
    }

    const allowed = await invokeBrowser("444", "https://github.com/org/repo");
    expect(allowed._tag).toBe("Success");

    const preview = await invokeBrowser("445", "http://127.0.0.1:4173/app");
    expect(preview._tag).toBe("Success");

    expect(checkedHosts).toEqual(["unlisted.example.com", "github.com"]);
    expect(driverCalls).toEqual([
      "navigate:https://github.com/org/repo",
      "navigate:http://127.0.0.1:4173/app",
    ]);
  });
});
