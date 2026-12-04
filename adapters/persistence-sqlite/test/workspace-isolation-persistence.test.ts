import {
  createSession,
  createWorkspace,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  SessionRepository,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vitest";
import {
  layer,
  runMigrations,
  SessionRepositoryLive,
  TransactionPortLive,
  V11_MIGRATIONS,
  WorkspaceRepositoryLive,
} from "../src/index.js";

const PROJECT = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000010");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000011");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000012");
const ROOT_SES = parse(SessionId)("ses_01950000-0000-7000-8000-000000000013");
const CHILD_SES = parse(SessionId)("ses_01950000-0000-7000-8000-000000000014");

const makeApp = () => {
  const sql = layer({ filename: ":memory:" });
  const clock = Layer.succeed(Clock, {
    now: () => Effect.succeed("2026-12-03T10:00:00.000Z"),
  });
  const infra = Layer.mergeAll(sql, clock);
  return Layer.mergeAll(
    infra,
    Layer.provide(TransactionPortLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
  );
};

describe("WorkspaceRepositoryLive isolation metadata round-trip", () => {
  it.effect(
    "persists and restores isolationRoot, responsibilityScope, and depth without polluting resourceBoundary",
    () =>
      Effect.gen(function* () {
        yield* runMigrations(V11_MIGRATIONS);
        const sql = yield* SqlClient;
        const tx = yield* TransactionPort;
        const workspaces = yield* WorkspaceRepository;
        const sessions = yield* SessionRepository;

        yield* tx.transact(
          Effect.gen(function* () {
            yield* sql.unsafe(
              "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,0,'Open','t','t')",
              [PROJECT, "Test Project", ROOT_WS, "{}", 0, "{}", "local"],
            );
            yield* workspaces.create(
              createWorkspace({
                workspaceId: ROOT_WS,
                projectId: PROJECT,
                parentWorkspaceId: null,
                name: "root",
                responsibilityDefinition: {
                  purpose: "root",
                  ownedResponsibilities: ["root"],
                  obligations: [],
                  includes: [],
                  excludes: [],
                  interfaces: [],
                },
                responsibilityRevision: parse(ResponsibilityRevision)(0),
                resourceBoundary: {
                  basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
                  addresses: [{ _tag: "FileTree", path: "/repo" }],
                },
                resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
                agentBinding: {
                  _tag: "ResponsibilityBoundAgentBinding",
                  workspaceId: ROOT_WS,
                },
                primarySessionId: ROOT_SES,
                workspacePolicy: makeWorkspacePolicy(),
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
                isolationRoot: {
                  _tag: "ProjectRootDirect",
                  hostRealPath: "/repo",
                },
                depth: 0,
              }),
            );
            yield* sessions.create(
              createSession({
                sessionId: ROOT_SES,
                binding: { _tag: "WorkspacePrimary", workspaceId: ROOT_WS },
                contextEpoch: 0 as never,
              }),
            );
            yield* sessions.create(
              createSession({
                sessionId: CHILD_SES,
                binding: { _tag: "WorkspacePrimary", workspaceId: CHILD_WS },
                contextEpoch: 0 as never,
              }),
            );
            yield* workspaces.create(
              createWorkspace({
                workspaceId: CHILD_WS,
                projectId: PROJECT,
                parentWorkspaceId: ROOT_WS,
                name: "child-auth",
                responsibilityDefinition: {
                  purpose: "auth",
                  ownedResponsibilities: ["auth"],
                  obligations: [],
                  includes: ["packages/auth"],
                  excludes: [],
                  interfaces: [],
                },
                responsibilityRevision: parse(ResponsibilityRevision)(0),
                resourceBoundary: {
                  basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
                  addresses: [
                    { _tag: "FileTree", path: "/data/workspaces/child/tree" },
                  ],
                },
                resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
                agentBinding: {
                  _tag: "ResponsibilityBoundAgentBinding",
                  workspaceId: CHILD_WS,
                },
                primarySessionId: CHILD_SES,
                workspacePolicy: makeWorkspacePolicy(),
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
                isolationRoot: {
                  _tag: "IsolatedSnapshotCopy",
                  copyPath: "/data/workspaces/child/tree",
                  baseSnapshotDigest: "b".repeat(64),
                },
                responsibilityScope: {
                  allowedWriteGlobs: ["packages/auth/**"],
                },
                depth: 1,
              }),
            );
          }),
        );

        const loadedChild = yield* tx.transact(workspaces.findById(CHILD_WS));
        expect(Option.isSome(loadedChild)).toBe(true);
        if (Option.isSome(loadedChild)) {
          expect(loadedChild.value.resourceBoundary).toEqual({
            basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
            addresses: [
              { _tag: "FileTree", path: "/data/workspaces/child/tree" },
            ],
          });
          expect(loadedChild.value.isolationRoot).toEqual({
            _tag: "IsolatedSnapshotCopy",
            copyPath: "/data/workspaces/child/tree",
            baseSnapshotDigest: "b".repeat(64),
          });
          expect(loadedChild.value.responsibilityScope).toEqual({
            allowedWriteGlobs: ["packages/auth/**"],
          });
          expect(loadedChild.value.depth).toBe(1);
        }

        // Updating resourceBoundary preserves isolationRoot, responsibilityScope, and depth
        yield* tx.transact(
          workspaces.updateResourceBoundaryIfRevision(
            CHILD_WS,
            parse(Revision)(0),
            {
              basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
              addresses: [
                { _tag: "FileTree", path: "/data/workspaces/child/tree" },
              ],
            },
            parse(ResourceBoundaryRevision)(1),
            parse(Revision)(1),
          ),
        );
        const reloadedAfterUpdate = yield* tx.transact(
          workspaces.findById(CHILD_WS),
        );
        expect(Option.isSome(reloadedAfterUpdate)).toBe(true);
        if (Option.isSome(reloadedAfterUpdate)) {
          expect(reloadedAfterUpdate.value.isolationRoot).toEqual({
            _tag: "IsolatedSnapshotCopy",
            copyPath: "/data/workspaces/child/tree",
            baseSnapshotDigest: "b".repeat(64),
          });
          expect(reloadedAfterUpdate.value.responsibilityScope).toEqual({
            allowedWriteGlobs: ["packages/auth/**"],
          });
          expect(reloadedAfterUpdate.value.depth).toBe(1);
        }
      }).pipe(Effect.provide(makeApp())),
  );
});
