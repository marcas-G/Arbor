import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildSingleWorkspaceLayer,
  TransportBoundary,
} from "../../../apps/single-workspace/src/index.js";
import { makeProjectResourceProfilePort } from "../../../apps/single-workspace/src/settings/project-resource-profiles.js";
import {
  makeLocalAuthenticator,
  makeStaticAuthenticator,
} from "../../../apps/single-workspace/src/transport/auth.js";
import { viewQueryFaceFromPort } from "../../../apps/single-workspace/src/transport/composition.js";
import { createConversationProgressHub } from "../../../apps/single-workspace/src/transport/conversation-progress.js";
import { makeTransportCore } from "../../../apps/single-workspace/src/transport/core.js";
import {
  type HttpShell,
  makeHttpShell,
} from "../../../apps/single-workspace/src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../../../apps/single-workspace/src/transport/server.js";
import { makeWebSocketShell } from "../../../apps/single-workspace/src/transport/websocket.js";
import {
  Principal,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
} from "../../../packages/domain/src/index.js";
import {
  ProjectDirectory,
  ProjectionQueryPort,
  ProjectResourceProfilePort,
  TransactionPort,
  WorkspaceRepository,
} from "../../../packages/ports/src/index.js";
import {
  p7Project,
  p7RootWorkspace,
  p7SeedProject,
} from "../../support/consumer-harness.js";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../support/schema44-database.js";
import {
  insertPendingHumanMessage,
  probeUnsupportedViewMethods,
  qualifyAuthenticatedWebSocket,
  qualifyLoopbackWebSocket,
  queryViewObservation,
  readCatalogObservation,
  readProgressObservation,
  readProjectsObservation,
  requestSimpleObservation,
  type ViewObservationContext,
  wrapTracedProgressHub,
} from "../support/view-read-auth-boundary-helpers.js";

const handles: WebTransportHandle[] = [];
const directories: string[] = [];
let schema44Factory: Awaited<
  ReturnType<typeof createCurrentSchemaTestDatabaseFactory>
>;
beforeAll(async () => {
  schema44Factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "p12-view-auth-template-",
  });
}, 120_000);

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});
afterAll(() => schema44Factory.cleanup());

const itWithSchema44Database = (
  name: string,
  body: Parameters<typeof withSchema44TestDatabase>[1],
) => it(name, () => withSchema44TestDatabase(schema44Factory, body), 120_000);

describe("pending P12 view read authentication boundary", () => {
  itWithSchema44Database(
    "denies remote unauthenticated/foreign reads without hiding local authorized paths",
    async (database) => {
      let projectionReads = 0;
      let projectDirectoryReads = 0;
      let progressSubscriptions = 0;
      const directory = mkdtempSync(join(tmpdir(), "p12-view-read-auth-"));
      directories.push(directory);
      const resourceDirectory = join(directory, "canonical-host-resource");
      mkdirSync(resourceDirectory);
      const canonicalPath = realpathSync(resourceDirectory);
      const localPrincipal = parse(Principal)("user:local");
      const foreignPrincipal = parse(Principal)("user:foreign");
      const authenticator = makeStaticAuthenticator({
        "valid-local-token": localPrincipal,
        "foreign-user-token": foreignPrincipal,
      });
      const app = buildSingleWorkspaceLayer({
        databaseFile: database.databaseFilename,
        blobRoot: join(directory, "blobs"),
        authenticator,
        projectResourceProfiles: makeProjectResourceProfilePort([]),
      });

      const report = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* p7SeedProject;
              const sql = yield* SqlClient;
              const tx = yield* TransactionPort;
              const workspaces = yield* WorkspaceRepository;
              const projection = yield* ProjectionQueryPort;
              const projectDirectory = yield* ProjectDirectory;
              const profiles = yield* ProjectResourceProfilePort;
              const boundary = yield* TransportBoundary;
              const queryFace = viewQueryFaceFromPort(projection);
              const tracedQueryFace = {
                query: (...args: Parameters<typeof queryFace.query>) => {
                  projectionReads += 1;
                  return queryFace.query(...args);
                },
              } as typeof queryFace;
              const tracedProjectDirectory = {
                list: () => {
                  projectDirectoryReads += 1;
                  return projectDirectory.list();
                },
              } as typeof projectDirectory;
              const tracedProgressHub = wrapTracedProgressHub(
                createConversationProgressHub(),
                () => {
                  progressSubscriptions += 1;
                },
              );

              const progressMessageId =
                "msg_018f2b3c-4d5e-7abc-8def-0123456789c2";
              yield* insertPendingHumanMessage(sql, {
                messageId: progressMessageId,
                projectId: String(p7Project),
                rootWorkspaceId: String(p7RootWorkspace),
                bodyRef: "blob_test_progress",
                commandId: "cmd_018f2b3c-4d5e-7abc-8def-0123456789c2",
                fingerprint: "test-progress-fingerprint",
              });

              yield* tx.transact(
                workspaces.updateResourceBoundaryIfRevision(
                  p7RootWorkspace,
                  parse(Revision)(0),
                  {
                    basisResponsibilityRevision: parse(ResponsibilityRevision)(
                      0,
                    ),
                    addresses: [{ _tag: "FileTree", path: canonicalPath }],
                  },
                  parse(ResourceBoundaryRevision)(1),
                  parse(Revision)(1),
                ),
              );

              const localHttp = makeHttpShell(
                makeTransportCore({
                  views: tracedQueryFace,
                  authenticator: makeLocalAuthenticator(),
                  submission: boundary.submission,
                }),
              );
              const authenticatedHttp = makeHttpShell(
                makeTransportCore({
                  views: tracedQueryFace,
                  authenticator,
                  submission: boundary.submission,
                }),
              );
              const authenticatedWebSocket = makeWebSocketShell(
                makeTransportCore({
                  views: tracedQueryFace,
                  authenticator,
                  submission: boundary.submission,
                }),
              );
              const start = (options: {
                readonly http: typeof localHttp;
                readonly host: string;
                readonly webSocket?: typeof boundary.webSocket;
                readonly configuredAuthenticator?: typeof authenticator;
              }) =>
                Effect.promise(() =>
                  startWebTransport({
                    http: options.http,
                    webSocket: options.webSocket ?? boundary.webSocket,
                    authenticatorConfigured:
                      options.configuredAuthenticator !== undefined,
                    conversationProgress: tracedProgressHub,
                    ...(options.configuredAuthenticator === undefined
                      ? {}
                      : { authenticator: options.configuredAuthenticator }),
                    sql,
                    projectDirectory: tracedProjectDirectory,
                    projectResourceProfiles: profiles,
                    host: options.host,
                    port: 0,
                    pollIntervalMs: 60_000,
                  }),
                );

              const remoteWithoutAuth = yield* start({
                http: authenticatedHttp,
                host: "0.0.0.0",
                configuredAuthenticator: authenticator,
              });
              handles.push(remoteWithoutAuth);
              const remoteWithAuth = yield* start({
                http: authenticatedHttp,
                host: "0.0.0.0",
                webSocket: authenticatedWebSocket,
                configuredAuthenticator: authenticator,
              });
              handles.push(remoteWithAuth);
              const localLoopback = yield* start({
                http: localHttp,
                host: "127.0.0.1",
              });
              handles.push(localLoopback);

              const observationContext: ViewObservationContext = {
                canonicalPath,
                rootWorkspaceId: String(p7RootWorkspace),
                projectId: String(p7Project),
                projectName: "p6",
              };
              const query = (
                port: number,
                view: string,
                request: unknown,
                token?: string,
              ) =>
                queryViewObservation(
                  observationContext,
                  port,
                  view,
                  request,
                  token,
                );
              const readProjects = (port: number, token?: string) =>
                readProjectsObservation(observationContext, port, token);
              const readCatalog = (port: number, token?: string) =>
                readCatalogObservation(canonicalPath, port, token);

              const projectionReadsBeforeNoAuthViews = projectionReads;
              const noAuthDetail = yield* query(
                remoteWithoutAuth.port,
                "workspace-detail",
                { workspaceId: p7RootWorkspace },
              );
              const noAuthTree = yield* query(
                remoteWithoutAuth.port,
                "responsibility-tree",
                { projectId: p7Project },
              );
              const noAuthViewSourceCalls =
                projectionReads - projectionReadsBeforeNoAuthViews;
              const projectDirectoryReadsBeforeNoAuth = projectDirectoryReads;
              const noAuthProjects = yield* readProjects(
                remoteWithoutAuth.port,
              );
              const noAuthProjectSourceCalls =
                projectDirectoryReads - projectDirectoryReadsBeforeNoAuth;
              const projectionReadsBeforeConfiguredDenied = projectionReads;
              const missingTokenDetail = yield* query(
                remoteWithAuth.port,
                "workspace-detail",
                { workspaceId: p7RootWorkspace },
              );
              const invalidTokenTree = yield* query(
                remoteWithAuth.port,
                "responsibility-tree",
                { projectId: p7Project },
                "invalid-token",
              );
              const foreignPrincipalDetail = yield* query(
                remoteWithAuth.port,
                "workspace-detail",
                { workspaceId: p7RootWorkspace },
                "foreign-user-token",
              );
              const configuredDeniedViewSourceCalls =
                projectionReads - projectionReadsBeforeConfiguredDenied;
              const projectDirectoryReadsBeforeConfiguredDenied =
                projectDirectoryReads;
              const missingTokenProjects = yield* readProjects(
                remoteWithAuth.port,
              );
              const invalidTokenProjects = yield* readProjects(
                remoteWithAuth.port,
                "invalid-token",
              );
              const foreignPrincipalProjects = yield* readProjects(
                remoteWithAuth.port,
                "foreign-user-token",
              );
              const configuredDeniedProjectSourceCalls =
                projectDirectoryReads -
                projectDirectoryReadsBeforeConfiguredDenied;
              const authorizedDetail = yield* query(
                remoteWithAuth.port,
                "workspace-detail",
                { workspaceId: p7RootWorkspace },
                "valid-local-token",
              );
              const authorizedProjects = yield* readProjects(
                remoteWithAuth.port,
                "valid-local-token",
              );
              const loopbackDetail = yield* query(
                localLoopback.port,
                "workspace-detail",
                { workspaceId: p7RootWorkspace },
              );
              const loopbackProjects = yield* readProjects(localLoopback.port);
              const noAuthCatalog = yield* readCatalog(remoteWithoutAuth.port);
              const authorizedCatalog = yield* readCatalog(
                remoteWithAuth.port,
                "valid-local-token",
              );

              const webSocketQualification =
                yield* qualifyAuthenticatedWebSocket(
                  remoteWithAuth,
                  p7Project,
                  () => projectionReads,
                );

              const progressSubscriptionsBefore = progressSubscriptions;
              const noAuthProgress = yield* readProgressObservation(
                remoteWithoutAuth.port,
                progressMessageId,
              );
              const noAuthProgressSourceCalls =
                progressSubscriptions - progressSubscriptionsBefore;
              const validTokenProgress = yield* readProgressObservation(
                remoteWithAuth.port,
                progressMessageId,
                "valid-local-token",
              );
              const loopbackProgress = yield* readProgressObservation(
                localLoopback.port,
                progressMessageId,
              );

              const unsupportedMethodMatrix =
                yield* probeUnsupportedViewMethods(
                  remoteWithAuth.port,
                  () => projectionReads,
                );

              return {
                noAuthDetail,
                noAuthTree,
                noAuthProjects,
                missingTokenDetail,
                invalidTokenTree,
                foreignPrincipalDetail,
                missingTokenProjects,
                invalidTokenProjects,
                foreignPrincipalProjects,
                authorizedDetail,
                authorizedProjects,
                loopbackDetail,
                loopbackProjects,
                noAuthCatalog,
                authorizedCatalog,
                webSocketQualification,
                noAuthProjectSourceCalls,
                noAuthViewSourceCalls,
                configuredDeniedViewSourceCalls,
                configuredDeniedProjectSourceCalls,
                noAuthProgress,
                noAuthProgressSourceCalls,
                validTokenProgress,
                loopbackProgress,
                unsupportedMethodMatrix,
              };
            }),
            app,
          ),
        ),
      );

      const unauthorized = [
        report.noAuthDetail,
        report.noAuthTree,
        report.noAuthProjects,
        report.missingTokenDetail,
        report.invalidTokenTree,
        report.foreignPrincipalDetail,
        report.missingTokenProjects,
        report.invalidTokenProjects,
        report.foreignPrincipalProjects,
      ];
      expect(report.authorizedDetail).toMatchObject({
        status: 200,
        denied: false,
        canonicalPathReturned: true,
      });
      expect(report.authorizedProjects).toMatchObject({
        status: 200,
        denied: false,
        projectNameReturned: true,
        projectIdReturned: true,
      });
      expect(report.loopbackDetail).toMatchObject({
        status: 200,
        denied: false,
        canonicalPathReturned: true,
      });
      expect(report.loopbackProjects).toMatchObject({
        status: 200,
        denied: false,
        projectNameReturned: true,
        projectIdReturned: true,
      });
      expect(report.noAuthCatalog).toMatchObject({
        status: 401,
        denied: true,
        canonicalPathReturned: false,
      });
      expect(report.authorizedCatalog).toMatchObject({
        status: 200,
        denied: false,
        canonicalPathReturned: false,
      });
      expect(report.validTokenProgress).toMatchObject({
        status: 200,
        denied: false,
        eventStream: true,
      });
      expect(report.loopbackProgress).toMatchObject({
        status: 200,
        denied: false,
        eventStream: true,
      });
      expect({
        unauthorizedObservations: unauthorized.filter(
          (observation) =>
            !observation.denied ||
            observation.canonicalPathReturned ||
            observation.workspaceIdReturned ||
            observation.projectNameReturned ||
            observation.projectIdReturned,
        ).length,
        projectDirectorySourceCalls: report.noAuthProjectSourceCalls,
        noAuthViewSourceCalls: report.noAuthViewSourceCalls,
        configuredDeniedViewSourceCalls: report.configuredDeniedViewSourceCalls,
        configuredDeniedProjectSourceCalls:
          report.configuredDeniedProjectSourceCalls,
        wildcardProgress: {
          status: report.noAuthProgress.status,
          denied: report.noAuthProgress.denied,
          eventStream: report.noAuthProgress.eventStream,
          sourceCalls: report.noAuthProgressSourceCalls,
        },
        webSocketQualification: report.webSocketQualification,
        unsupportedViewMethods: report.unsupportedMethodMatrix,
      }).toEqual({
        unauthorizedObservations: 0,
        projectDirectorySourceCalls: 0,
        noAuthViewSourceCalls: 0,
        configuredDeniedViewSourceCalls: 0,
        configuredDeniedProjectSourceCalls: 0,
        wildcardProgress: {
          status: 401,
          denied: true,
          eventStream: false,
          sourceCalls: 0,
        },
        webSocketQualification: {
          unproved: {
            opened: true,
            message: null,
            queryCalls: 0,
          },
          deniedFrames: [
            {
              opened: true,
              closed: true,
              response: null,
              queryCalls: 0,
            },
            {
              opened: true,
              closed: true,
              response: null,
              queryCalls: 0,
            },
            {
              opened: true,
              closed: true,
              response: null,
              queryCalls: 0,
            },
          ],
          authorized: {
            opened: true,
            response: { kind: "response", ok: true, status: 200 },
            invalidation: { kind: "invalidate" },
            queryCalls: 1,
          },
          commandOnly: {
            opened: true,
            invalidation: null,
            queryCalls: 0,
          },
        },
        unsupportedViewMethods: {
          observations: [
            { method: "GET", status: 400 },
            { method: "PUT", status: 400 },
            { method: "PATCH", status: 400 },
            { method: "DELETE", status: 400 },
            { method: "OPTIONS", status: 400 },
          ],
          sourceCalls: 0,
        },
      });
    },
  );

  itWithSchema44Database(
    "uses explicit local-single-user configuration, not Composition's fallback object, for wildcard reads",
    async (database) => {
      const directory = mkdtempSync(
        join(tmpdir(), "p12-composition-auth-mode-"),
      );
      directories.push(directory);
      const app = buildSingleWorkspaceLayer({
        databaseFile: database.databaseFilename,
        blobRoot: join(directory, "blobs"),
        projectResourceProfiles: makeProjectResourceProfilePort([]),
      });
      let projectListCalls = 0;
      let profileListCalls = 0;
      let viewQueryCalls = 0;
      let progressSubscriptionCalls = 0;

      const report = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* p7SeedProject;
              const sql = yield* SqlClient;
              const boundary = yield* TransportBoundary;
              const projectDirectory = yield* ProjectDirectory;
              const profiles = yield* ProjectResourceProfilePort;
              const fallbackMessageId =
                "msg_018f2b3c-4d5e-7abc-8def-0123456789c3";
              yield* insertPendingHumanMessage(sql, {
                messageId: fallbackMessageId,
                projectId: String(p7Project),
                rootWorkspaceId: String(p7RootWorkspace),
                bodyRef: "blob_test_fallback_progress",
                commandId: "cmd_018f2b3c-4d5e-7abc-8def-0123456789c3",
                fingerprint: "test-fallback-progress-fingerprint",
              });
              const progressHub = wrapTracedProgressHub(
                createConversationProgressHub(),
                () => {
                  progressSubscriptionCalls += 1;
                },
              );
              const http: HttpShell = {
                authorizeSensitiveRead: (authorization) =>
                  boundary.http.authorizeSensitiveRead(authorization),
                handle: (request) => boundary.http.handle(request),
                handleAuthorizedView: (request) => {
                  viewQueryCalls += 1;
                  return boundary.http.handleAuthorizedView(request);
                },
              };
              const tracedProjectDirectory = {
                list: () => {
                  projectListCalls += 1;
                  return projectDirectory.list();
                },
              } as typeof projectDirectory;
              const tracedProfiles = {
                list: () => {
                  profileListCalls += 1;
                  return profiles.list();
                },
              } as typeof profiles;
              const start = (host: string) =>
                Effect.promise(() =>
                  startWebTransport({
                    http,
                    webSocket: boundary.webSocket,
                    // Production's Composition fallback is non-null even when
                    // no authenticator was configured by main/environment.
                    authenticator: boundary.authenticator,
                    authenticatorConfigured: boundary.authenticatorConfigured,
                    conversationProgress: progressHub,
                    sql,
                    projectDirectory: tracedProjectDirectory,
                    projectResourceProfiles: tracedProfiles,
                    host,
                    port: 0,
                    pollIntervalMs: 60_000,
                  }),
                );
              const wildcardAttempt = yield* Effect.exit(start("0.0.0.0"));
              const wildcardCause = Exit.isFailure(wildcardAttempt)
                ? Cause.squash(wildcardAttempt.cause)
                : null;
              const wildcardListenerRejection =
                wildcardCause instanceof Error
                  ? wildcardCause.message
                  : wildcardCause === null
                    ? null
                    : String(wildcardCause);
              if (Exit.isSuccess(wildcardAttempt)) {
                yield* Effect.promise(() => wildcardAttempt.value.close());
              }
              const loopback = yield* start("127.0.0.1");
              handles.push(loopback);

              const observations = yield* Effect.promise(async () => {
                const wildcardSourceCalls = {
                  projectList: projectListCalls,
                  profileList: profileListCalls,
                  viewQuery: viewQueryCalls,
                  progressSubscribe: progressSubscriptionCalls,
                };

                const loopbackProjects = await requestSimpleObservation(
                  loopback.port,
                  "/projects",
                );
                const loopbackViews = await requestSimpleObservation(
                  loopback.port,
                  "/views/responsibility-tree",
                  "POST",
                  { projectId: p7Project },
                );
                const loopbackProgress = await requestSimpleObservation(
                  loopback.port,
                  `/conversation-progress/${fallbackMessageId}`,
                );
                const loopbackCatalog = await requestSimpleObservation(
                  loopback.port,
                  "/project-resources",
                );
                const loopbackSocket = await qualifyLoopbackWebSocket(
                  loopback,
                  p7Project,
                );
                return {
                  wildcardSourceCalls,
                  loopbackProjects,
                  loopbackViews,
                  loopbackProgress,
                  loopbackCatalog,
                  loopbackSocket,
                };
              });

              return {
                compositionFallbackAuthenticatorPresent:
                  boundary.authenticator !== undefined,
                compositionAuthenticatorConfigured:
                  boundary.authenticatorConfigured,
                wildcardListenerRejected: Exit.isFailure(wildcardAttempt),
                wildcardListenerRejection,
                ...observations,
              };
            }),
            app,
          ),
        ),
      );

      expect(report.compositionFallbackAuthenticatorPresent).toBe(true);
      expect(report.compositionAuthenticatorConfigured).toBe(false);
      expect(report.wildcardListenerRejected).toBe(true);
      expect(report.wildcardListenerRejection).toBe(
        "web transport: a non-loopback listener requires an explicitly configured authenticator",
      );
      expect(report.wildcardSourceCalls).toEqual({
        projectList: 0,
        profileList: 0,
        viewQuery: 0,
        progressSubscribe: 0,
      });
      expect(report.loopbackProjects.status).toBe(200);
      expect(report.loopbackViews.status).toBe(200);
      expect(report.loopbackProgress).toMatchObject({
        status: 200,
        eventStream: true,
      });
      expect(report.loopbackCatalog.status).toBe(200);
      expect(report.loopbackSocket).toEqual({
        opened: true,
        response: { kind: "response", ok: true, status: 200 },
        invalidation: { kind: "invalidate" },
      });
    },
  );
});
