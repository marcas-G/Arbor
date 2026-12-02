import {
  Actor,
  CommandId,
  type DomainError,
  EventId,
  type GrantedWorkspaceSandboxAuthorization,
  makeProjectPolicy,
  makeWorkspacePolicy,
  Principal,
  type Project,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  resolveWorkspaceSandboxAuthorization,
  responsibilityBound,
  SessionId,
  type Work,
  WorkId,
  WorkRevision,
  type WorkSealing,
  type Workspace,
  WorkspaceId,
  type WorkspaceSandboxAuthorization,
} from "@arbor/domain";
import type {
  AppendWorkContractRevision,
  DomainEventJournalService,
  IdGeneratorService,
  PendingDomainEvent,
  ProjectRepositoryService,
  TransactionPortService,
  WorkContractRevisionRepositoryService,
  WorkRepositoryService,
  WorkSealingStoreService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  executeCreateReplacementWork,
  executeRebindProjectDirectory,
  executeSealWorkReadOnly,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789ab");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789ab");
const replacementWorkId = parse(WorkId)(
  "wrk_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
const actor = parse(Actor)("user:operator");
const principal = parse(Principal)("local:operator");

const makeInMemoryHarness = () => {
  const projectsMap = new Map<string, Project>();
  const workspacesMap = new Map<string, Workspace>();
  const worksMap = new Map<string, Work>();
  const sealingMap = new Map<string, WorkSealing>();
  const revisionsList: AppendWorkContractRevision[] = [];
  const eventsList: PendingDomainEvent[] = [];
  const rebindAudits: unknown[] = [];

  const initialProject: Project = {
    projectId,
    name: "Legacy Repo",
    rootWorkspaceId: workspaceId,
    projectPolicy: makeProjectPolicy({}),
    projectPolicyRevision: parse(Revision)(0),
    defaultConfiguration: {},
    environmentRef: "env:local",
    resourceSource: { _tag: "LegacyUnknown" },
    lifecycle: "Open",
    revision: parse(Revision)(1),
  };
  const initialWorkspace: Workspace = {
    workspaceId,
    projectId,
    parentWorkspaceId: null,
    name: "root",
    responsibilityDefinition: {
      purpose: "root",
      ownedResponsibilities: [],
      obligations: [],
      includes: [],
      excludes: [],
      interfaces: [],
    },
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceBoundary: {
      basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
      addresses: [],
    },
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
    agentBinding: responsibilityBound(workspaceId),
    primarySessionId: parse(SessionId)(
      "ses_018f2b3c-4d5e-7abc-8def-0123456789ab",
    ),
    currentWorkId: workId,
    workspacePolicy: makeWorkspacePolicy({}),
    workspacePolicyRevision: parse(Revision)(0),
    lifecycle: "Active",
    revision: parse(Revision)(0),
  };
  const initialWork: Work = {
    workId,
    projectId,
    workspaceId,
    objective: "initial objective",
    why: "because",
    constraints: ["keep contracts"],
    completionExpectation: "tests green",
    verificationMission: { goal: "verify", criteria: [], riskRequirements: [] },
    provenance: { predecessorWorkId: null, reason: "initial" },
    lifecycle: "Open",
    revision: parse(WorkRevision)(2),
  };

  projectsMap.set(projectId, initialProject);
  workspacesMap.set(workspaceId, initialWorkspace);
  worksMap.set(workId, initialWork);

  let eventSeq = 0;

  const tx: TransactionPortService = {
    transact: (body) =>
      Effect.provideService(body, TransactionScope, {
        session: { id: "tx-1" },
      }),
  };

  const projects: ProjectRepositoryService = {
    findById: (id) =>
      Effect.succeed(Option.fromUndefinedOr(projectsMap.get(id))),
    create: (p) =>
      Effect.sync(() => {
        projectsMap.set(p.projectId, p);
      }),
    updatePolicyIfRevision: () => Effect.void,
    renameIfRevision: () => Effect.void,
    closeIfRevision: () => Effect.void,
    rebindResourceSourceIfRevision: (
      id,
      expectedRevision,
      resourceSource,
      newRevision,
      rebindAudit,
    ) =>
      Effect.gen(function* () {
        const current = projectsMap.get(id);
        if (
          current === undefined ||
          current.lifecycle !== "Open" ||
          current.revision !== expectedRevision
        ) {
          return yield* Effect.fail({
            _tag: "ProjectRepositoryRevisionConflict" as const,
          });
        }
        projectsMap.set(id, {
          ...current,
          resourceSource,
          revision: newRevision,
          directoryRebind: rebindAudit,
        });
        rebindAudits.push(rebindAudit);
      }),
  };

  const workspaces: WorkspaceRepositoryService = {
    findById: (id) =>
      Effect.succeed(Option.fromUndefinedOr(workspacesMap.get(id))),
    create: (ws) =>
      Effect.sync(() => {
        workspacesMap.set(ws.workspaceId, ws);
      }),
    changeResponsibilityIfRevision: () => Effect.void,
    updateResourceBoundaryIfRevision: (
      id,
      expectedRevision,
      boundary,
      newBoundaryRevision,
      newRevision,
    ) =>
      Effect.gen(function* () {
        const current = workspacesMap.get(id);
        if (current === undefined || current.revision !== expectedRevision) {
          return yield* Effect.fail({
            _tag: "WorkspaceRepositoryRevisionConflict" as const,
          });
        }
        workspacesMap.set(id, {
          ...current,
          resourceBoundary: boundary,
          resourceBoundaryRevision: newBoundaryRevision,
          revision: newRevision,
        });
      }),
    updatePolicyIfRevision: () => Effect.void,
    selectCurrentWorkIfRevision: (id, expectedRevision, nextWorkId, newRev) =>
      Effect.gen(function* () {
        const current = workspacesMap.get(id);
        if (current === undefined || current.revision !== expectedRevision) {
          return yield* Effect.fail({
            _tag: "WorkspaceRepositoryRevisionConflict" as const,
          });
        }
        workspacesMap.set(id, {
          ...current,
          currentWorkId: nextWorkId,
          revision: newRev,
        });
      }),
    clearCurrentWorkIfRevision: (id, expectedRevision, newRev) =>
      Effect.gen(function* () {
        const current = workspacesMap.get(id);
        if (current === undefined || current.revision !== expectedRevision) {
          return yield* Effect.fail({
            _tag: "WorkspaceRepositoryRevisionConflict" as const,
          });
        }
        workspacesMap.set(id, {
          ...current,
          currentWorkId: null,
          revision: newRev,
        });
      }),
    replacePrimarySessionIfRevision: () => Effect.void,
    retireIfRevision: () => Effect.void,
    bumpRevisionIfRevision: () => Effect.void,
    countActiveChildren: () => Effect.succeed(0),
    listActiveChildren: () => Effect.succeed([]),
    hasOpenWork: () => Effect.succeed(true),
    listWorkspaceIdsByProject: () => Effect.succeed([workspaceId]),
  };

  const works: WorkRepositoryService = {
    findById: (id) =>
      Effect.sync(() => {
        const w = worksMap.get(id);
        if (w === undefined) return Option.none();
        const s = sealingMap.get(id);
        return Option.some(s === undefined ? w : { ...w, sealing: s });
      }),
    create: (w) =>
      Effect.sync(() => {
        worksMap.set(w.workId, w);
      }),
    refineIfRevision: () => Effect.void,
    replaceContractIfRevision: () => Effect.void,
    completeIfRevision: () => Effect.void,
    cancelIfRevision: () => Effect.void,
    listByWorkspace: () => Effect.succeed([...worksMap.values()]),
  };

  const sealingStore: WorkSealingStoreService = {
    findByWorkId: (id) =>
      Effect.succeed(Option.fromUndefinedOr(sealingMap.get(id))),
    sealWork: ({ workId: id, sealing }) =>
      Effect.sync(() => {
        sealingMap.set(id, sealing);
      }),
    markReplacedByWork: ({ sealedWorkId, replacementWorkId: repId }) =>
      Effect.gen(function* () {
        const current = sealingMap.get(sealedWorkId);
        if (current === undefined || current.replacedByWorkId != null) {
          return yield* Effect.fail({
            _tag: "WorkSealingStoreRevisionConflict" as const,
          });
        }
        sealingMap.set(sealedWorkId, { ...current, replacedByWorkId: repId });
      }),
  };

  const revisions: Pick<WorkContractRevisionRepositoryService, "append"> = {
    append: (rev) =>
      Effect.sync(() => {
        revisionsList.push(rev);
      }),
  };

  const journal: Pick<DomainEventJournalService, "append"> = {
    append: (drafts) =>
      Effect.sync(() => {
        eventsList.push(...drafts);
      }),
  };

  const idGen: IdGeneratorService = {
    generate: <T>(kind: string) =>
      Effect.sync(() => {
        eventSeq += 1;
        return parse(EventId)(
          `${kind === "event" ? "evt" : kind}_018f2b3c-4d5e-7abc-8def-${String(eventSeq).padStart(12, "0")}`,
        ) as unknown as T;
      }),
  };

  return {
    deps: {
      tx,
      projects,
      workspaces,
      works,
      sealingStore,
      revisions,
      journal,
      idGen,
      clock: { now: () => Effect.succeed("2026-11-29T08:20:00.000Z") },
    },
    projectsMap,
    workspacesMap,
    worksMap,
    sealingMap,
    revisionsList,
    eventsList,
    rebindAudits,
  };
};

describe("Wave 5 application sealing, replacement work, and directory rebind", () => {
  it("seals a Work read-only, clears workspace currentWorkId, and creates a clean replacement Work", async () => {
    const h = makeInMemoryHarness();

    const unsealedCreate = await Effect.runPromise(
      executeCreateReplacementWork(h.deps, {
        sealedWorkId: workId,
        newWorkId: replacementWorkId,
        actor,
        confirmFromSealed: true,
        authorized: true,
      }),
    );
    expect(unsealedCreate.ok).toBe(false);
    if (!unsealedCreate.ok) {
      expect((unsealedCreate.error as DomainError)._tag).toBe(
        "AuthorityDenied",
      );
    }

    const sealed = await Effect.runPromise(
      executeSealWorkReadOnly(h.deps, {
        workId,
        reasonCode: "WorkIntegrityCorrupted",
        auditSummary: "corrupted step output",
        authorized: true,
      }),
    );
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;
    expect(h.workspacesMap.get(workspaceId)?.currentWorkId).toBeNull();
    expect(h.sealingMap.get(workId)?.sealedReadOnly).toBe(true);

    const created = await Effect.runPromise(
      executeCreateReplacementWork(h.deps, {
        sealedWorkId: workId,
        newWorkId: replacementWorkId,
        objective: "clean replacement objective",
        actor,
        confirmFromSealed: true,
        authorized: true,
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.workId).toBe(replacementWorkId);
    expect(created.value.replacedSealedWorkId).toBe(workId);
    expect(created.value.lifecycle).toBe("Open");
    expect(h.worksMap.get(replacementWorkId)?.sealing).toBeUndefined();
    expect(
      h.worksMap.get(replacementWorkId)?.provenance.predecessorWorkId,
    ).toBe(workId);
    expect(h.sealingMap.get(workId)?.replacedByWorkId).toBe(replacementWorkId);
    expect(h.revisionsList).toHaveLength(1);
    expect(h.revisionsList[0]?.workId).toBe(replacementWorkId);
    expect(h.revisionsList[0]?.kind).toBe("Initial");
    expect(h.eventsList.some((e) => e.eventType === "WorkAssigned")).toBe(true);

    const duplicate = await Effect.runPromise(
      executeCreateReplacementWork(h.deps, {
        sealedWorkId: workId,
        newWorkId: parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789ad"),
        actor,
        confirmFromSealed: true,
        authorized: true,
      }),
    );
    expect(duplicate.ok).toBe(false);
  });

  it("rebinds a LegacyUnknown project directory, updates root workspace boundary, and emits ResourceBoundaryChanged", async () => {
    const h = makeInMemoryHarness();

    const stale = await Effect.runPromise(
      executeRebindProjectDirectory(
        {
          ...h.deps,
          prepareProjectDirectory: () =>
            Effect.succeed({
              path: "/srv/arbor/canonical-repo",
              resourceSource: {
                _tag: "Profile" as const,
                resourceProfileRef: "dir:1234",
                version: "v1",
              },
            }),
        },
        {
          projectId,
          directoryPath: "/srv/arbor/canonical-repo",
          expectedRevision: parse(Revision)(0),
          confirmRebind: true,
          authorized: true,
          actor,
          principal,
        },
      ),
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect((stale.error as DomainError)._tag).toBe("RevisionConflict");
    }

    const rebound = await Effect.runPromise(
      executeRebindProjectDirectory(
        {
          ...h.deps,
          prepareProjectDirectory: () =>
            Effect.succeed({
              path: "/srv/arbor/canonical-repo",
              resourceSource: {
                _tag: "Profile" as const,
                resourceProfileRef: "dir:1234",
                version: "v1",
              },
            }),
        },
        {
          projectId,
          directoryPath: "/srv/arbor/canonical-repo",
          expectedRevision: parse(Revision)(1),
          confirmRebind: true,
          authorized: true,
          actor,
          principal,
          auditSummary: "verified host directory",
        },
      ),
    );
    expect(rebound.ok).toBe(true);
    if (!rebound.ok) return;

    expect(rebound.value.projectId).toBe(projectId);
    expect(rebound.value.revision).toBe(2);
    expect(rebound.value.directoryPath).toBe("/srv/arbor/canonical-repo");
    expect(rebound.value.resourceBoundaryRevision).toBe(1);
    expect(h.projectsMap.get(projectId)?.resourceSource).toEqual({
      _tag: "Profile",
      resourceProfileRef: "dir:1234",
      version: "v1",
    });
    expect(
      h.workspacesMap.get(workspaceId)?.resourceBoundary.addresses,
    ).toEqual([{ _tag: "FileTree", path: "/srv/arbor/canonical-repo" }]);
    expect(h.rebindAudits).toHaveLength(1);
    expect(
      h.eventsList.some((e) => e.eventType === "ResourceBoundaryChanged"),
    ).toBe(true);
  });

  it("keeps directory preparation outside SQLite tx, re-signs WorkspaceSandboxAuthorization, and inserts activation intent (BE-P1-01)", async () => {
    const h = makeInMemoryHarness();
    const order: string[] = [];
    const authHistory: WorkspaceSandboxAuthorization[] = [
      {
        version: 1,
        projectId,
        workspaceId,
        authorizationRevision: 1,
        commandId: parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a1"),
        actorPrincipal: parse(Principal)("user:operator"),
        recordedAt: "2026-01-01T00:00:00.000Z",
        state: "Granted",
        origin: { kind: "Human", principal: parse(Principal)("user:operator") },
        resourceBoundaryRevision: 0,
        workspacePolicyRevision: 0,
        profile: "WorkspaceWrite",
        providerId: "NativePosixBubblewrapV1",
        networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
        expiresAt: null,
      },
    ];
    const activations: Array<{
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly resourceBoundaryRevision: ResourceBoundaryRevision;
    }> = [];

    const tx: TransactionPortService = {
      transact: (effect) =>
        Effect.suspend(() => {
          order.push("tx.begin");
          return h.deps.tx.transact(effect);
        }),
    };

    const rebound = await Effect.runPromise(
      executeRebindProjectDirectory(
        {
          ...h.deps,
          tx,
          prepareProjectDirectory: () => {
            order.push("fs.prepareProjectDirectory");
            return Effect.succeed({
              path: "/srv/arbor/canonical-repo-v2",
              resourceSource: {
                _tag: "Profile" as const,
                resourceProfileRef: "dir:5678",
                version: "v1",
              },
            });
          },
          sandboxAuthorizations: {
            findCurrent: () => {
              const latest = authHistory.at(-1);
              return Effect.succeed(
                latest === undefined ? Option.none() : Option.some(latest),
              );
            },
            appendCommitted: (auth) =>
              Effect.sync(() => {
                authHistory.push(auth);
              }),
          },
          activationIntents: {
            insertPending: (intent) =>
              Effect.sync(() => {
                activations.push({
                  projectId: intent.projectId,
                  workspaceId: intent.workspaceId,
                  resourceBoundaryRevision: intent.resourceBoundaryRevision,
                });
              }),
          },
        },
        {
          projectId,
          directoryPath: "/srv/arbor/canonical-repo-v2",
          expectedRevision: parse(Revision)(1),
          confirmRebind: true,
          authorized: true,
          actor,
          principal: parse(Principal)("user:operator"),
          commandId: parse(CommandId)(
            "cmd_018f2b3c-4d5e-7abc-8def-0123456789a2",
          ),
          issuedAt: "2026-01-02T00:00:00.000Z",
        },
      ),
    );
    expect(rebound.ok).toBe(true);
    expect(order).toEqual(["fs.prepareProjectDirectory", "tx.begin"]);
    expect(activations).toEqual([
      {
        projectId,
        workspaceId,
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
      },
    ]);
    expect(authHistory).toHaveLength(2);
    const reSigned = authHistory[1] as GrantedWorkspaceSandboxAuthorization;
    expect(reSigned.authorizationRevision).toBe(2);
    expect(reSigned.resourceBoundaryRevision).toBe(1);
    const ws = h.workspacesMap.get(workspaceId);
    expect(ws).toBeDefined();
    if (ws === undefined) return;
    const resolved = resolveWorkspaceSandboxAuthorization({
      projectId,
      workspaceId,
      now: "2026-01-02T00:00:01.000Z",
      heads: [reSigned],
      workspaces: [ws],
    });
    expect(resolved._tag).toBe("Authorized");
  });
});
