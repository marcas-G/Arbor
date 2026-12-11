import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentActionHandlerInput } from "@arbor/agent-runtime";
import { CommandGateway, semanticRequestFingerprint } from "@arbor/application";
import {
  Actor,
  CommandId,
  ContextEpochNumber,
  createSession,
  createWorkspace,
  type Execution,
  ExecutionId,
  LeaseGeneration,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  SessionRepository,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

const P = "01950000-0000-7000-8000-00000000b1";

export const WAVE_A_IDS = {
  PROJ: parse(ProjectId)(`prj_${P}00`),
  ROOT_WS: parse(WorkspaceId)(`ws_${P}01`),
  L1_WS: parse(WorkspaceId)(`ws_${P}02`),
  L4_WS: parse(WorkspaceId)(`ws_${P}04`),
  ROOT_SES: parse(SessionId)(`ses_${P}01`),
  L1_SES: parse(SessionId)(`ses_${P}02`),
  L4_SES: parse(SessionId)(`ses_${P}04`),
  EXEC_ROOT: parse(ExecutionId)(`exe_${P}01`),
  EXEC_L1: parse(ExecutionId)(`exe_${P}02`),
  EXEC_L4: parse(ExecutionId)(`exe_${P}04`),
  L1_CREATE_CMD: parse(CommandId)(`cmd_${P}10`),
  NOW: "2026-12-11T10:00:00.000Z",
} as const;

export type WaveAProposePayload = Extract<
  AgentActionHandlerInput["action"],
  { readonly _tag: "ProposeChildWorkspace" }
>["proposal"];

export const waveADraftDef = (
  purpose: string,
  includes: ReadonlyArray<string>,
) => ({
  purpose,
  ownedResponsibilities: [purpose],
  obligations: [],
  includes: [...includes],
  excludes: [],
  interfaces: [],
});

export const makeWaveAExec = (
  executionId: ExecutionId,
  workspaceId: WorkspaceId,
  sessionId: SessionId,
): Execution => ({
  executionId,
  projectId: WAVE_A_IDS.PROJ,
  workspaceId,
  binding: {
    _tag: "WorkspaceExecution",
    workspaceId,
    focus: { _tag: "Coordination" },
  },
  sessionId,
  admittedAt: WAVE_A_IDS.NOW,
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
});

export const makeWaveAProposal = (
  name: string,
  includes: ReadonlyArray<string>,
  path: string,
  extra: Partial<WaveAProposePayload> = {},
): WaveAProposePayload => ({
  name,
  rationale: `Own ${name}`,
  responsibilityDraft: waveADraftDef(`Own ${name}`, includes),
  resourceBoundaryDraft: { addresses: [{ _tag: "FileTree", path }] },
  ...extra,
});

export const makeWaveAProposeInput = (
  execution: Execution,
  proposal: WaveAProposePayload,
): AgentActionHandlerInput => ({
  action: { _tag: "ProposeChildWorkspace", proposal },
  invocation: {
    providerTurnId: `ptn_${P}99` as never,
    outputPosition: 0,
    callRef: `call_${proposal.name}`,
    toolName: "propose_workspace",
    argumentsJson: JSON.stringify(proposal),
  },
  execution,
  context: {
    _tag: "ExecutionOrigin",
    principal: parse(Principal)(`workspace:${String(execution.workspaceId)}`),
    executionId: execution.executionId,
    fencingGeneration: parse(LeaseGeneration)(0),
  },
});

export const initWaveAGitRepo = (repoDir: string): void => {
  mkdirSync(join(repoDir, "src", "auth", "tokens"), { recursive: true });
  writeFileSync(
    join(repoDir, "src", "auth", "service.ts"),
    "export const version = 1;\n",
  );
  writeFileSync(
    join(repoDir, "src", "auth", "tokens", "index.ts"),
    "export const token = 'v1';\n",
  );
  for (const args of [
    ["init"],
    ["config", "user.email", "test@arbor.local"],
    ["config", "user.name", "Arbor Test"],
    ["add", "."],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
  }
};

export const seedWaveARootWorkspace = (repoDir: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const tx = yield* TransactionPort;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    const rev0 = parse(Revision)(0);
    const rRev1 = parse(ResponsibilityRevision)(1);
    const bRev1 = parse(ResourceBoundaryRevision)(1);
    yield* tx.transact(
      Effect.gen(function* () {
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        yield* sql.unsafe(
          `INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at)
           VALUES (?, 'Wave A', ?, '{}', 0, '{}', 'env:local', 'Open', 1, ?, ?)`,
          [WAVE_A_IDS.PROJ, WAVE_A_IDS.ROOT_WS, WAVE_A_IDS.NOW, WAVE_A_IDS.NOW],
        );
        yield* sessions.create(
          createSession({
            sessionId: WAVE_A_IDS.ROOT_SES,
            binding: {
              _tag: "WorkspacePrimary",
              workspaceId: WAVE_A_IDS.ROOT_WS,
            },
            contextEpoch: parse(ContextEpochNumber)(0),
          }),
        );
        yield* workspaces.create(
          createWorkspace({
            workspaceId: WAVE_A_IDS.ROOT_WS,
            projectId: WAVE_A_IDS.PROJ,
            parentWorkspaceId: null,
            name: "root",
            responsibilityDefinition: waveADraftDef("Root", ["**"]),
            responsibilityRevision: rRev1,
            resourceBoundary: {
              basisResponsibilityRevision: rRev1,
              addresses: [{ _tag: "FileTree", path: repoDir }],
            },
            resourceBoundaryRevision: bRev1,
            agentBinding: responsibilityBound(WAVE_A_IDS.ROOT_WS),
            primarySessionId: WAVE_A_IDS.ROOT_SES,
            workspacePolicy: makeWorkspacePolicy(),
            workspacePolicyRevision: rev0,
            revision: rev0,
            depth: 0,
            responsibilityScope: { allowedWriteGlobs: ["**"] },
            isolationRoot: {
              _tag: "ProjectRootDirect",
              hostRealPath: repoDir,
            },
          }),
        );
      }),
    );
  });

export const createWaveAL1Workspace = (repoDir: string) =>
  Effect.gen(function* () {
    const gateway = yield* CommandGateway;
    const workspaces = yield* WorkspaceRepository;
    const permissions = yield* WorkspacePermissionStore;
    const tx = yield* TransactionPort;
    const rev0 = parse(Revision)(0);
    const rRev1 = parse(ResponsibilityRevision)(1);
    const bRev1 = parse(ResourceBoundaryRevision)(1);
    const userLocal = parse(Principal)("user:local");
    const l1Payload = {
      parentWorkspaceId: WAVE_A_IDS.ROOT_WS,
      workspaceId: WAVE_A_IDS.L1_WS,
      primarySession: {
        sessionId: WAVE_A_IDS.L1_SES,
        contextEpoch: parse(ContextEpochNumber)(0),
      },
      name: "auth-domain",
      responsibilityDefinition: waveADraftDef("Auth domain", ["src/auth/**"]),
      responsibilityRevision: rRev1,
      resourceBoundary: {
        basisResponsibilityRevision: rRev1,
        addresses: [{ _tag: "FileTree" as const, path: repoDir }],
      },
      resourceBoundaryRevision: bRev1,
      agentBinding: responsibilityBound(WAVE_A_IDS.L1_WS),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: rev0,
      revision: rev0,
      responsibilityScope: { allowedWriteGlobs: ["src/auth/**"] },
    };
    const receipt = yield* gateway.execute(
      {
        commandType: "CreateChildWorkspace",
        commandId: WAVE_A_IDS.L1_CREATE_CMD,
        projectId: WAVE_A_IDS.PROJ,
        actor: parse(Actor)("user:local"),
        issuedAt: WAVE_A_IDS.NOW,
        payload: l1Payload,
      },
      {
        _tag: "System",
        principal: userLocal,
        causationRef: "wave-a-test-l1-create",
      },
      {
        _tag: "CreateChildWorkspaceAuthority",
        principal: userLocal,
        commandId: WAVE_A_IDS.L1_CREATE_CMD,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "CreateChildWorkspace",
          projectId: WAVE_A_IDS.PROJ,
          actor: parse(Actor)("user:local"),
          schemaVersion: "1",
          payload: l1Payload,
        }),
        projectId: WAVE_A_IDS.PROJ,
        parentWorkspaceId: WAVE_A_IDS.ROOT_WS,
      },
    );
    if (receipt.resolution._tag !== "Committed") {
      throw new Error("Expected L1 CreateChildWorkspace to commit");
    }
    const l1Opt = yield* tx.transact(workspaces.findById(WAVE_A_IDS.L1_WS));
    if (
      Option.isNone(l1Opt) ||
      l1Opt.value.isolationRoot?._tag !== "IsolatedGitWorktree"
    ) {
      throw new Error("Expected L1 IsolatedGitWorktree");
    }
    const existingMode = yield* tx.transact(
      permissions.getMode(WAVE_A_IDS.L1_WS),
    );
    const curRev = Option.isSome(existingMode)
      ? existingMode.value.revision
      : 0;
    yield* tx.transact(
      permissions.setMode({
        record: {
          workspaceId: WAVE_A_IDS.L1_WS,
          projectId: WAVE_A_IDS.PROJ,
          mode: "Plan",
          humanLocked: false,
          revision: curRev + 1,
          updatedAt: WAVE_A_IDS.NOW,
          updatedBy: userLocal,
          reason: "narrow L1 to Plan",
        },
        expectedRevision: curRev,
      }),
    );
    return {
      l1Workspace: l1Opt.value,
      l1Tree: l1Opt.value.isolationRoot.worktreePath,
    };
  });
