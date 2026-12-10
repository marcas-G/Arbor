import {
  Actor,
  CommandId,
  ContextEpochNumber,
  makeWorkspacePolicy,
  parse,
  type ResourceAddress,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  type SessionId,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
} from "@arbor/domain";
import {
  OwnershipWriteService,
  ResourceOwnershipRepository,
  SessionRepository,
  TransactionPort,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { runMigrations, V35_MIGRATIONS } from "../../src/index.js";
import {
  boundary,
  childSessionId,
  childWorkspaceId,
  claim,
  competingSessionId,
  competingWorkspaceId,
  definition,
  FakeEnvironment,
  makeApp,
  projectId,
  runInApp,
  seed,
  workspaceId,
} from "./support.js";

const FOUR_ADDRESSES: ReadonlyArray<ResourceAddress> = [
  { _tag: "FileTree", path: "/repo/packages/a" },
  { _tag: "FileTree", path: "/repo/packages/b" },
  { _tag: "FileTree", path: "/repo/packages/c" },
  { _tag: "FileTree", path: "/repo/packages/d" },
];

const worktreeIsolation = (worktreePath: string): WorkspaceIsolationRoot => ({
  _tag: "IsolatedGitWorktree",
  worktreePath,
  branchName: `arbor/${worktreePath.split("/").pop() ?? "child"}`,
  baseCommitSha: "0".repeat(40),
});

const seedParentWithClaim = Effect.gen(function* () {
  const tx = yield* TransactionPort;
  const workspaces = yield* WorkspaceRepository;
  const ownership = yield* ResourceOwnershipRepository;
  const parentBoundaryRevision = parse(ResourceBoundaryRevision)(1);
  yield* tx.transact(
    Effect.gen(function* () {
      yield* workspaces.updateResourceBoundaryIfRevision(
        workspaceId,
        parse(Revision)(0),
        { ...boundary, addresses: [{ _tag: "FileTree", path: "/repo" }] },
        parentBoundaryRevision,
        parse(Revision)(1),
      );
      yield* ownership.insertClaim({
        ...claim("parent-claim", "/repo"),
        resourceBoundaryRevision: parentBoundaryRevision,
        claimRevision: 0,
        exclusions: [],
      });
    }),
  );
});

const seedChildWithDelegation = (options: {
  readonly id: WorkspaceId;
  readonly sessionId: SessionId;
  readonly name: string;
  readonly isolationRoot?: WorkspaceIsolationRoot;
  readonly addresses: ReadonlyArray<ResourceAddress>;
  readonly proposalId: string;
  readonly expectedParentWorkspaceRevision?: number;
  readonly expectedParentBoundaryRevision?: number;
  readonly expectedParentOwnershipRevision?: number;
}) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    const activations = yield* WorkspaceResourceActivationStore;
    const childBoundaryRevision = parse(ResourceBoundaryRevision)(1);
    const delegationSourceId = `formation:${options.proposalId}:1`;
    yield* tx.transact(
      Effect.gen(function* () {
        yield* workspaces.create({
          workspaceId: options.id,
          projectId,
          parentWorkspaceId: workspaceId,
          name: options.name,
          responsibilityDefinition: definition,
          responsibilityRevision: parse(ResponsibilityRevision)(0),
          resourceBoundary: {
            ...boundary,
            addresses: [...options.addresses],
          },
          resourceBoundaryRevision: childBoundaryRevision,
          ...(options.isolationRoot === undefined
            ? {}
            : { isolationRoot: options.isolationRoot }),
          agentBinding: responsibilityBound(options.id),
          primarySessionId: options.sessionId,
          currentWorkId: null,
          workspacePolicy: makeWorkspacePolicy(),
          workspacePolicyRevision: parse(Revision)(0),
          revision: parse(Revision)(0),
          lifecycle: "Active",
        });
        yield* sessions.create({
          sessionId: options.sessionId,
          binding: { _tag: "WorkspacePrimary", workspaceId: options.id },
          contextEpoch: parse(ContextEpochNumber)(0),
          entries: [],
          checkpoints: [],
          providerContinuation: { state: null },
          modelContinuation: null,
        });
        yield* activations.insertPending({
          projectId,
          workspaceId: options.id,
          resourceBoundaryRevision: childBoundaryRevision,
          status: "Pending",
          createdAt: "t0",
          updatedAt: "t0",
          activatedAt: null,
          delegation: {
            delegationSourceId,
            formationProposalId: options.proposalId,
            formationProposalRevision: 1,
            addresses: [...options.addresses],
            approvedBy: parse(Actor)("user:gaolei"),
            causedByCommandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789ac",
            ),
            parentWorkspaceId: workspaceId,
            expectedParentWorkspaceRevision: parse(Revision)(
              options.expectedParentWorkspaceRevision ?? 1,
            ),
            expectedChildWorkspaceRevision: parse(Revision)(0),
            expectedParentBoundaryRevision: parse(ResourceBoundaryRevision)(
              options.expectedParentBoundaryRevision ?? 1,
            ),
            expectedParentOwnershipRevision:
              options.expectedParentOwnershipRevision ?? 0,
            expectedChildOwnershipRevision: 0,
          },
        });
      }),
    );
    return delegationSourceId;
  });

describe("isolated child delegated ownership", () => {
  it("activates a multi-address delegation on an IsolatedGitWorktree child without mutating parent", async () => {
    const app = makeApp(FakeEnvironment);
    const worktreePath = "/arbor-data/worktrees/child-1";
    const result = await runInApp(
      Effect.gen(function* () {
        yield* runMigrations(V35_MIGRATIONS);
        yield* seed;
        yield* seedParentWithClaim;
        const delegationSourceId = yield* seedChildWithDelegation({
          id: childWorkspaceId,
          sessionId: childSessionId,
          name: "isolated-child-1",
          isolationRoot: worktreeIsolation(worktreePath),
          addresses: FOUR_ADDRESSES,
          proposalId: "proposal-iso-1",
        });

        const ownershipWrite = yield* OwnershipWriteService;
        const activated = yield* ownershipWrite.activateDelegatedOwnership({
          projectId,
          childWorkspaceId,
          childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          delegationSourceId,
        });

        const repository = yield* ResourceOwnershipRepository;
        const activations = yield* WorkspaceResourceActivationStore;
        const tx = yield* TransactionPort;
        const sql = yield* SqlClient;
        const parentClaims = yield* tx.transact(
          repository.listActiveByWorkspace(workspaceId),
        );
        const childClaims = yield* tx.transact(
          repository.listActiveByWorkspace(childWorkspaceId),
        );
        const intent = yield* tx.transact(
          activations.find(
            projectId,
            childWorkspaceId,
            parse(ResourceBoundaryRevision)(1),
          ),
        );
        const events = yield* sql.unsafe<{ event_type: string }>(
          `SELECT event_type
             FROM domain_events
            WHERE event_type IN ('ResourceOwnershipChanged',
                                 'WorkspaceResourceActivationChanged')
            ORDER BY sequence`,
        );
        return { activated, parentClaims, childClaims, intent, events };
      }),
      app,
    );

    expect(result.activated._tag).toBe("Activated");
    expect(result.childClaims).toHaveLength(1);
    expect(result.childClaims[0]).toMatchObject({
      workspaceId: childWorkspaceId,
      delegatingWorkspaceId: workspaceId,
      delegationSourceId: "formation:proposal-iso-1:1",
      claimRevision: 1,
      sourceAddressSnapshot: { _tag: "FileTree", path: worktreePath },
      region: {
        resourceSpaceId: "filesystem",
        normalizedRegion: { _tag: "FileTree", path: worktreePath },
      },
    });
    expect(result.parentClaims).toHaveLength(1);
    expect(result.parentClaims[0]?.claimRevision).toBe(0);
    expect(result.parentClaims[0]?.exclusions).toEqual([]);
    expect(Option.isSome(result.intent) && result.intent.value.status).toBe(
      "Active",
    );
    expect(result.events.map((e) => e.event_type)).toEqual([
      "ResourceOwnershipChanged",
      "WorkspaceResourceActivationChanged",
    ]);
  });

  it("activates two concurrent IsolatedGitWorktree children with stale parent expectations without conflict", async () => {
    const app = makeApp(FakeEnvironment);
    const worktreePathA = "/arbor-data/worktrees/child-a";
    const worktreePathB = "/arbor-data/worktrees/child-b";
    const result = await runInApp(
      Effect.gen(function* () {
        yield* runMigrations(V35_MIGRATIONS);
        yield* seed;
        yield* seedParentWithClaim;

        const sourceA = yield* seedChildWithDelegation({
          id: childWorkspaceId,
          sessionId: childSessionId,
          name: "isolated-child-a",
          isolationRoot: worktreeIsolation(worktreePathA),
          addresses: FOUR_ADDRESSES,
          proposalId: "proposal-iso-a",
          expectedParentWorkspaceRevision: 1,
          expectedParentOwnershipRevision: 0,
        });
        const sourceB = yield* seedChildWithDelegation({
          id: competingWorkspaceId,
          sessionId: competingSessionId,
          name: "isolated-child-b",
          isolationRoot: worktreeIsolation(worktreePathB),
          addresses: FOUR_ADDRESSES,
          proposalId: "proposal-iso-b",
          // Deliberately stale parent workspace revision to simulate parent drift
          // between concurrent child approvals.
          expectedParentWorkspaceRevision: 99,
          expectedParentBoundaryRevision: 99,
          expectedParentOwnershipRevision: 0,
        });

        const ownershipWrite = yield* OwnershipWriteService;
        const activatedA = yield* ownershipWrite.activateDelegatedOwnership({
          projectId,
          childWorkspaceId,
          childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          delegationSourceId: sourceA,
        });
        const activatedB = yield* ownershipWrite.activateDelegatedOwnership({
          projectId,
          childWorkspaceId: competingWorkspaceId,
          childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          delegationSourceId: sourceB,
        });

        const repository = yield* ResourceOwnershipRepository;
        const tx = yield* TransactionPort;
        const parentClaims = yield* tx.transact(
          repository.listActiveByWorkspace(workspaceId),
        );
        const childAClaims = yield* tx.transact(
          repository.listActiveByWorkspace(childWorkspaceId),
        );
        const childBClaims = yield* tx.transact(
          repository.listActiveByWorkspace(competingWorkspaceId),
        );
        return {
          activatedA,
          activatedB,
          parentClaims,
          childAClaims,
          childBClaims,
        };
      }),
      app,
    );

    expect(result.activatedA._tag).toBe("Activated");
    expect(result.activatedB._tag).toBe("Activated");
    expect(result.parentClaims).toHaveLength(1);
    expect(result.parentClaims[0]?.claimRevision).toBe(0);
    expect(result.parentClaims[0]?.exclusions).toEqual([]);
    expect(result.childAClaims).toHaveLength(1);
    expect(result.childAClaims[0]?.sourceAddressSnapshot).toEqual({
      _tag: "FileTree",
      path: worktreePathA,
    });
    expect(result.childBClaims).toHaveLength(1);
    expect(result.childBClaims[0]?.sourceAddressSnapshot).toEqual({
      _tag: "FileTree",
      path: worktreePathB,
    });
  });

  it("replays AlreadyActive idempotently for an isolated child", async () => {
    const app = makeApp(FakeEnvironment);
    const worktreePath = "/arbor-data/worktrees/child-replay";
    const result = await runInApp(
      Effect.gen(function* () {
        yield* runMigrations(V35_MIGRATIONS);
        yield* seed;
        yield* seedParentWithClaim;
        const delegationSourceId = yield* seedChildWithDelegation({
          id: childWorkspaceId,
          sessionId: childSessionId,
          name: "isolated-child-replay",
          isolationRoot: worktreeIsolation(worktreePath),
          addresses: FOUR_ADDRESSES,
          proposalId: "proposal-iso-replay",
        });

        const ownershipWrite = yield* OwnershipWriteService;
        const first = yield* ownershipWrite.activateDelegatedOwnership({
          projectId,
          childWorkspaceId,
          childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          delegationSourceId,
        });
        const second = yield* ownershipWrite.activateDelegatedOwnership({
          projectId,
          childWorkspaceId,
          childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          delegationSourceId,
        });
        return { first, second };
      }),
      app,
    );

    expect(result.first._tag).toBe("Activated");
    expect(result.second._tag).toBe("AlreadyActive");
    expect(result.second.childClaim.claimId).toBe(
      result.first.childClaim.claimId,
    );
    expect(result.second.parentClaim.claimId).toBe(
      result.first.parentClaim.claimId,
    );
  });

  it("reclaims an isolated child delegated claim without mutating parent or requiring a parent exclusion", async () => {
    const app = makeApp(FakeEnvironment);
    const worktreePath = "/arbor-data/worktrees/child-reclaim";
    const result = await runInApp(
      Effect.gen(function* () {
        yield* runMigrations(V35_MIGRATIONS);
        yield* seed;
        yield* seedParentWithClaim;
        const delegationSourceId = yield* seedChildWithDelegation({
          id: childWorkspaceId,
          sessionId: childSessionId,
          name: "isolated-child-reclaim",
          isolationRoot: worktreeIsolation(worktreePath),
          addresses: FOUR_ADDRESSES,
          proposalId: "proposal-iso-reclaim",
        });

        const ownershipWrite = yield* OwnershipWriteService;
        yield* ownershipWrite.activateDelegatedOwnership({
          projectId,
          childWorkspaceId,
          childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          delegationSourceId,
        });

        const reclaimed = yield* ownershipWrite.reclaimDelegatedOwnership({
          projectId,
          childWorkspaceId,
          delegationSourceId,
          expectedParentWorkspaceRevision: 1,
          expectedChildWorkspaceRevision: 0,
          expectedParentBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          expectedChildBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          expectedParentClaimRevision: 0,
          expectedChildClaimRevision: 1,
          actor: parse(Actor)("user:gaolei"),
          causedByCommandId: parse(CommandId)(
            "cmd_018f2b3c-4d5e-7abc-8def-0123456789ad",
          ),
          retireChild: true,
          quiescence: {
            noUnresolvedEffects: true,
            noActiveExecution: true,
            noOpenWork: true,
            noActiveChildren: true,
            noUnresolvedIncomingDependencies: true,
          },
        });

        const repository = yield* ResourceOwnershipRepository;
        const tx = yield* TransactionPort;
        const parentClaims = yield* tx.transact(
          repository.listActiveByWorkspace(workspaceId),
        );
        const childClaims = yield* tx.transact(
          repository.listActiveByWorkspace(childWorkspaceId),
        );
        return { reclaimed, parentClaims, childClaims };
      }),
      app,
    );

    expect(result.reclaimed._tag).toBe("Reclaimed");
    expect(result.reclaimed.childRetired).toBe(true);
    expect(result.reclaimed.childClaim.releasedAt).not.toBeNull();
    expect(result.reclaimed.childClaim.claimRevision).toBe(2);
    expect(result.childClaims).toHaveLength(0);
    expect(result.parentClaims).toHaveLength(1);
    expect(result.parentClaims[0]?.claimRevision).toBe(0);
    expect(result.parentClaims[0]?.exclusions).toEqual([]);
  });

  it("still enforces single-address delegation for legacy non-isolated children", async () => {
    const app = makeApp(FakeEnvironment);
    const error = await runInApp(
      Effect.gen(function* () {
        yield* runMigrations(V35_MIGRATIONS);
        yield* seed;
        yield* seedParentWithClaim;
        const delegationSourceId = yield* seedChildWithDelegation({
          id: childWorkspaceId,
          sessionId: childSessionId,
          name: "legacy-child",
          addresses: FOUR_ADDRESSES,
          proposalId: "proposal-legacy-multi",
        });

        const ownershipWrite = yield* OwnershipWriteService;
        return yield* Effect.flip(
          ownershipWrite.activateDelegatedOwnership({
            projectId,
            childWorkspaceId,
            childResourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
            delegationSourceId,
          }),
        );
      }),
      app,
    );

    expect(error).toEqual({ _tag: "WorkspaceRepositoryRevisionConflict" });
  });
});
