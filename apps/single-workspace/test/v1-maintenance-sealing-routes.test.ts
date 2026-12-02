import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ContextEpochNumber,
  makeProjectPolicy,
  makeWorkspacePolicy,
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
} from "@arbor/domain";
import {
  ProjectDirectory,
  ProjectRepository,
  ProjectResourceProfilePort,
  SessionRepository,
  TransactionPort,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { migrateUserDatabase } from "../src/maintenance/user-db-migrator.js";
import { TransportBoundary } from "../src/production.js";
import { makeHostProjectDirectories } from "../src/settings/project-directories.js";
import { startWebTransport } from "../src/transport/server.js";

const tempDirs: string[] = [];

const makeScratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(process.cwd(), `.tmp-v1-wave5-${prefix}-`));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("/api/v1/* Wave 5 sealing, replacement, rebind, and maintenance routes", () => {
  it("handles seal, replacement, rebind, backups, blob scan/recover, and manual version-check over HTTP", async () => {
    const dir = makeScratchDir("http");
    const dbFile = join(dir, "arbor.db");
    const blobRoot = `${dbFile}.blobs`;
    const repoDir = join(dir, "target-repo");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(blobRoot, { recursive: true, mode: 0o700 });

    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-0123456789ab",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789ab",
    );
    const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789ab");
    const sessionId = parse(SessionId)(
      "ses_018f2b3c-4d5e-7abc-8def-0123456789ab",
    );

    const payloadBytes = Buffer.from("blob-for-route-recovery", "utf8");
    const digest = createHash("sha256").update(payloadBytes).digest("hex");
    writeFileSync(join(blobRoot, digest), payloadBytes, { mode: 0o600 });

    const layer = buildSingleWorkspaceLayer({
      databaseFile: dbFile,
      projectDirectories: makeHostProjectDirectories({
        registryDirectory: `${dbFile}.project-directories`,
      }),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const projects = yield* ProjectRepository;
            const workspaces = yield* WorkspaceRepository;
            const sessions = yield* SessionRepository;
            const works = yield* WorkRepository;
            const sql = yield* SqlClient;
            const projectDirectory = yield* ProjectDirectory;
            const projectResourceProfiles = yield* ProjectResourceProfilePort;

            yield* tx.transact(
              Effect.gen(function* () {
                yield* projects.create({
                  projectId,
                  name: "Legacy Route Project",
                  rootWorkspaceId: workspaceId,
                  projectPolicy: makeProjectPolicy({}),
                  projectPolicyRevision: parse(Revision)(0),
                  defaultConfiguration: {},
                  environmentRef: "env:local",
                  resourceSource: { _tag: "LegacyUnknown" },
                  lifecycle: "Open",
                  revision: parse(Revision)(0),
                });
                yield* workspaces.create({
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
                    basisResponsibilityRevision: parse(ResponsibilityRevision)(
                      0,
                    ),
                    addresses: [],
                  },
                  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
                  agentBinding: responsibilityBound(workspaceId),
                  primarySessionId: sessionId,
                  currentWorkId: null,
                  workspacePolicy: makeWorkspacePolicy({}),
                  workspacePolicyRevision: parse(Revision)(0),
                  lifecycle: "Active",
                  revision: parse(Revision)(0),
                });
                yield* sessions.create({
                  sessionId,
                  binding: { _tag: "WorkspacePrimary", workspaceId },
                  contextEpoch: parse(ContextEpochNumber)(0),
                  entries: [],
                  checkpoints: [],
                  providerContinuation: { state: null },
                  modelContinuation: null,
                });
                yield* works.create({
                  workId,
                  projectId,
                  workspaceId,
                  objective: "route objective",
                  why: "why",
                  constraints: [],
                  completionExpectation: "done",
                  verificationMission: {
                    goal: "g",
                    criteria: [],
                    riskRequirements: [],
                  },
                  provenance: { predecessorWorkId: null, reason: "initial" },
                  lifecycle: "Open",
                  revision: parse(WorkRevision)(0),
                });
                yield* workspaces.selectCurrentWorkIfRevision(
                  workspaceId,
                  parse(Revision)(0),
                  workId,
                  parse(Revision)(1),
                );
                yield* sql.unsafe(
                  "INSERT INTO artifacts (artifact_id, kind, blob_ref, byte_size, content_hash, invocation_id, execution_id, created_at) VALUES ('art_http_1', 'output', ?, ?, ?, NULL, NULL, '2026-11-29T08:00:00Z')",
                  [digest, payloadBytes.byteLength, digest],
                );
              }),
            );

            const boundary = yield* TransportBoundary;
            const handle = yield* Effect.promise(() =>
              startWebTransport({
                http: boundary.http,
                webSocket: boundary.webSocket,
                authenticator: boundary.authenticator,
                authenticatorConfigured: boundary.authenticatorConfigured,
                sql,
                projectDirectory,
                projectResourceProfiles,
                projectDirectories: makeHostProjectDirectories({
                  registryDirectory: `${dbFile}.project-directories`,
                }),
                databaseFile: dbFile,
                blobRoot,
                port: 0,
                host: "127.0.0.1",
              }),
            );
            yield* Effect.promise(async () => {
              const { port, close } = handle;
              try {
                const base = `http://127.0.0.1:${port}`;
                const jsonPost = (path: string, body?: unknown) =>
                  fetch(`${base}${path}`, {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      origin: base,
                    },
                    ...(body === undefined
                      ? {}
                      : { body: JSON.stringify(body) }),
                  });

                // 1. Create backup via POST /api/v1/maintenance/backups
                const createBackupRes = await jsonPost(
                  "/api/v1/maintenance/backups",
                  { label: "http-manual" },
                );
                expect(createBackupRes.status).toBe(200);
                const createdBackupJson = (await createBackupRes.json()) as {
                  ok: true;
                  body: { backupId: string; kind: string };
                };
                expect(createdBackupJson.ok).toBe(true);
                expect(createdBackupJson.body.kind).toBe("manual");

                // 2. List backups via GET /api/v1/maintenance/backups
                const listRes = await fetch(
                  `${base}/api/v1/maintenance/backups`,
                );
                expect(listRes.status).toBe(200);
                const listJson = (await listRes.json()) as {
                  ok: true;
                  body: { backups: Array<{ backupId: string }> };
                };
                expect(
                  listJson.body.backups.some(
                    (b) => b.backupId === createdBackupJson.body.backupId,
                  ),
                ).toBe(true);

                // 3. Delete blob, scan & recover via HTTP
                unlinkSync(join(blobRoot, digest));
                const scanRes = await jsonPost(
                  "/api/v1/maintenance/blobs/scan",
                );
                expect(scanRes.status).toBe(200);
                const scanJson = (await scanRes.json()) as {
                  ok: true;
                  body: { missingBlobRefs: string[]; recoverable: boolean };
                };
                expect(scanJson.body.missingBlobRefs).toEqual([digest]);
                expect(scanJson.body.recoverable).toBe(true);

                const recoverRes = await jsonPost(
                  "/api/v1/maintenance/blobs/recover",
                  { backupId: createdBackupJson.body.backupId },
                );
                expect(recoverRes.status).toBe(200);
                const scanAfter = await jsonPost(
                  "/api/v1/maintenance/blobs/scan",
                );
                expect(
                  (
                    (await scanAfter.json()) as {
                      body: { missingBlobRefs: string[] };
                    }
                  ).body.missingBlobRefs,
                ).toEqual([]);

                // 4. Manual version-check
                const verRes = await jsonPost(
                  "/api/v1/maintenance/version-check",
                );
                expect(verRes.status).toBe(200);
                const verJson = (await verRes.json()) as {
                  ok: true;
                  body: { manualOnly: boolean };
                };
                expect(verJson.body.manualOnly).toBe(true);

                // 5. Seal work & create replacement work
                const sealRes = await jsonPost(`/api/v1/works/${workId}/seal`, {
                  reasonCode: "WorkIntegrityCorrupted",
                  auditSummary: "sealed via v1 API",
                });
                expect(sealRes.status).toBe(200);

                const badReplace = await jsonPost(
                  `/api/v1/works/${workId}/replacement`,
                  {
                    sealedWorkId: workId,
                    confirmFromSealed: false,
                  },
                );
                expect(badReplace.status).toBe(400);

                const replaceRes = await jsonPost(
                  `/api/v1/works/${workId}/replacement`,
                  {
                    sealedWorkId: workId,
                    objective: "replacement from HTTP",
                    confirmFromSealed: true,
                  },
                );
                expect(replaceRes.status).toBe(200);
                const replaceJson = (await replaceRes.json()) as {
                  ok: true;
                  body: { workId: string; replacedSealedWorkId: string };
                };
                expect(replaceJson.body.replacedSealedWorkId).toBe(workId);
                expect(replaceJson.body.workId).toMatch(/^wrk_/u);

                // 6. Rebind project directory
                const rebindRes = await jsonPost(
                  `/api/v1/projects/${projectId}/rebind`,
                  {
                    directoryPath: repoDir,
                    expectedRevision: 0,
                    confirmRebind: true,
                  },
                );
                expect(rebindRes.status).toBe(200);
                const rebindJson = (await rebindRes.json()) as {
                  ok: true;
                  body: { projectId: string; revision: number };
                };
                expect(rebindJson.body.projectId).toBe(projectId);
                expect(rebindJson.body.revision).toBe(1);

                // 7. Unknown /api/v1/* returns 404 transport/not-found
                const missingRes = await fetch(`${base}/api/v1/does-not-exist`);
                expect(missingRes.status).toBe(404);
              } finally {
                await close();
              }
            });
          }),
          layer,
        ),
      ),
    );
  }, 120_000);
});
