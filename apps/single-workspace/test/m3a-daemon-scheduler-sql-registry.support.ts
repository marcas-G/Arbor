import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextEpochNumber,
  makeProjectPolicy,
  makeWorkspacePolicy,
  type ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  type SessionId,
  type WorkId,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
  type WorkspacePolicy,
} from "@arbor/domain";
import {
  ProjectRepository,
  SessionRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect } from "effect";

export const createScratchTracker = () => {
  const scratchDirs: string[] = [];
  const makePrivateScratch = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), `arbor-m3a-dsr-${prefix}-`));
    scratchDirs.push(dir);
    return dir;
  };
  const cleanupScratchDirs = () => {
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  };
  return { makePrivateScratch, cleanupScratchDirs };
};

export const seedProjectAndRootWorkspace = (input: {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly rootWorkspaceId: WorkspaceId;
  readonly rootWorkspaceName: string;
  readonly sessionId: SessionId;
  readonly currentWorkId?: WorkId | null;
  readonly workspacePolicy?: WorkspacePolicy;
  readonly isolationRoot?: WorkspaceIsolationRoot;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    yield* projects.create({
      projectId: input.projectId,
      name: input.projectName,
      rootWorkspaceId: input.rootWorkspaceId,
      projectPolicy: makeProjectPolicy({}),
      projectPolicyRevision: parse(Revision)(0),
      defaultConfiguration: {},
      environmentRef: "env:local",
      resourceSource: { _tag: "LegacyUnknown" },
      lifecycle: "Open",
      revision: parse(Revision)(0),
    });
    yield* workspaces.create({
      workspaceId: input.rootWorkspaceId,
      projectId: input.projectId,
      parentWorkspaceId: null,
      name: input.rootWorkspaceName,
      responsibilityDefinition: {
        purpose: input.rootWorkspaceName,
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
      agentBinding: responsibilityBound(input.rootWorkspaceId),
      primarySessionId: input.sessionId,
      currentWorkId: input.currentWorkId ?? null,
      workspacePolicy: input.workspacePolicy ?? makeWorkspacePolicy({}),
      workspacePolicyRevision: parse(Revision)(0),
      ...(input.isolationRoot === undefined
        ? {}
        : { isolationRoot: input.isolationRoot }),
      lifecycle: "Active",
      revision: parse(Revision)(0),
    });
    yield* sessions.create({
      sessionId: input.sessionId,
      binding: {
        _tag: "WorkspacePrimary",
        workspaceId: input.rootWorkspaceId,
      },
      contextEpoch: parse(ContextEpochNumber)(0),
      entries: [],
      checkpoints: [],
      providerContinuation: { state: null },
      modelContinuation: null,
    });
  });
