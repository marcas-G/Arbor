import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthorityResolverPort } from "@arbor/application";
import {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  SessionId,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  BlobStorePort,
  Clock,
  CurrentSandboxAuthoritySnapshotPort,
  EnvironmentResolverPort,
  ExecutableApprovalStore,
  ExecutionRepository,
  PermissionGrantRepository,
  ResourceOwnershipRepository,
  SandboxPolicyCandidateBoundaryReadPort,
  SandboxPolicyDecisionStore,
  sha256Hex,
  ToolCatalogPort,
  ToolInvocationStore,
  ToolRuntimePort,
  TransactionPort,
  TransactionScope,
  VerificationRepository,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorktreeStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExecutableToolHandler,
  ExecutableToolHandlerLive,
} from "../src/runtime/executable-tool-handler.js";
import { resolveVerificationRuntimeDirectory } from "../src/sandbox/verification-runtime-directory.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("independent verification handler closure", () => {
  it("resolves verificationRuntimeDirectory inside user data dir and never tmpdir()", () => {
    vi.stubEnv("ARBOR_VERIFICATION_RUNTIME_DIR", "");
    vi.stubEnv("ARBOR_DATA_DIR", "/var/lib/arbor-user-data");
    expect(resolveVerificationRuntimeDirectory()).toBe(
      "/var/lib/arbor-user-data/verification-runs",
    );

    vi.stubEnv("ARBOR_DATA_DIR", "");
    vi.stubEnv("XDG_DATA_HOME", "/home/alice/.local/share");
    expect(resolveVerificationRuntimeDirectory()).toBe(
      "/home/alice/.local/share/Arbor/verification-runs",
    );
  });

  it("persists an IndependentVerificationPreparationFailure audit blob and propagates failure instead of returning SandboxPolicyRequiredInterruption", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "arbor-verifier-data-"));
    tempDirs.push(dataDir);
    const uuid = "00000000-0000-7000-8000-000000000099";
    const projectId = parse(ProjectId)(`prj_${uuid}`);
    const workspaceId = parse(WorkspaceId)(`ws_${uuid}`);
    const executionId = parse(ExecutionId)(`exe_${uuid}`);
    const sessionId = parse(SessionId)(`ses_${uuid}`);
    const workId = parse(WorkId)(`wrk_${uuid}`);
    const verificationId = parse(VerificationId)(`ver_${uuid}`);
    const now = "2026-11-29T08:00:00.000Z";
    const storedBlobs: Array<string> = [];

    const execution = {
      projectId,
      workspaceId,
      executionId,
      sessionId,
      admittedAt: now,
      stopRequestedAt: null,
      binding: {
        _tag: "ExecutionBoundAgentBinding" as const,
        parentExecutionId: null,
        mission: "independent verifier",
      },
      state: { status: "Active" as const, settlement: null },
    };

    const verification = {
      verificationId,
      workId,
      ownerWorkspaceId: workspaceId,
      targetWorkRevision: parse(WorkRevision)(1),
      missionSnapshot: {
        goal: "verify",
        criteria: [{ criterionId: "c1", requirement: "ok", required: true }],
        riskRequirements: [],
      },
      criteriaResults: null,
      snapshotStatus: "Pending" as const,
      targetDeliverables: [],
      targetArtifactVersions: [],
      targetEnvironmentRevision: null,
      environmentSnapshotRef: null,
      evidenceRefs: [],
      verificationExecutionIds: [executionId],
      summaryRef: null,
      state: { status: "Open" as const },
    };

    const mockToolRuntime = Layer.succeed(ToolRuntimePort, {
      invoke: (_intent, context) =>
        Effect.gen(function* () {
          if (context.resolveSandboxProcessPolicy === undefined) {
            return yield* Effect.die("expected resolveSandboxProcessPolicy");
          }
          // Simulate ToolRuntime.runtime.ts line 205's Effect.catch behavior on typed errors:
          const resolved = yield* context
            .resolveSandboxProcessPolicy({ now })
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          // If resolveSandboxProcessPolicy silently returned undefined or typed error
          // swallowed by runtime.ts, this returns SandboxPolicyRequiredInterruption!
          expect(resolved).toBeDefined();
          return { _tag: "SandboxPolicyRequiredInterruption" as const };
        }),
    });

    const layer = Layer.provide(
      ExecutableToolHandlerLive(
        { authenticatedHumans: [], directParentOf: [] },
        undefined,
        undefined,
        join(dataDir, "verification-runs"),
      ),
      Layer.mergeAll(
        mockToolRuntime,
        Layer.succeed(Clock, { now: () => Effect.succeed(now) } as never),
        Layer.succeed(ToolCatalogPort, {
          visibleRefs: () =>
            Effect.succeed([{ name: "shell", version: "1", hash: "shell-v1" }]),
          resolveForModel: () => Effect.die("unused"),
        } as never),
        Layer.succeed(ToolInvocationStore, {
          findById: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(ExecutableApprovalStore, {} as never),
        Layer.succeed(TransactionPort, {
          transact: (body: Effect.Effect<unknown, unknown, TransactionScope>) =>
            Effect.provideService(body, TransactionScope, {
              session: { id: "tx" },
            } as never),
        } as never),
        Layer.succeed(AuthorityResolverPort, {} as never),
        Layer.succeed(PermissionGrantRepository, {} as never),
        Layer.succeed(WorkspaceRepository, {
          findById: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(SandboxPolicyDecisionStore, {} as never),
        Layer.succeed(ExecutionRepository, {
          findById: () => Effect.succeed(Option.some(execution)),
        } as never),
        Layer.succeed(ResourceOwnershipRepository, {} as never),
        Layer.succeed(WorktreeStore, {} as never),
        Layer.succeed(EnvironmentResolverPort, {} as never),
        Layer.succeed(WorkRepository, {
          findById: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(VerificationRepository, {
          findByExecutionId: () => Effect.succeed(Option.some(verification)),
        } as never),
        Layer.succeed(BlobStorePort, {
          put: (bytes: Uint8Array) =>
            Effect.sync(() => {
              const text = new TextDecoder().decode(bytes);
              storedBlobs.push(text);
              return sha256Hex(text);
            }),
          get: () => Effect.die("unused"),
        } as never),
        Layer.succeed(CurrentSandboxAuthoritySnapshotPort, {
          loadCurrentVerifiedV2: () =>
            Effect.succeed({ _tag: "Unavailable", reason: "Missing" }),
        } as never),
        Layer.succeed(SandboxPolicyCandidateBoundaryReadPort, {} as never),
        Layer.succeed(WorkspaceSandboxAuthorizationStore, {} as never),
      ),
    );

    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.gen(function* () {
          const handler = yield* ExecutableToolHandler;
          return yield* handler.handle({
            invocation: {
              providerTurnId: providerTurnInferenceId(executionId, 0),
              outputPosition: 0,
              callRef: "call_verify_1",
              toolName: "shell",
              argumentsJson: '{"command":"pnpm test"}',
            },
            execution: execution as never,
            context: {
              _tag: "ExecutionOrigin",
              principal: parse(Principal)(`agent:${executionId}`),
              executionId,
              workerId: "worker:1",
              workerIncarnationId: "inc:1",
              fencingGeneration: 0,
            } as never,
            controlBasis: {
              commandId: parse(CommandId)(`cmd_${uuid}`),
            } as never,
          });
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const reasons = exit.cause.reasons;
      expect(
        reasons.some(
          (r) =>
            r._tag === "Fail" &&
            typeof r.error === "object" &&
            r.error !== null &&
            (r.error as { _tag?: string })._tag ===
              "AgentActionOperationalFailure" &&
            (r.error as { operation?: string }).operation ===
              "ToolRuntime.SandboxPreparation",
        ),
      ).toBe(true);
    }
    expect(storedBlobs.length).toBe(1);
    expect(JSON.parse(storedBlobs[0] as string)).toMatchObject({
      version: 1,
      kind: "IndependentVerificationPreparationFailure",
      executionId,
      failureCode: "HostUnavailable",
      recordedAt: now,
    });
  });
});
