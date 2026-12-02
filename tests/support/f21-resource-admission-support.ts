import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  buildSingleWorkspaceLayer,
  type SingleWorkspaceServices,
} from "../../apps/single-workspace/src/composition.js";
import type {
  HostProjectResourceProfileConfig,
  makeProjectResourceProfilePort,
} from "../../apps/single-workspace/src/settings/project-resource-profiles.js";
import { externalContext } from "../../apps/single-workspace/src/transport/auth.js";
import { makeExternalSubmissionFromServices } from "../../apps/single-workspace/src/transport/composition.js";
import type { CreateProjectPayload } from "../../packages/application/src/index.js";
import {
  Actor,
  CommandId,
  ContextEpochNumber,
  makeProjectPolicy,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "../../packages/domain/dist/index.js";

export const HUMAN = parse(Principal)("user:test");
export const ACTOR = parse(Actor)("user:test");
export const issuedAt = "2026-10-10T00:00:00.000Z";

export interface RequestIds {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly commandId: CommandId;
}

export const ids = (suffix: string): RequestIds => ({
  projectId: parse(ProjectId)(
    `prj_018f2b3c-4d5e-7abc-8def-0123456789${suffix}`,
  ),
  workspaceId: parse(WorkspaceId)(
    `ws_018f2b3c-4d5e-7abc-8def-0123456789${suffix}`,
  ),
  sessionId: parse(SessionId)(
    `ses_018f2b3c-4d5e-7abc-8def-0123456789${suffix}`,
  ),
  commandId: parse(CommandId)(
    `cmd_018f2b3c-4d5e-7abc-8def-0123456789${suffix}`,
  ),
});

export const definition = {
  purpose: "F21 resource admission",
  ownedResponsibilities: [],
  obligations: [],
  includes: [],
  excludes: [],
  interfaces: [],
};

export const payload = (
  request: RequestIds,
  resourceSelection: CreateProjectPayload["rootWorkspace"]["resourceSelection"],
): CreateProjectPayload => ({
  name: "F21 resource project",
  revision: parse(Revision)(0),
  projectPolicy: makeProjectPolicy(),
  projectPolicyRevision: parse(Revision)(0),
  defaultConfiguration: {},
  environmentRef: "local",
  rootWorkspaceId: request.workspaceId,
  primarySession: {
    sessionId: request.sessionId,
    contextEpoch: parse(ContextEpochNumber)(0),
  },
  rootWorkspace: {
    name: "root",
    responsibilityDefinition: definition,
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceSelection,
    agentBinding: responsibilityBound(request.workspaceId),
    workspacePolicy: makeWorkspacePolicy(),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
  },
});

export const rawEnvelope = (request: RequestIds, requestPayload: unknown) => ({
  commandType: "CreateProject",
  commandId: request.commandId,
  projectId: request.projectId,
  actor: ACTOR,
  issuedAt,
  payload: requestPayload,
});

export const hostProfile = (
  directory: string,
  version: string,
): HostProjectResourceProfileConfig => ({
  resourceProfileRef: "project-root",
  version,
  displayName: "F21 test workspace",
  directory,
});

export const runWith = <A>(
  databaseFile: string,
  projectResourceProfiles: ReturnType<typeof makeProjectResourceProfilePort>,
  program: Effect.Effect<A, unknown, SingleWorkspaceServices>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        program,
        buildSingleWorkspaceLayer({
          databaseFile,
          projectResourceProfiles,
          governance: { authenticatedHumans: [HUMAN], directParentOf: [] },
        }),
      ),
    ),
  ) as Promise<A>;

export const submit = (request: RequestIds, requestPayload: unknown) =>
  Effect.gen(function* () {
    const submission = yield* makeExternalSubmissionFromServices({
      authenticatedHumans: [HUMAN],
      directParentOf: [],
    });
    return yield* submission.submit(
      HUMAN,
      externalContext(HUMAN),
      rawEnvelope(request, requestPayload),
    );
  });

export const readCounts = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const rows = yield* sql.unsafe<{
    projects: number;
    workspaces: number;
    sessions: number;
    events: number;
    claims: number;
    receipts: number;
    activationIntents: number;
  }>(`SELECT
       (SELECT COUNT(*) FROM projects) AS projects,
       (SELECT COUNT(*) FROM workspaces) AS workspaces,
       (SELECT COUNT(*) FROM sessions) AS sessions,
       (SELECT COUNT(*) FROM domain_events) AS events,
       (SELECT COUNT(*) FROM resource_ownership WHERE released_at IS NULL) AS claims,
       (SELECT COUNT(*) FROM commands) AS receipts,
       (SELECT COUNT(*) FROM workspace_resource_activation_intents) AS activationIntents`);
  return rows[0];
});
