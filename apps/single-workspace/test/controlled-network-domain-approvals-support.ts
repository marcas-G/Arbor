import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Duplex } from "node:stream";
import {
  AuthorityResolverPort,
  CommandGateway,
  decodeExternalCommand,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type CommandReceipt,
  type CommandSubmissionContext,
  ExecutionId,
  type NetworkPolicyV1,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Clock } from "@arbor/ports";
import { Effect, ManagedRuntime } from "effect";
import type {
  CurrentSchemaTestDatabaseFactory,
  Schema42TestDatabase,
} from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/index.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";

export const projectId = parse(ProjectId)(
  "prj_01960000-0000-7000-8000-000000000901",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000902",
);
export const sessionId = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000000903",
);
export const workId = parse(WorkId)("wrk_01960000-0000-7000-8000-000000000904");
export const executionId = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000905",
);
export const humanPrincipal = parse(Principal)("user:local");
export const humanActor = parse(Actor)("user:local");
export const NOW = "2026-12-20T12:00:00.000Z";

export const restrictedEmptyPolicy: NetworkPolicyV1 = {
  version: 1,
  mode: "Restricted",
  destinations: [],
};

const governance = {
  authenticatedHumans: [humanPrincipal],
  directParentOf: [],
};

const humanContext: CommandSubmissionContext = {
  _tag: "External",
  principal: humanPrincipal,
};

let cmdSeq = 1;
export const nextCommandId = () =>
  parse(CommandId)(
    `cmd_01960000-0000-7000-8000-${String(cmdSeq++).padStart(12, "0")}`,
  );

export const seedWorkspaceAndExecution = (databaseFilename: string) => {
  const db = new DatabaseSync(databaseFilename);
  try {
    db.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO projects (
         project_id, name, root_workspace_id, project_policy,
         project_policy_revision, default_configuration, environment_ref,
         lifecycle, revision, created_at, updated_at
       ) VALUES (?, ?, ?, '{}', 0, '{}', 'env:local', 'Open', 0, ?, ?)`,
    ).run(projectId, "Controlled Network E2E", workspaceId, NOW, NOW);

    db.prepare(
      `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
       VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
    ).run(sessionId, workspaceId, NOW);

    db.prepare(
      `INSERT INTO workspaces (
         workspace_id, project_id, parent_workspace_id, name,
         responsibility_definition, responsibility_revision,
         resource_boundary, resource_boundary_revision,
         agent_binding, primary_session_id, current_work_id,
         workspace_policy, workspace_policy_revision, revision, lifecycle,
         created_at, updated_at
       ) VALUES (?, ?, NULL, 'Root', '{}', 0, '{"basisResponsibilityRevision":0,"addresses":[]}', 0,
                 ?, ?, NULL, '{}', 0, 0, 'Active', ?, ?)`,
    ).run(
      workspaceId,
      projectId,
      JSON.stringify({
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId,
      }),
      sessionId,
      NOW,
      NOW,
    );

    db.prepare(
      `INSERT INTO works (
         work_id, project_id, workspace_id, objective, why,
         constraints, completion_expectation, verification_mission,
         provenance, revision, lifecycle, created_at, updated_at
       ) VALUES (?, ?, ?, 'obj', 'why', '[]', 'done',
                 '{"goal":"g","criteria":[],"riskRequirements":[]}',
                 '{"kind":"Human"}', 0, 'Open', ?, ?)`,
    ).run(workId, projectId, workspaceId, NOW, NOW);

    db.prepare(
      `INSERT INTO executions (
         execution_id, project_id, binding_kind, workspace_id, session_id,
         episode_kind, episode_ref, episode_revision, parent_execution_id,
         mission, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at
       ) VALUES (?, ?, 'workspace', ?, ?, 'WorkEpisode', ?, 0, NULL, NULL, ?, NULL, NULL, NULL, NULL)`,
    ).run(executionId, projectId, workspaceId, sessionId, workId, NOW);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
};

export const createMockConnectSocket = (reply = "OK"): Duplex => {
  const sock = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  Object.assign(sock, {
    setTimeout: () => sock,
    setNoDelay: () => sock,
    setKeepAlive: () => sock,
  });
  queueMicrotask(() => {
    sock.emit("connect");
    sock.push(Buffer.from(reply));
    sock.push(null);
  });
  return sock;
};

export const sendProxyRaw = (
  socketPath: string,
  rawRequest: string,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const script =
      "import {createConnection} from 'node:net';" +
      "const c=createConnection({path:process.argv[1]});" +
      "const chunks=[];" +
      "c.on('data',d=>chunks.push(d));" +
      "c.once('error',e=>{process.stderr.write(String(e));process.exit(1);});" +
      "c.once('close',()=>process.stdout.write(Buffer.concat(chunks)));" +
      "c.once('connect',()=>c.write(process.argv[2]));";
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, socketPath, rawRequest],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(Buffer.concat(err).toString("utf8")));
        return;
      }
      resolve(Buffer.concat(out).toString("utf8"));
    });
  });

export const createE2eFixture = async (
  factory: CurrentSchemaTestDatabaseFactory,
) => {
  const dbFixture: Schema42TestDatabase = factory.create();
  seedWorkspaceAndExecution(dbFixture.databaseFilename);

  const appLayer = buildSingleWorkspaceLayer({
    databaseFile: dbFixture.databaseFilename,
    governance,
  });
  const runtime = ManagedRuntime.make(appLayer);

  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    runtime.runPromise(effect as never) as Promise<A>;

  const submitCommand = async (
    commandType: string,
    payload: Record<string, unknown>,
  ): Promise<CommandReceipt<unknown, unknown>> =>
    run(
      Effect.gen(function* () {
        const clock = yield* Clock;
        const resolver = yield* AuthorityResolverPort;
        const gateway = yield* CommandGateway;
        const loadInputs =
          yield* makeFallibleRepositoryInputsLoader(governance);
        const issuedAt = yield* clock.now();
        const envelope = {
          commandId: nextCommandId(),
          commandType,
          projectId,
          actor: humanActor,
          issuedAt,
          payload,
        };
        const decoded = decodeExternalCommand({
          ...envelope,
          actor: String(humanActor),
        });
        if (!decoded.ok) {
          throw new Error(`Invalid test command: ${JSON.stringify(decoded)}`);
        }
        const loaded = yield* loadInputs(envelope as never);
        const authority = yield* resolver.resolve({
          envelope: envelope as never,
          principal: humanPrincipal,
          submissionContext: humanContext,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: commandType as never,
            projectId,
            actor: humanActor,
            schemaVersion: "1",
            payload,
          }),
          canonicalFacts: loaded.canonicalFacts,
          grants: loaded.grants,
          governance: loaded.governance,
          policy: loaded.policy,
        });
        return yield* gateway.execute(
          envelope as never,
          humanContext,
          authority,
        );
      }),
    );

  // Authorize the workspace with Restricted + destinations: [] via real CommandGateway
  const authReceipt = await submitCommand("AuthorizeWorkspaceSandbox", {
    workspaceId,
    expectedAuthorizationRevision: 0,
    expectedResourceBoundaryRevision: 0,
    expectedWorkspacePolicyRevision: 0,
    profile: "WorkspaceWrite",
    providerId: "linux-bwrap",
    networkPolicy: restrictedEmptyPolicy,
    sshAgentForwarding: false,
    expiresAt: null,
    source: { kind: "Human" },
  });
  if (authReceipt.resolution._tag !== "Committed") {
    throw new Error(
      `Failed to seed Restricted sandbox authorization: ${JSON.stringify(authReceipt)}`,
    );
  }

  return {
    dbFixture,
    run,
    submitCommand,
    cleanup: async () => {
      await runtime.dispose();
      dbFixture.cleanup();
    },
  };
};
