import {
  CommandId,
  type Execution,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  sandboxEnforcementRuleSetV2ForProvider,
  type Workspace,
  WorkspaceId,
  type WorkspaceSandboxAuthorization,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  type CurrentSandboxAuthoritySnapshotV2Result,
  sha256Hex,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import { allocateWorkspaceSandboxHandler } from "../src/runtime/control-actions/workspace.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const parentId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c1");
const childId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c2");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const now = "2026-12-03T12:00:00.000Z";

const makeHostSnapshot = (): CurrentSandboxAuthoritySnapshotV2Result => {
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
  if (ruleSet === undefined) throw new Error("Linux rule set missing");
  return {
    _tag: "Available",
    currentHost: { osFamily: "Linux", osBuild: "linux" },
    snapshot: {
      bundleDigest: "a".repeat(64),
      bundle: {
        bundleRevision: 1,
        operatorConfigRevision: 1,
        operatorConfigDigest: "b".repeat(64),
        providerRegistryRevision: 1,
        providerRegistryDigest: "c".repeat(64),
        providerRegistry: {
          entries: [
            {
              status: "Supported",
              providerId: "linux-bwrap",
              providerVersion: "1",
              capabilityRevision: 1,
              osFamily: "Linux",
              osBuild: "linux",
              qualificationEvidenceRef: `blob:sha256:${"d".repeat(64)}`,
              tuple: {
                profile: "WorkspaceWrite",
                networkMode: "Enabled",
                networkPolicyCodecVersion: 1,
                enforcementRuleSetDigest: sha256Hex(
                  encodeSandboxEnforcementRuleSetV2(ruleSet),
                ),
              },
            },
          ],
        },
      },
    },
  } as unknown as CurrentSandboxAuthoritySnapshotV2Result;
};

describe("allocateWorkspaceSandboxHandler host tuple guard", () => {
  const parentWs = {
    projectId,
    workspaceId: parentId,
    name: "root-ws",
    parentWorkspaceId: null,
    lifecycle: "Active",
    revision: parse(Revision)(1),
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    workspacePolicyRevision: parse(Revision)(0),
    responsibilityBinding: responsibilityBound(parentId),
  } as unknown as Workspace;

  const childWs = {
    ...parentWs,
    workspaceId: childId,
    name: "child-ws",
    parentWorkspaceId: parentId,
    responsibilityBinding: responsibilityBound(childId),
  } as unknown as Workspace;

  const parentAuth: WorkspaceSandboxAuthorization = {
    version: 1,
    projectId,
    workspaceId: parentId,
    authorizationRevision: 1,
    commandId: parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789c1"),
    actorPrincipal: parse(Principal)("user:local"),
    recordedAt: now,
    state: "Granted",
    origin: { kind: "Human", principal: parse(Principal)("user:local") },
    resourceBoundaryRevision: 0,
    workspacePolicyRevision: 0,
    profile: "WorkspaceWrite",
    providerId: "linux-bwrap",
    networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
    expiresAt: null,
  };

  const execution = {
    projectId,
    workspaceId: parentId,
    executionId,
    sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789c1"),
    admittedAt: now,
    binding: workspaceEpisodeExecution(parentId, {
      _tag: "InboxEpisode",
      entryKey: "msg:1",
      inputKind: "Message",
    }),
    stopRequestedAt: null,
    state: { status: "Active", settlement: null },
  } as unknown as Execution;

  const makeHandler = (executeFn: ReturnType<typeof vi.fn>) =>
    allocateWorkspaceSandboxHandler({
      gateway: { execute: executeFn } as never,
      commandHandlerRegistry: {
        require: () => ({ commandType: "AuthorizeWorkspaceSandbox" }) as never,
      } as never,
      commandReceipts: { findResolution: () => Effect.succeed(Option.none()) },
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === childId
              ? Option.some(childWs)
              : id === parentId
                ? Option.some(parentWs)
                : Option.none(),
          ),
      } as never,
      authorizations: {
        findCurrent: (_p: ProjectId, wsId: WorkspaceId) =>
          Effect.succeed(
            wsId === parentId ? Option.some(parentAuth) : Option.none(),
          ),
      } as never,
      placement: {
        resolveChildRef: () =>
          Effect.succeed(
            Option.some({
              targetWorkspaceId: childId,
              targetName: "child-ws",
              matchKind: "id" as const,
            }),
          ),
      } as never,
      currentAuthoritySnapshot: {
        loadCurrentVerifiedV2: () => Effect.succeed(makeHostSnapshot()),
      },
      clock: { now: () => Effect.succeed(now) },
      tx: {
        transact: (eff: Effect.Effect<unknown, unknown, TransactionScope>) =>
          Effect.provideService(eff, TransactionScope, {} as never),
      } as never,
    });

  it("rejects unqualified (WorkspaceWrite, network=Disabled) tuple before gateway.execute", async () => {
    const executeSpy = vi.fn();
    const handler = makeHandler(executeSpy);
    const result = await Effect.runPromise(
      Effect.result(
        handler.handle({
          action: {
            _tag: "AllocateWorkspaceSandbox",
            targetWorkspaceRef: childId,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
            expiresAt: null,
          },
          invocation: {
            toolName: "allocate_workspace_sandbox",
            providerTurnId: providerTurnInferenceId(executionId, 1),
            outputPosition: 0,
          } as never,
          execution,
          context: {
            _tag: "ExecutionOrigin",
            executionId,
            principal: parse(Principal)(`workspace:${parentId}`),
            generation: 0,
          } as never,
          logicalActionId: "act_1",
        } as never),
      ),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(JSON.stringify(result.failure)).toContain(
        "W2W:AuthorityBindingFailed",
      );
      expect(JSON.stringify(result.failure)).toContain(
        "WorkspaceWrite×network=Enabled",
      );
    }
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("commits host-supported (WorkspaceWrite, network=Enabled) tuple via gateway", async () => {
    const executeSpy = vi.fn().mockImplementation(() =>
      Effect.succeed({
        resolution: {
          _tag: "Committed",
          result: { authorization: { authorizationRevision: 2 } },
        },
      }),
    );
    const handler = makeHandler(executeSpy);
    const result = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "AllocateWorkspaceSandbox",
          targetWorkspaceRef: childId,
          profile: "WorkspaceWrite",
          networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
          expiresAt: null,
        },
        invocation: {
          toolName: "allocate_workspace_sandbox",
          providerTurnId: providerTurnInferenceId(executionId, 1),
          outputPosition: 0,
        } as never,
        execution,
        context: {
          _tag: "ExecutionOrigin",
          executionId,
          principal: parse(Principal)(`workspace:${parentId}`),
          generation: 0,
        } as never,
        logicalActionId: "act_2",
      } as never),
    );
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(result._tag).toBe("Observation");
  });
});
