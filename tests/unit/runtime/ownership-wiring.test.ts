import { readFileSync } from "node:fs";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  CommandStoreLive,
  DomainEventJournalLive,
  EnvironmentRevisionStoreLive,
  IdGeneratorLive,
  layer,
  OwnershipWriteServiceLive,
  ResourceOwnershipRepositoryLive,
  runMigrations,
  SessionRepositoryLive,
  TransactionPortLive,
  V11_MIGRATIONS,
  WorkspaceRepositoryLive,
  WorkspaceResourceActivationStoreLive,
} from "../../../adapters/persistence-sqlite/src/index.js";
import {
  type CreateChildWorkspacePayload,
  makeCreateChildWorkspaceHandler,
} from "../../../packages/application/src/commands/create-child-workspace.js";
import {
  type CreateWorktreePayload,
  makeCreateWorktreeHandler,
  makeRetireWorktreeHandler,
  type RetireWorktreePayload,
} from "../../../packages/application/src/commands/worktree-lifecycle.js";
import {
  CommandGateway,
  CommandGatewayLive,
  type CommandGatewayService,
  type CommandHandler,
  CommandHandlerRegistry,
  semanticRequestFingerprint,
} from "../../../packages/application/src/index.js";
import {
  activateWorkspaceBoundary,
  enforceRetirePreconditions,
  releaseClaimsInRegions,
  releaseShrunkRegions,
} from "../../../packages/application/src/ownership-wiring.js";
import {
  Actor,
  CommandId,
  ContextEpochNumber,
  createWorkspace,
  makeWorkspacePolicy,
  Principal,
  type ProjectId,
  parse,
  type ResourceAddress,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  retireWorkspace,
  SessionId,
  WorkspaceId,
} from "../../../packages/domain/dist/index.js";
import {
  type ClockService,
  type IdGeneratorService,
  OwnershipWriteService,
  ProjectEnvironmentPort,
  type ProjectEnvironmentPortService,
  ResourceOwnershipRepository,
  SessionRepository,
  TransactionPort,
  WorkspaceRepository,
  WorktreeStore,
} from "../../../packages/ports/src/index.js";
import {
  ClockTest,
  FenceStopCheckInertLive,
} from "../../../packages/testkit/src/index.js";
import {
  regionOfAddress as regionOf,
  WORKTREES_TEST_DDL,
  WorktreeStoreTestLive,
} from "../../support/worktree-test-store.js";

// --- fixed identities -------------------------------------------------------

const PROJECT_A =
  "prj_018f2b3c-4d5e-7abc-8def-0123456789e1" as never as ProjectId;
const WS_A = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789e1");
const WS_C = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789e2");
const SES_A = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789e1");
const SES_C = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789e2");
const principal = parse(Principal)("user:operator");
const actor = parse(Actor)("user:operator");
const cmd = (suffix: string) =>
  parse(CommandId)(`cmd_018f2b3c-4d5e-7abc-8def-01234567${suffix}`);

// --- scripted environment (counter-style ProjectEnvironmentPort stand-in) ---
// The real resolver (P11 `04`) observes the anchor counter; the scripted
// fake emulates that: a steady revision plus one-shot overrides so tests
// can move the observed revision between the pre-resolve and the CAS
// re-resolve inside OwnershipWriteService.

interface ScriptedEnvironment
  extends Pick<ProjectEnvironmentPortService, "resolve"> {
  readonly enqueue: (...revisions: ReadonlyArray<string>) => void;
  readonly callCount: () => number;
}

const makeScriptedEnvironment = (): ScriptedEnvironment => {
  const steady = "rev-1";
  let calls = 0;
  const queue: string[] = [];
  return {
    resolve: (_projectId, addresses) =>
      Effect.sync(() => {
        calls += 1;
        return {
          regions: addresses.map(regionOf),
          observedEnvironmentRevision:
            queue.length > 0 ? (queue.shift() as string) : steady,
        };
      }),
    enqueue: (...revisions) => {
      queue.push(...revisions);
    },
    callCount: () => calls,
  };
};

// --- app assembly -----------------------------------------------------------

const makeRegistry = (): Layer.Layer<
  CommandHandlerRegistry,
  never,
  | WorktreeStore
  | WorkspaceRepository
  | SessionRepository
  | ProjectEnvironmentPort
  | ResourceOwnershipRepository
> =>
  Layer.effect(
    CommandHandlerRegistry,
    Effect.gen(function* () {
      const worktrees = yield* WorktreeStore;
      const workspaces = yield* WorkspaceRepository;
      const sessions = yield* SessionRepository;
      const environment = yield* ProjectEnvironmentPort;
      const ownership = yield* ResourceOwnershipRepository;
      const handlers: ReadonlyArray<CommandHandler<unknown, unknown>> = [
        makeCreateChildWorkspaceHandler({
          workspaces,
          sessions,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeCreateWorktreeHandler({
          worktrees,
          workspaces,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeRetireWorktreeHandler({
          worktrees,
          environment,
          ownership,
        }) as unknown as CommandHandler<unknown, unknown>,
      ];
      return CommandHandlerRegistry.of({
        lookup: (commandType) => {
          const handler = handlers.find(
            (candidate) => candidate.commandType === commandType,
          );
          return handler === undefined ? Option.none() : Option.some(handler);
        },
      });
    }),
  );

type AppEnv =
  | CommandGateway
  | SqlClient
  | TransactionPort
  | OwnershipWriteService
  | ProjectEnvironmentPort
  | ResourceOwnershipRepository;

const makeApp = (
  environmentLayer: Layer.Layer<ProjectEnvironmentPort>,
): Layer.Layer<AppEnv> => {
  const base = layer({ filename: ":memory:" });
  const infra = Layer.mergeAll(base, ClockTest("t"), IdGeneratorLive);
  const tx = Layer.provide(TransactionPortLive, base);
  const stores = Layer.mergeAll(
    tx,
    Layer.provide(ResourceOwnershipRepositoryLive, infra),
    Layer.provide(EnvironmentRevisionStoreLive, infra),
    Layer.provide(DomainEventJournalLive, infra),
    Layer.provide(WorkspaceResourceActivationStoreLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(WorktreeStoreTestLive, base),
    environmentLayer,
  );
  const registry = Layer.provide(makeRegistry(), stores);
  const gatewayDeps = Layer.mergeAll(
    infra,
    tx,
    registry,
    Layer.provide(CommandStoreLive, infra),
    Layer.provide(DomainEventJournalLive, infra),
    FenceStopCheckInertLive,
  );
  return Layer.mergeAll(
    gatewayDeps,
    stores,
    Layer.provide(OwnershipWriteServiceLive, Layer.mergeAll(stores, infra)),
    Layer.provide(CommandGatewayLive, gatewayDeps),
  ) as Layer.Layer<AppEnv>;
};

const runScripted = <A, E>(
  fn: (scripted: ScriptedEnvironment) => Effect.Effect<A, E, AppEnv>,
): Promise<A> => {
  const scripted = makeScriptedEnvironment();
  return Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        fn(scripted),
        makeApp(Layer.succeed(ProjectEnvironmentPort, scripted)),
      ),
    ),
  );
};

const activate = (
  environment: ScriptedEnvironment,
  workspaceId: WorkspaceId,
  boundaryRevision: number,
  addresses: ReadonlyArray<ResourceAddress>,
) =>
  Effect.gen(function* () {
    const ownershipWrite = yield* OwnershipWriteService;
    return yield* activateWorkspaceBoundary(
      {
        projectId: PROJECT_A,
        workspaceId,
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
          boundaryRevision,
        ),
        addresses,
      },
      { environment, ownershipWrite, clock: testClock, ids: makeIds() },
    );
  });

// --- seed: sessions -> project -> root workspace (FK-safe) ------------------

const seed = Effect.gen(function* () {
  yield* runMigrations(V11_MIGRATIONS);
  const sql = yield* SqlClient;
  const tx = yield* TransactionPort;
  yield* sql.unsafe(WORKTREES_TEST_DDL, []);
  yield* tx.transact(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,'WorkspacePrimary',?,NULL,0,'t')",
        [SES_A, WS_A],
      );
      yield* sql.unsafe(
        "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,'p',?,'{}',0,'{}','local','Open',0,'t','t')",
        [PROJECT_A, WS_A],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'root','{}',1,'{}',1,'{}',?,'{}',0,0,'Active','t','t')",
        [WS_A, PROJECT_A, SES_A],
      );
    }),
  );
});

// --- wiring deps (real services; deterministic ids/clock) -------------------

const makeIds = (): Pick<IdGeneratorService, "generate"> => {
  let counter = 0;
  return {
    generate: <T>(_kind: string) => {
      counter += 1;
      return Effect.succeed(
        `clm_${String(counter).padStart(2, "0")}` as unknown as T,
      );
    },
  };
};

const testClock: Pick<ClockService, "now"> = {
  now: () => Effect.succeed("tr"),
};

// --- command submission -----------------------------------------------------

const emptyResponsibility = {
  purpose: "p",
  ownedResponsibilities: [],
  obligations: [],
  includes: [],
  excludes: [],
  interfaces: [],
};

const childPayload = (
  boundaryAddresses: ReadonlyArray<ResourceAddress>,
): CreateChildWorkspacePayload => ({
  parentWorkspaceId: WS_A,
  workspaceId: WS_C,
  primarySession: {
    sessionId: SES_C,
    contextEpoch: parse(ContextEpochNumber)(0),
  },
  name: "child",
  responsibilityDefinition: emptyResponsibility,
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: boundaryAddresses,
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(WS_C),
  workspacePolicy: makeWorkspacePolicy(),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

const submitChild = (
  gw: CommandGatewayService,
  commandId: CommandId,
  payload: CreateChildWorkspacePayload,
) =>
  gw.execute(
    {
      commandType: "CreateChildWorkspace",
      commandId,
      projectId: PROJECT_A,
      actor,
      issuedAt: "t0",
      payload,
    },
    { _tag: "External", principal },
    {
      _tag: "CreateChildWorkspaceAuthority",
      principal,
      commandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType: "CreateChildWorkspace",
        projectId: PROJECT_A,
        actor,
        schemaVersion: "1",
        payload,
      }),
      projectId: PROJECT_A,
      parentWorkspaceId: payload.parentWorkspaceId,
    },
  );

const worktreeCreatePayload = (): CreateWorktreePayload => ({
  worktreeId: "wt_0001",
  projectId: PROJECT_A,
  workspaceId: WS_A,
  address: { _tag: "GitWorktree", path: "/repo/wt-0001" },
});

const worktreeRetirePayload = (): RetireWorktreePayload => ({
  worktreeId: "wt_0001",
  expectedState: "Active",
});

type GatewayAuthority = Parameters<CommandGatewayService["execute"]>[2];

const submitWorktree = <P>(
  gw: CommandGatewayService,
  commandType: "CreateWorktree" | "RetireWorktree",
  commandId: CommandId,
  payload: P,
) =>
  gw.execute(
    {
      commandType,
      commandId,
      projectId: PROJECT_A,
      actor,
      issuedAt: "t9",
      payload,
    },
    { _tag: "External", principal },
    {
      _tag:
        commandType === "CreateWorktree"
          ? "CreateWorktreeAuthority"
          : "RetireWorktreeAuthority",
      principal,
      commandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType,
        projectId: PROJECT_A,
        actor,
        schemaVersion: "1",
        payload,
      }),
      projectId: PROJECT_A,
      ...(commandType === "CreateWorktree"
        ? {
            targetWorkspaceId: (payload as CreateWorktreePayload).workspaceId,
            worktreeId: (payload as CreateWorktreePayload).worktreeId,
          }
        : { worktreeId: (payload as RetireWorktreePayload).worktreeId }),
    } as GatewayAuthority,
  );

// --- row assertions ---------------------------------------------------------

interface ClaimRow {
  readonly claim_id: string;
  readonly workspace_id: string;
  readonly resource_space_id: string;
  readonly canonical_region: string;
  readonly source_address_snapshot: string;
  readonly resource_boundary_revision: number;
  readonly resolved_at_environment_revision: string;
  readonly released_at: string | null;
}

const claimRows = (sql: SqlClient, workspaceId?: WorkspaceId) =>
  Effect.gen(function* () {
    return workspaceId === undefined
      ? yield* sql.unsafe<ClaimRow>(
          "SELECT * FROM resource_ownership ORDER BY claim_id",
        )
      : yield* sql.unsafe<ClaimRow>(
          "SELECT * FROM resource_ownership WHERE workspace_id = ? ORDER BY claim_id",
          [workspaceId],
        );
  });

const storedRevision = (sql: SqlClient, projectId: ProjectId) =>
  Effect.gen(function* () {
    const rows = yield* sql.unsafe<{ revision: string | null }>(
      "SELECT revision FROM environment_revisions WHERE project_id = ?",
      [projectId],
    );
    return rows[0]?.revision ?? null;
  });

// --- the suite --------------------------------------------------------------

describe("-ownership-wiring", () => {
  it("claim call site: CreateChildWorkspace commits, then activateWorkspaceBoundary writes claims anchored at the observed environment revision", () =>
    runScripted((scripted) =>
      Effect.gen(function* () {
        yield* seed;
        const gw = yield* CommandGateway;
        const sql = yield* SqlClient;

        const boundaryAddresses: ReadonlyArray<ResourceAddress> = [
          { _tag: "FileTree", path: "/repo/child" },
          { _tag: "GitWorktree", path: "/repo/child-wt" },
        ];
        const receipt = yield* submitChild(
          gw,
          cmd("0001"),
          childPayload(boundaryAddresses),
        );
        expect(receipt.resolution._tag).toBe("Committed");

        // Post-commit wiring (the `10` call site): the P1 CAS sequence
        // becomes live against the freshly created child boundary.
        const outcome = yield* activate(scripted, WS_C, 0, boundaryAddresses);
        expect(outcome._tag).toBe("ClaimsWritten");
        if (outcome._tag !== "ClaimsWritten") {
          return;
        }
        expect(outcome.reResolved).toBe(false);
        expect(outcome.claims.map((claim) => claim.claimId)).toEqual([
          "clm_01",
          "clm_02",
        ]);

        const rows = yield* claimRows(sql, WS_C);
        expect(rows).toHaveLength(2);
        const revision = yield* storedRevision(sql, PROJECT_A);
        expect(revision).toBe("rev-1");
        for (const row of rows) {
          expect(row.workspace_id).toBe(WS_C);
          expect(row.released_at).toBeNull();
          expect(row.resource_boundary_revision).toBe(0);
          // ResolvedAtEnvironmentRevision anchoring (CAS column)
          expect(row.resolved_at_environment_revision).toBe(revision);
        }
        expect(JSON.parse(rows[0]?.canonical_region ?? "{}")).toEqual({
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: "/repo/child" },
        });
        expect(JSON.parse(rows[1]?.source_address_snapshot ?? "{}")).toEqual({
          _tag: "GitWorktree",
          path: "/repo/child-wt",
        });
      }),
    ));

  it("ResourceResolutionStale: one bounded re-resolve converges (claims anchored at the re-observed revision)", () =>
    runScripted((scripted) =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient;
        // the store holds a moved counter; the environment observation walks
        // past it twice, then re-observes the stored value
        yield* sql.unsafe(
          "INSERT INTO environment_revisions (project_id, revision, updated_at) VALUES (?, 'rev-old', 't')",
          [PROJECT_A],
        );
        scripted.enqueue("s1", "s2", "rev-old", "rev-old");

        const outcome = yield* activate(scripted, WS_A, 1, [
          { _tag: "FileTree", path: "/repo/a" },
        ]);
        expect(outcome).toEqual({
          _tag: "ClaimsWritten",
          claims: [
            expect.objectContaining({
              // clm_01 was consumed by the stale first attempt; the
              // re-resolved attempt anchors at the re-observed revision
              claimId: "clm_02",
              resolvedAtEnvironmentRevision: "rev-old",
            }),
          ],
          reResolved: true,
        });
        // pre-resolve + CAS re-resolve per attempt
        expect(scripted.callCount()).toBe(4);
        const rows = yield* claimRows(sql);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.resolved_at_environment_revision).toBe("rev-old");
        expect(yield* storedRevision(sql, PROJECT_A)).toBe("rev-old");
      }),
    ));

  it("ResourceResolutionStale twice: typed abandonment — workspace stays created, claims stay absent", () =>
    runScripted((scripted) =>
      Effect.gen(function* () {
        yield* seed;
        const gw = yield* CommandGateway;
        const sql = yield* SqlClient;
        yield* sql.unsafe(
          "INSERT INTO environment_revisions (project_id, revision, updated_at) VALUES (?, 'rev-old', 't')",
          [PROJECT_A],
        );
        const receipt = yield* submitChild(
          gw,
          cmd("0002"),
          childPayload([{ _tag: "FileTree", path: "/repo/child" }]),
        );
        expect(receipt.resolution._tag).toBe("Committed");

        // never re-observes the stored revision: both attempts stay stale
        scripted.enqueue("s1", "s2", "s3", "s4");
        const outcome = yield* activate(scripted, WS_C, 0, [
          { _tag: "FileTree", path: "/repo/child" },
        ]);
        // typed give-up: claims are governance objects, creation is not
        // blocked and the workspace row remains
        expect(outcome).toEqual({
          _tag: "ClaimsAbandonedStale",
          attempts: 2,
          lastObserved: "s4",
          lastCurrent: "rev-old",
        });
        expect(yield* claimRows(sql)).toHaveLength(0);
        const child = yield* sql.unsafe<{ lifecycle: string }>(
          "SELECT lifecycle FROM workspaces WHERE workspace_id = ?",
          [WS_C],
        );
        expect(child[0]?.lifecycle).toBe("Active");
      }),
    ));

  it("release call site (boundary shrink): only the claims overlapping the removed regions are released", () =>
    runScripted((scripted) =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient;
        const environment = yield* ProjectEnvironmentPort;
        const ownership = yield* ResourceOwnershipRepository;
        const tx = yield* TransactionPort;

        const outcome = yield* activate(scripted, WS_A, 1, [
          { _tag: "FileTree", path: "/repo/keep" },
          { _tag: "FileTree", path: "/repo/shrink-me" },
        ]);
        expect(outcome._tag).toBe("ClaimsWritten");

        const released = yield* releaseShrunkRegions(
          {
            projectId: PROJECT_A,
            workspaceId: WS_A,
            removedAddresses: [{ _tag: "FileTree", path: "/repo/shrink-me" }],
          },
          { environment, ownership, tx, clock: testClock },
        );
        expect(released).toEqual({ releasedClaimIds: ["clm_02"] });

        const rows = yield* claimRows(sql, WS_A);
        expect(rows).toHaveLength(2);
        const kept = rows.find((row) => row.claim_id === "clm_01");
        const removed = rows.find((row) => row.claim_id === "clm_02");
        expect(kept?.released_at).toBeNull();
        expect(removed?.released_at).toBe("tr");
      }),
    ));

  it("enforceRetirePreconditions (§1.4A enforce-not-bypass): active claims refuse typed pointing at the release paths; clean passes and feeds the frozen domain transition", () =>
    runScripted((scripted) =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient;
        const environment = yield* ProjectEnvironmentPort;
        const ownership = yield* ResourceOwnershipRepository;
        const tx = yield* TransactionPort;

        yield* activate(scripted, WS_A, 1, [
          { _tag: "FileTree", path: "/repo/a" },
        ]);

        const blocked = yield* enforceRetirePreconditions(WS_A, {
          ownership,
          tx,
        });
        expect(blocked).toEqual({
          _tag: "ActiveOwnershipClaimsExist",
          workspaceId: WS_A,
          claimIds: ["clm_01"],
          releasePaths: ["boundary-shrink", "worktree-retirement"],
        });

        // the application fact feeds the P1/P6 frozen domain precondition
        const workspace = createWorkspace({
          workspaceId: WS_A,
          projectId: PROJECT_A,
          parentWorkspaceId: null,
          name: "root",
          responsibilityDefinition: emptyResponsibility,
          responsibilityRevision: parse(ResponsibilityRevision)(1),
          resourceBoundary: {
            basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
            addresses: [],
          },
          resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
          agentBinding: responsibilityBound(WS_A),
          primarySessionId: SES_A,
          workspacePolicy: makeWorkspacePolicy(),
          workspacePolicyRevision: parse(Revision)(0),
          revision: parse(Revision)(0),
        });
        const retireInput = (hasClaims: boolean) => ({
          authorized: true,
          expectedRevision: workspace.revision,
          isRoot: false,
          hasActiveMainExecution: false,
          hasOpenWork: false,
          hasActiveChildWorkspace: false,
          hasActiveResourceOwnershipClaim: hasClaims,
          incomingDependencies: [],
        });
        const refused = retireWorkspace(
          workspace,
          retireInput(
            blocked._tag === "ActiveOwnershipClaimsExist" &&
              blocked.claimIds.length > 0,
          ),
        );
        expect(refused.ok).toBe(false);
        if (!refused.ok) {
          expect(refused.error._tag).toBe("RetirePreconditionFailed");
          expect(
            (refused.error as { readonly reason: string }).reason,
          ).toContain("active resource ownership claim");
        }

        // release-first (the shrink path), then the precondition passes and
        // the frozen domain transition retires
        yield* releaseShrunkRegions(
          {
            projectId: PROJECT_A,
            workspaceId: WS_A,
            removedAddresses: [{ _tag: "FileTree", path: "/repo/a" }],
          },
          { environment, ownership, tx, clock: testClock },
        );
        const clean = yield* enforceRetirePreconditions(WS_A, {
          ownership,
          tx,
        });
        expect(clean).toEqual({ _tag: "RetirePreconditionsSatisfied" });
        const retired = retireWorkspace(
          workspace,
          retireInput(clean._tag !== "RetirePreconditionsSatisfied"),
        );
        expect(retired.ok).toBe(true);
        if (retired.ok) {
          expect(retired.value.lifecycle).toBe("Retired");
        }
        expect(yield* claimRows(sql, WS_A)).toHaveLength(1);
      }),
    ));

  it("releaseClaimsInRegions: worktree-region claims released → the P11-008 RetireWorktree precondition passes (non-overlapping claim untouched)", () =>
    runScripted((scripted) =>
      Effect.gen(function* () {
        yield* seed;
        const gw = yield* CommandGateway;
        const sql = yield* SqlClient;
        const environment = yield* ProjectEnvironmentPort;
        const ownership = yield* ResourceOwnershipRepository;
        const tx = yield* TransactionPort;

        const created = yield* submitWorktree(
          gw,
          "CreateWorktree",
          cmd("0010"),
          worktreeCreatePayload(),
        );
        expect(created.resolution._tag).toBe("Committed");

        // boundary claims: one inside the worktree region, one elsewhere
        yield* activate(scripted, WS_A, 1, [
          { _tag: "GitWorktree", path: "/repo/wt-0001/sub" },
          { _tag: "FileTree", path: "/elsewhere" },
        ]);

        // P11-008 handler: retirement refused while claims are active
        const blocked = yield* submitWorktree(
          gw,
          "RetireWorktree",
          cmd("0011"),
          worktreeRetirePayload(),
        );
        expect(blocked.resolution._tag).toBe("TerminalRejected");
        if (blocked.resolution._tag === "TerminalRejected") {
          expect(
            (blocked.resolution.error as { readonly _tag: string })._tag,
          ).toBe("ActiveClaimsExist");
        }

        // the operator release face: release active claims in the worktree
        // regions (resolved canonical regions, not raw paths)
        const resolved = yield* environment.resolve(PROJECT_A, [
          { _tag: "GitWorktree", path: "/repo/wt-0001" },
        ]);
        const released = yield* releaseClaimsInRegions(resolved.regions, {
          ownership,
          tx,
          clock: testClock,
        });
        expect(released).toEqual({ releasedClaimIds: ["clm_01"] });

        const rows = yield* claimRows(sql, WS_A);
        expect(rows.find((row) => row.claim_id === "clm_01")?.released_at).toBe(
          "tr",
        );
        expect(
          rows.find((row) => row.claim_id === "clm_02")?.released_at,
        ).toBeNull();

        // retirement now commits
        const retired = yield* submitWorktree(
          gw,
          "RetireWorktree",
          cmd("0012"),
          worktreeRetirePayload(),
        );
        expect(retired.resolution._tag).toBe("Committed");
        const worktreeRow = yield* sql.unsafe<{ state: string }>(
          "SELECT state FROM worktrees WHERE worktree_id = ?",
          ["wt_0001"],
        );
        expect(worktreeRow[0]?.state).toBe("Retired");
      }),
    ));

  it("scope fence (P11 `10` §2 verbatim OUT): the wiring source carries none of the fenced vocabulary", () => {
    const source = readFileSync(
      "packages/application/src/ownership-wiring.ts",
      "utf8",
    );
    expect(source).not.toMatch(/\blease\b/i);
    expect(source).not.toMatch(/\bttl\b/i);
    expect(source).not.toMatch(/preempt/i);
    expect(source).not.toMatch(/multi[-\s]owner/i);
    expect(source).not.toMatch(/distributed[-\s]lock/i);
    expect(source).not.toMatch(/arbitrat/i);
  });
});
