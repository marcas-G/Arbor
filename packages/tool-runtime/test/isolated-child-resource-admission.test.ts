import {
  Actor,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  ToolInvocationId,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  type CanonicalToolObservation,
  type ResourceAdmissionService,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolIntent,
  type TransactionPortService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  effectiveWorkspaceBoundaryAddresses,
  resolveInvocationResources,
} from "../src/runtime/resources.js";
import type { ToolExecutor } from "../src/runtime/types.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000a001");
const childWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-00000000a002",
);
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-00000000a003",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-00000000a004");
const invocationId = parse(ToolInvocationId)(
  "tin_01950000-0000-7000-8000-00000000a005",
);
const principal = parse(Principal)("agent:child-worker");

describe("Isolated child workspace runtime resource admission (P0-1)", () => {
  it("resolves tool targets and boundary to isolationRoot even when persisted resourceBoundary still contains legacy GitWorktree '.'", async () => {
    const isolatedTreePath = "/data/arbor/workspaces/ws_child/tree";
    const legacyIsolatedChild: Workspace = {
      workspaceId: childWorkspaceId,
      projectId,
      parentWorkspaceId: parse(WorkspaceId)(
        "ws_01950000-0000-7000-8000-00000000a000",
      ),
      name: "child-legacy-row",
      responsibilityDefinition: {
        purpose: "Child feature",
        ownedResponsibilities: ["feature"],
        obligations: [],
        includes: ["src/**"],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(1),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
        addresses: [{ _tag: "GitWorktree", path: "." }],
      },
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: isolatedTreePath,
        branchName: "arbor/ws_child",
        baseCommitSha: "a".repeat(40),
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: childWorkspaceId,
      },
      primarySessionId: sessionId,
      currentWorkId: null,
      workspacePolicy: {} as never,
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(1),
      lifecycle: "Active",
    };

    expect(effectiveWorkspaceBoundaryAddresses(legacyIsolatedChild)).toEqual([
      { _tag: "FileTree", path: isolatedTreePath },
    ]);

    const resolvedBatches: Array<ReadonlyArray<unknown>> = [];
    const admittedInputs: Array<{
      readonly regions: ReadonlyArray<unknown>;
      readonly resolvedBoundaryRegions: ReadonlyArray<unknown>;
    }> = [];

    const tx: TransactionPortService = {
      transact: (eff) =>
        Effect.provideService(eff, TransactionScope, {
          session: { id: "tx-isolated-admission" },
        } as never),
    };
    const admission: ResourceAdmissionService = {
      admit: (input) =>
        Effect.sync(() => {
          admittedInputs.push({
            regions: input.regions,
            resolvedBoundaryRegions: input.resolvedBoundaryRegions,
          });
          return { _tag: "Admitted" as const };
        }),
    };

    const intent: ToolIntent = {
      invocationId,
      callRef: "call_write_isolated",
      toolName: "write",
      toolVersion: "1",
      argumentsJson: JSON.stringify({
        target: { mount: "workspace", path: "src/feature.ts" },
        content: "export const ok = true;\n",
      }),
      approvalId: null,
    };
    const context: ToolExecutionContext = {
      projectId,
      workspaceId: childWorkspaceId,
      executionId,
      sessionId: parse(SessionId)("ses_01950000-0000-7000-8000-00000000a099"),
      actor: parse(Actor)("worker:test"),
      authenticatedPrincipal: principal,
      executionFence: {
        executionId,
        workerId: "worker:test",
        workerIncarnationId: "inc:test",
        fencingGeneration: 0 as never,
      },
      controlBasisDigest: "f".repeat(64),
      requestedAt: "2026-12-11T00:00:00.000Z",
    };
    const definition: ToolDefinition = {
      name: "write",
      version: "1",
      hash: "write-v1",
      description: "Write file",
      inputSchemaJson: "{}",
      resultSchemaJson: "{}",
      capabilityMetadata: ["fs:write"],
      sideEffectSemantics: "Idempotent",
      source: "Builtin",
    };
    const executor: ToolExecutor = {
      name: "write",
      write: true,
      requiresApproval: () => false,
      execute: () => Effect.die("unused"),
    };

    const resolved = await Effect.runPromise(
      resolveInvocationResources(
        intent,
        context,
        definition,
        executor,
        tx,
        Option.some({
          findById: () => Effect.succeed(Option.some(legacyIsolatedChild)),
        } as never),
        {
          resolve: (_projectId, addresses) =>
            Effect.sync(() => {
              resolvedBatches.push(addresses);
              return {
                observedEnvironmentRevision: "env-1",
                regions: addresses.map((addr) => ({
                  resourceSpaceId: "filesystem",
                  normalizedRegion: addr,
                })),
              };
            }),
        },
        Option.none(),
        admission,
        false,
        false,
        undefined,
        false,
        () =>
          Effect.die(
            "should not deny",
          ) as Effect.Effect<CanonicalToolObservation>,
        () =>
          Effect.die(
            "should not stale",
          ) as Effect.Effect<CanonicalToolObservation>,
      ),
    );

    expect(resolved._tag).toBe("Ready");
    if (resolved._tag !== "Ready") return;
    expect(resolved.address).toEqual({
      _tag: "FileTree",
      path: isolatedTreePath,
    });
    expect(resolvedBatches).toEqual([
      [{ _tag: "FileTree", path: `${isolatedTreePath}/src/feature.ts` }],
      [{ _tag: "FileTree", path: isolatedTreePath }],
    ]);

    const admitResult = await Effect.runPromise(
      resolved.checkCapturedSnapshotAndAdmit(),
    );
    expect(admitResult).toEqual({ _tag: "Admitted" });
    expect(admittedInputs).toHaveLength(1);
    expect(admittedInputs[0]?.regions).toEqual([
      {
        resourceSpaceId: "filesystem",
        normalizedRegion: {
          _tag: "FileTree",
          path: `${isolatedTreePath}/src/feature.ts`,
        },
      },
    ]);
    expect(admittedInputs[0]?.resolvedBoundaryRegions).toEqual([
      {
        resourceSpaceId: "filesystem",
        normalizedRegion: { _tag: "FileTree", path: isolatedTreePath },
      },
    ]);
  });
});
