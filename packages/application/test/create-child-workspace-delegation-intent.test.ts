import {
  Actor,
  CommandId,
  ContextEpochNumber,
  FormationProposalId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  type Workspace,
  WorkspaceId,
  type WorkspaceSandboxAuthorization,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { makeCreateChildWorkspaceHandler } from "../src/commands/create-child-workspace.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a2",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a2");
const actor = parse(Actor)("user:formation-test");
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a2");
const address = { _tag: "FileTree" as const, path: "src/child" };

describe("CreateChildWorkspace delegated activation intent", () => {
  it.effect(
    "persists exact decision provenance and frozen revisions with the Child",
    () =>
      Effect.gen(function* () {
        const inserted: unknown[] = [];
        const handler = makeCreateChildWorkspaceHandler({
          workspaces: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  projectId,
                  lifecycle: "Active",
                  revision: parse(Revision)(7),
                  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(9),
                } as unknown as Workspace),
              ),
            create: () => Effect.void,
          } as never,
          sessions: { create: () => Effect.void } as never,
          activations: {
            insertPending: (intent: unknown) => {
              inserted.push(intent);
              return Effect.void;
            },
          } as never,
        });
        const approval = {
          delegationSourceId:
            "formation:fpr_018f2b3c-4d5e-7abc-8def-0123456789a1:3",
          formationProposalId: parse(FormationProposalId)(
            "fpr_018f2b3c-4d5e-7abc-8def-0123456789a1",
          ),
          formationProposalRevision: 3,
          addresses: [address],
          approvedBy: actor,
          causedByCommandId: parse(CommandId)(
            "cmd_018f2b3c-4d5e-7abc-8def-0123456789a3",
          ),
          parentWorkspaceId,
          expectedParentWorkspaceRevision: parse(Revision)(7),
          expectedChildWorkspaceRevision: parse(Revision)(0),
          expectedParentBoundaryRevision: parse(ResourceBoundaryRevision)(9),
          expectedParentOwnershipRevision: 13,
          expectedChildOwnershipRevision: 0,
        };
        const result = yield* Effect.provideService(
          handler.execute(
            {
              commandType: "CreateChildWorkspace",
              commandId,
              projectId,
              actor,
              issuedAt: "2026-10-26T00:00:00.000Z",
              payload: {
                parentWorkspaceId,
                workspaceId: childWorkspaceId,
                primarySession: {
                  sessionId,
                  contextEpoch: parse(ContextEpochNumber)(0),
                },
                name: "child",
                responsibilityDefinition: {
                  purpose: "bounded responsibility",
                  ownedResponsibilities: [],
                  obligations: [],
                  includes: [],
                  excludes: [],
                  interfaces: [],
                },
                responsibilityRevision: parse(ResponsibilityRevision)(1),
                resourceBoundary: {
                  basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
                  addresses: [address],
                },
                resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
                agentBinding: responsibilityBound(childWorkspaceId),
                workspacePolicy: makeWorkspacePolicy(),
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
                ownershipDelegationApproval: approval,
              },
            } as never,
            { _tag: "External", principal: actor as never },
          ),
          TransactionScope,
          { session: { id: "create-child-delegation-test" } },
        );
        expect(result.ok).toBe(true);
        expect(inserted).toEqual([
          {
            projectId,
            workspaceId: childWorkspaceId,
            resourceBoundaryRevision: 1,
            status: "Pending",
            createdAt: "2026-10-26T00:00:00.000Z",
            updatedAt: "2026-10-26T00:00:00.000Z",
            activatedAt: null,
            delegation: approval,
          },
        ]);
      }),
  );

  it.effect(
    "does not initialize Child capability when the current Parent authorization is revoked",
    () =>
      Effect.gen(function* () {
        const initialize = () =>
          Effect.succeed({
            _tag: "Initialized" as const,
            authorization: {} as WorkspaceSandboxAuthorization,
          });
        let initialized = false;
        const revoked: WorkspaceSandboxAuthorization = {
          version: 1,
          projectId,
          workspaceId: parentWorkspaceId,
          authorizationRevision: 2,
          commandId,
          actorPrincipal: parse(Principal)("user:formation-test"),
          recordedAt: "2026-10-26T00:00:00.000Z",
          state: "Revoked",
        };
        const handler = makeCreateChildWorkspaceHandler({
          workspaces: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  projectId,
                  parentWorkspaceId: null,
                  lifecycle: "Active",
                  revision: parse(Revision)(7),
                  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(9),
                  responsibilityRevision: parse(ResponsibilityRevision)(1),
                  workspacePolicyRevision: parse(Revision)(0),
                } as unknown as Workspace),
              ),
            create: () => Effect.void,
          } as never,
          sessions: { create: () => Effect.void } as never,
          workspaceAuthorizations: {
            findCurrent: () => Effect.succeed(Option.some(revoked)),
          } as never,
          workspaceAuthorizationInitialization: {
            initialize: () => {
              initialized = true;
              return initialize();
            },
          } as never,
          clock: { now: () => Effect.succeed("2026-10-26T00:01:00.000Z") },
        });
        const result = yield* Effect.provideService(
          handler.execute(
            {
              commandType: "CreateChildWorkspace",
              commandId,
              projectId,
              actor,
              issuedAt: "2026-10-26T00:01:00.000Z",
              payload: {
                parentWorkspaceId,
                workspaceId: childWorkspaceId,
                primarySession: {
                  sessionId,
                  contextEpoch: parse(ContextEpochNumber)(0),
                },
                name: "child",
                responsibilityDefinition: {
                  purpose: "bounded responsibility",
                  ownedResponsibilities: [],
                  obligations: [],
                  includes: [],
                  excludes: [],
                  interfaces: [],
                },
                responsibilityRevision: parse(ResponsibilityRevision)(1),
                resourceBoundary: {
                  basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
                  addresses: [address],
                },
                resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
                agentBinding: responsibilityBound(childWorkspaceId),
                workspacePolicy: makeWorkspacePolicy(),
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
              },
            } as never,
            { _tag: "External", principal: actor as never },
          ),
          TransactionScope,
          { session: { id: "create-child-revoked-parent-test" } },
        );
        expect(result.ok).toBe(true);
        if (result.ok)
          expect(result.value.result.workspaceAuthorization).toBeUndefined();
        expect(initialized).toBe(false);
      }),
  );

  it.effect(
    "binds child resourceBoundary to isolationRoot tree path even when delegation approval is present (P0-1)",
    () =>
      Effect.gen(function* () {
        let createdBoundary: unknown;
        const dataDir = "/tmp/arbor-s3-data";
        const expectedTreePath = workspaceIsolationTreePath(
          dataDir,
          childWorkspaceId,
        );
        const handler = makeCreateChildWorkspaceHandler({
          dataDir,
          workspaces: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  projectId,
                  lifecycle: "Active",
                  revision: parse(Revision)(7),
                  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(9),
                  resourceBoundary: {
                    basisResponsibilityRevision: parse(ResponsibilityRevision)(
                      0,
                    ),
                    addresses: [{ _tag: "FileTree", path: "/tmp/parent-root" }],
                  },
                } as unknown as Workspace),
              ),
            create: (ws: Workspace) => {
              createdBoundary = ws.resourceBoundary;
              return Effect.void;
            },
          } as never,
          sessions: { create: () => Effect.void } as never,
          activations: {
            insertPending: () => Effect.void,
          } as never,
          isolationMaterializer: {
            materialize: () =>
              Effect.succeed({
                _tag: "IsolatedSnapshotCopy" as const,
                copyPath: expectedTreePath,
                baseSnapshotDigest: "0".repeat(64),
              }),
          },
        });

        const declaredBoundary = {
          basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
          addresses: [{ _tag: "GitWorktree" as const, path: "." }],
        };
        const approval = {
          delegationSourceId:
            "formation:fpr_018f2b3c-4d5e-7abc-8def-0123456789a1:1",
          formationProposalId: parse(FormationProposalId)(
            "fpr_018f2b3c-4d5e-7abc-8def-0123456789a1",
          ),
          formationProposalRevision: parse(Revision)(1),
          addresses: [address],
          approvedBy: parse(Principal)("user:human"),
          causedByCommandId: commandId,
          parentWorkspaceId,
          expectedParentWorkspaceRevision: parse(Revision)(7),
          expectedChildWorkspaceRevision: parse(Revision)(0),
          expectedParentBoundaryRevision: parse(ResourceBoundaryRevision)(9),
          expectedParentOwnershipRevision: parse(Revision)(13),
          expectedChildOwnershipRevision: parse(Revision)(0),
        };

        const result = yield* Effect.provideService(
          handler.execute(
            {
              commandType: "CreateChildWorkspace",
              commandId,
              projectId,
              actor,
              issuedAt: "2026-10-26T00:02:00.000Z",
              payload: {
                parentWorkspaceId,
                workspaceId: childWorkspaceId,
                primarySession: {
                  sessionId,
                  contextEpoch: parse(ContextEpochNumber)(0),
                },
                name: "child-s3",
                responsibilityDefinition: {
                  purpose: "bounded responsibility",
                  ownedResponsibilities: [],
                  obligations: [],
                  includes: [],
                  excludes: [],
                  interfaces: [],
                },
                responsibilityRevision: parse(ResponsibilityRevision)(1),
                resourceBoundary: declaredBoundary,
                resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
                agentBinding: responsibilityBound(childWorkspaceId),
                workspacePolicy: makeWorkspacePolicy(),
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
                ownershipDelegationApproval: approval,
              },
            } as never,
            { _tag: "External", principal: actor as never },
          ),
          TransactionScope,
          { session: { id: "create-child-s3-boundary-test" } },
        );
        expect(result.ok).toBe(true);
        expect(createdBoundary).toEqual({
          basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
          addresses: [{ _tag: "FileTree", path: expectedTreePath }],
        });
      }),
  );
});
