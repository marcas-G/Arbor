import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { Effect, Option } from "effect";
import { expect } from "vitest";
import { buildSingleWorkspaceLayer } from "../../../apps/single-workspace/src/composition.js";
import { TransportBoundary } from "../../../apps/single-workspace/src/production.js";
import type { defaultSandboxAuthoritySource } from "../../../apps/single-workspace/src/sandbox/sandbox-authority-default.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../../apps/single-workspace/src/settings/project-resource-profiles.js";
import { makeStaticAuthenticator } from "../../../apps/single-workspace/src/transport/auth.js";
import {
  type AssignWorkPayload,
  activateWorkspaceBoundary,
  CommandGateway,
  type CreateChildWorkspacePayload,
  type CreateProjectPayload,
  semanticRequestFingerprint,
} from "../../../packages/application/src/index.js";
import {
  Actor,
  CommandId,
  ContextEpochNumber,
  type Execution,
  ExecutionId,
  makeProjectPolicy,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "../../../packages/domain/dist/index.js";
import {
  Clock,
  ExecutionRepository,
  IdGenerator,
  OwnershipWriteService,
  ProjectEnvironmentPort,
  TransactionPort,
  WorkspaceRepository,
} from "../../../packages/ports/src/index.js";

const execFileAsync = promisify(execFile);

export const HUMAN = parse(Principal)("user:local");
export const ACTOR_HUMAN = parse(Actor)("user:local");
export const PROJECT_ID = parse(ProjectId)(
  "prj_01960000-0000-7000-8000-000000001601",
);
export const ROOT_WS = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000001602",
);
export const CHILD_WS = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000001603",
);
export const ROOT_SESSION = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000001604",
);
export const CHILD_SESSION = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000001605",
);
export const ROOT_WORK = parse(WorkId)(
  "wrk_01960000-0000-7000-8000-000000001606",
);
export const CHILD_WORK = parse(WorkId)(
  "wrk_01960000-0000-7000-8000-000000001607",
);
export const PARENT_EXEC = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000001608",
);
export const CHILD_EXEC = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000001609",
);

export const cmdId = (suffix: string): CommandId =>
  parse(CommandId)(`cmd_01960000-0000-7000-8000-${suffix.padStart(12, "0")}`);

const emptyResponsibility = {
  purpose: "Workspace sandbox lifecycle acceptance",
  ownedResponsibilities: ["sandbox-verification"],
  obligations: [],
  includes: [],
  excludes: [],
  interfaces: [],
};

export const listActiveSandboxUnitsForPid = async (
  pid: number,
): Promise<ReadonlyArray<string>> => {
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      [
        "--user",
        "list-units",
        "--type=service",
        "--state=running,activating,deactivating",
        "--no-legend",
        "--plain",
        `arbor-sandbox-${pid}-*`,
      ],
      { timeout: 5_000 },
    );
    return stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
};

export const listTmpEntriesMatching = (prefix: string): ReadonlySet<string> => {
  try {
    return new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)),
    );
  } catch {
    return new Set();
  }
};

export const submitExternalCommand = (
  boundary: Effect.Success<typeof TransportBoundary>,
  input: {
    readonly commandType: string;
    readonly commandId: CommandId;
    readonly issuedAt: string;
    readonly payload: unknown;
  },
) =>
  boundary.http.handle({
    method: "POST",
    path: "/commands",
    authorization: "Bearer test-token",
    body: {
      commandType: input.commandType,
      commandId: input.commandId,
      projectId: PROJECT_ID,
      actor: ACTOR_HUMAN,
      issuedAt: input.issuedAt,
      payload: input.payload,
    },
  });

export const buildTestLayer = (input: {
  readonly databaseFile: string;
  readonly projectRoot: string;
  readonly authoritySource: ReturnType<typeof defaultSandboxAuthoritySource>;
}) =>
  buildSingleWorkspaceLayer({
    databaseFile: input.databaseFile,
    projectId: PROJECT_ID,
    processExecutionMode: "NativeOsSupportedOnly",
    ...(input.authoritySource === undefined
      ? {}
      : { trustedHostConfigurationSource: input.authoritySource }),
    projectResourceProfiles: makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({
        ARBOR_PROJECT_ROOT: input.projectRoot,
        ARBOR_PROJECT_PROFILE_VERSION: "1",
      }),
    ),
    authenticator: makeStaticAuthenticator({ "test-token": HUMAN }),
    governance: {
      authenticatedHumans: [HUMAN],
      directParentOf: [
        { workspaceId: ROOT_WS, parentPrincipal: HUMAN },
        { workspaceId: CHILD_WS, parentPrincipal: HUMAN },
      ],
    },
  });

export const buildSeedWorkspacesAndExecutions = (input: {
  readonly childDir: string;
  readonly now: string;
}) =>
  Effect.gen(function* () {
    const boundary = yield* TransportBoundary;
    const gateway = yield* CommandGateway;
    const workspaces = yield* WorkspaceRepository;
    const environment = yield* ProjectEnvironmentPort;
    const ownershipWrite = yield* OwnershipWriteService;
    const clock = yield* Clock;
    const ids = yield* IdGenerator;
    const tx = yield* TransactionPort;
    const executions = yield* ExecutionRepository;

    const projectPayload: CreateProjectPayload = {
      name: "Sandbox Lifecycle Acceptance",
      revision: parse(Revision)(0),
      projectPolicy: makeProjectPolicy(),
      projectPolicyRevision: parse(Revision)(0),
      defaultConfiguration: {},
      environmentRef: "local",
      rootWorkspaceId: ROOT_WS,
      primarySession: {
        sessionId: ROOT_SESSION,
        contextEpoch: parse(ContextEpochNumber)(0),
      },
      rootWorkspace: {
        name: "root",
        responsibilityDefinition: emptyResponsibility,
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceSelection: {
          _tag: "Profile",
          resourceProfileRef: "project-root",
          version: "1",
        },
        agentBinding: responsibilityBound(ROOT_WS),
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
      },
    };
    const createdProject = yield* submitExternalCommand(boundary, {
      commandType: "CreateProject",
      commandId: cmdId("1"),
      issuedAt: input.now,
      payload: projectPayload,
    });
    expect(createdProject).toMatchObject({
      ok: true,
      body: { resolution: "Committed" },
    });

    const childPayload: CreateChildWorkspacePayload = {
      workspaceId: CHILD_WS,
      parentWorkspaceId: ROOT_WS,
      name: "child-sandbox",
      responsibilityDefinition: emptyResponsibility,
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: input.childDir }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: responsibilityBound(CHILD_WS),
      primarySession: {
        sessionId: CHILD_SESSION,
        contextEpoch: parse(ContextEpochNumber)(0),
      },
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
    };
    const childCmdId = cmdId("2");
    const childReceipt = yield* gateway.execute(
      {
        commandType: "CreateChildWorkspace",
        commandId: childCmdId,
        projectId: PROJECT_ID,
        actor: ACTOR_HUMAN,
        issuedAt: input.now,
        payload: childPayload,
      },
      { _tag: "External", principal: HUMAN },
      {
        _tag: "CreateChildWorkspaceAuthority",
        principal: HUMAN,
        commandId: childCmdId,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "CreateChildWorkspace",
          projectId: PROJECT_ID,
          actor: ACTOR_HUMAN,
          schemaVersion: "1",
          payload: childPayload,
        }),
        projectId: PROJECT_ID,
        parentWorkspaceId: ROOT_WS,
      },
    );
    expect(childReceipt.resolution._tag).toBe("Committed");

    // Re-read the committed Child Workspace boundary so ownership claims match
    // the materialized isolated root (matching external-submission post-commit).
    const committedChild = yield* tx.transact(workspaces.findById(CHILD_WS));
    expect(Option.isSome(committedChild)).toBe(true);
    const childWorkspace = Option.getOrThrow(committedChild);
    const committedAddresses = childWorkspace.resourceBoundary.addresses;
    const activated = yield* activateWorkspaceBoundary(
      {
        projectId: PROJECT_ID,
        workspaceId: CHILD_WS,
        resourceBoundaryRevision: childWorkspace.resourceBoundaryRevision,
        addresses: committedAddresses,
      },
      { environment, ownershipWrite, clock, ids },
    );
    expect(activated._tag).toBe("ClaimsWritten");
    const primaryChildPath =
      committedAddresses.find(
        (addr): addr is Extract<typeof addr, { _tag: "FileTree" }> =>
          addr._tag === "FileTree",
      )?.path ?? input.childDir;

    const assignWork = (
      commandId: CommandId,
      workId: WorkId,
      workspaceId: WorkspaceId,
      objective: string,
    ) => {
      const payload: AssignWorkPayload = {
        workId,
        workspaceId,
        expectedWorkspaceRevision: parse(Revision)(0),
        objective,
        why: "Workspace sandbox lifecycle acceptance",
        constraints: [],
        completionExpectation: "Sandbox journey verified",
        verificationMission: {
          goal: objective,
          criteria: [],
          riskRequirements: [],
        },
        provenance: { predecessorWorkId: null, reason: "acceptance" },
        revision: parse(WorkRevision)(0),
      };
      return gateway.execute(
        {
          commandType: "AssignWork",
          commandId,
          projectId: PROJECT_ID,
          actor: ACTOR_HUMAN,
          issuedAt: input.now,
          payload,
        },
        { _tag: "External", principal: HUMAN },
        {
          _tag: "AssignWorkAuthority",
          principal: HUMAN,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "AssignWork",
            projectId: PROJECT_ID,
            actor: ACTOR_HUMAN,
            schemaVersion: "1",
            payload,
          }),
          projectId: PROJECT_ID,
          targetWorkspaceId: workspaceId,
        },
      );
    };
    expect(
      (yield* assignWork(
        cmdId("3"),
        ROOT_WORK,
        ROOT_WS,
        "Root parent control episode",
      )).resolution._tag,
    ).toBe("Committed");
    expect(
      (yield* assignWork(
        cmdId("4"),
        CHILD_WORK,
        CHILD_WS,
        "Child sandboxed execution episode",
      )).resolution._tag,
    ).toBe("Committed");

    const makeExec = (
      executionId: ExecutionId,
      workspaceId: WorkspaceId,
      workId: WorkId,
      sessionId: SessionId,
    ): Execution => ({
      executionId,
      projectId: PROJECT_ID,
      workspaceId,
      binding: workspaceEpisodeExecution(workspaceId, {
        _tag: "WorkEpisode",
        workId,
        targetWorkRevision: parse(WorkRevision)(0),
      }),
      sessionId,
      admittedAt: input.now,
      stopRequestedAt: null,
      state: { status: "Active", settlement: null },
    });
    const parentExecution = makeExec(
      PARENT_EXEC,
      ROOT_WS,
      ROOT_WORK,
      ROOT_SESSION,
    );
    const childExecution = makeExec(
      CHILD_EXEC,
      CHILD_WS,
      CHILD_WORK,
      CHILD_SESSION,
    );
    const leaseExpiresAt = new Date(
      Date.parse(input.now) + 300_000,
    ).toISOString();
    const parentLease = yield* tx.transact(
      Effect.gen(function* () {
        yield* executions.admitExecution(parentExecution);
        yield* executions.admitExecution(childExecution);
        const lease = yield* executions.tryAcquireLease(
          PARENT_EXEC,
          "worker-sandbox-accept",
          "inc-1",
          leaseExpiresAt,
        );
        yield* executions.tryAcquireLease(
          CHILD_EXEC,
          "worker-sandbox-accept",
          "inc-1",
          leaseExpiresAt,
        );
        return lease;
      }),
    );
    expect(Option.isSome(parentLease)).toBe(true);
    return {
      parentExecution,
      childExecution,
      parentGeneration: Option.getOrThrow(parentLease).generation,
      primaryChildPath,
    };
  });
