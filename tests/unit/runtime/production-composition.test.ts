import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { V10_ATTENTION_CONSUMER_ID } from "../../../adapters/persistence-sqlite/src/index.js";
import {
  buildSingleWorkspaceLayer,
  type SingleWorkspaceServices,
} from "../../../apps/single-workspace/src/composition.js";
import { runDaemonOnce } from "../../../apps/single-workspace/src/main.js";
import {
  ProductionDaemonService,
  TransportBoundary,
} from "../../../apps/single-workspace/src/production.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../../apps/single-workspace/src/settings/project-resource-profiles.js";
import { makeStaticAuthenticator } from "../../../apps/single-workspace/src/transport/auth.js";
import {
  AuthorityResolverPort,
  CommandGateway,
  type CreateProjectPayload,
  RemoteWorkerMediationPort,
  semanticRequestFingerprint,
  type VerifiedCommandAuthority,
} from "../../../packages/application/src/index.js";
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
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "../../../packages/domain/dist/index.js";
import { DEFAULT_MODEL_CATALOG } from "../../../packages/model-context/src/index.js";
import {
  HealthPort,
  PersistenceHealthProbe,
  ProjectionQueryPort,
  ProviderPort,
  RunnableWorkSource,
  ToolCatalogPort,
  TransactionPort,
  WorkWaitStore,
} from "../../../packages/ports/src/index.js";
import { UsageService } from "../../../packages/projection-runtime/src/index.js";
import {
  p7Project,
  p7RootWorkspace,
  p7SeedProject,
} from "../../support/consumer-harness.js";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../support/schema44-database.js";

/**
 * B-6 / B-7 / B-8 — the production composition root is the single runtime:
 *  - B-6: it wires the P7 dependency-aware `RunnableWorkSource`, not the P5
 *    provisional one;
 *  - B-7: it assembles the Authority Resolver, transport boundary, worker
 *    mediation, projection query face, production daemon, observability and
 *    catalog, and provides a runnable daemon entrypoint;
 *  - B-8: it provides the real production `HealthPort` over
 *    `PRAGMA user_version` + T1 recovery state.
 */

const suiteTmp = mkdtempSync(join(tmpdir(), "p12-production-"));
let schema44Factory: Awaited<
  ReturnType<typeof createCurrentSchemaTestDatabaseFactory>
>;
beforeAll(async () => {
  schema44Factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "p12-production-template-",
  });
}, 120_000);
afterAll(() => {
  schema44Factory.cleanup();
  rmSync(suiteTmp, { recursive: true, force: true });
});

const itWithSchema44Database = (
  name: string,
  body: Parameters<typeof withSchema44TestDatabase>[1],
) => it(name, () => withSchema44TestDatabase(schema44Factory, body), 120_000);

const HUMAN = parse(Principal)("user:governance");
const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789f1");
const WORKSPACE = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789f1");
const SESSION = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789f1");
const WORK = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789f1");
const ACTOR = parse(Actor)("user:governance");
const ISSUED_AT = "2026-09-22T00:00:00.000Z";

const createProjectPayload = (): CreateProjectPayload => ({
  name: "Arbor",
  revision: parse(Revision)(0),
  projectPolicy: makeProjectPolicy(),
  projectPolicyRevision: parse(Revision)(0),
  defaultConfiguration: {},
  environmentRef: "local",
  rootWorkspaceId: WORKSPACE,
  primarySession: {
    sessionId: SESSION,
    contextEpoch: parse(ContextEpochNumber)(0),
  },
  rootWorkspace: {
    name: "root",
    responsibilityDefinition: {
      purpose: "p",
      ownedResponsibilities: [],
      obligations: [],
      includes: [],
      excludes: [],
      interfaces: [],
    },
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceSelection: {
      _tag: "Profile",
      resourceProfileRef: "project-root",
      version: "1",
    },
    agentBinding: responsibilityBound(WORKSPACE),
    workspacePolicy: makeWorkspacePolicy(),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
  },
});

const buildLayer = (dbFile: string) =>
  buildSingleWorkspaceLayer({
    databaseFile: dbFile,
    projectId: PROJECT,
    projectResourceProfiles: makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({
        ARBOR_PROJECT_ROOT: dirname(dbFile),
        ARBOR_PROJECT_PROFILE_VERSION: "1",
      }),
    ),
    authenticator: makeStaticAuthenticator({
      "test-token": HUMAN,
      "local-view-token": parse(Principal)("user:local"),
    }),
    governance: { authenticatedHumans: [HUMAN], directParentOf: [] },
  });

const runWith = <A>(
  dbFile: string,
  program: Effect.Effect<A, unknown, SingleWorkspaceServices>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(Effect.provide(program, buildLayer(dbFile))),
  ) as Promise<A>;

describe("production composition (B-6 / B-7 / B-8)", () => {
  it("does not require a P39 primary writer lock for an in-memory composition", () => {
    expect(() =>
      buildSingleWorkspaceLayer({ databaseFile: ":memory:" }),
    ).not.toThrow();
  });

  itWithSchema44Database(
    "B-6: production wires the P7 dependency-aware RunnableWorkSource (a waiting Open work is not runnable)",
    async (database) => {
      const outcome = await runWith(
        database.databaseFilename,
        Effect.gen(function* () {
          yield* p7SeedProject;
          // one Open work on the seeded root workspace
          const gateway = yield* CommandGateway;
          const workPayload = {
            workId: WORK,
            workspaceId: p7RootWorkspace,
            expectedWorkspaceRevision: parse(Revision)(0),
            objective: "b6",
            why: "b6",
            constraints: [],
            completionExpectation: "green",
            verificationMission: {
              goal: "g",
              criteria: [],
              riskRequirements: [],
            },
            provenance: { predecessorWorkId: null, reason: "seed" },
            revision: parse(WorkRevision)(0),
          };
          yield* gateway.execute(
            {
              commandType: "AssignWork",
              commandId: parse(CommandId)(
                "cmd_018f2b3c-4d5e-7abc-8def-0123456789f2",
              ),
              projectId: p7Project,
              actor: ACTOR,
              issuedAt: ISSUED_AT,
              payload: workPayload,
            },
            { _tag: "External", principal: HUMAN },
            {
              _tag: "AssignWorkAuthority",
              principal: HUMAN,
              commandId: parse(CommandId)(
                "cmd_018f2b3c-4d5e-7abc-8def-0123456789f2",
              ),
              semanticRequestFingerprint: semanticRequestFingerprint({
                commandType: "AssignWork",
                projectId: p7Project,
                actor: ACTOR,
                schemaVersion: "1",
                payload: workPayload,
              }),
              projectId: p7Project,
              targetWorkspaceId: p7RootWorkspace,
            } as VerifiedCommandAuthority,
          );

          const source = yield* RunnableWorkSource;
          const before = yield* source.classify(p7RootWorkspace);

          // register an active wait on the Open work
          const tx = yield* TransactionPort;
          const waits = yield* WorkWaitStore;
          yield* tx.transact(
            waits.upsert({
              workId: WORK,
              waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
              registeredAt: "t",
              updatedAt: "t",
            }),
          );
          const after = yield* source.classify(p7RootWorkspace);
          return { before, after };
        }),
      );

      expect(outcome.before.runnable).toContain(WORK);
      // P7 semantics: a waiting Work is excluded from the runnable set (the P5
      // provisional source would have kept it runnable).
      expect(outcome.after.runnable).not.toContain(WORK);
    },
  );

  itWithSchema44Database(
    "B-7/B-8: the composition assembles resolver, transport, worker mediation, daemons, observability, health and catalog",
    async (database) => {
      const outcome = await runWith(
        database.databaseFilename,
        Effect.gen(function* () {
          const health = yield* HealthPort;
          const beforeStartup = yield* health.readiness();

          const resolver = yield* AuthorityResolverPort;
          const mediation = yield* RemoteWorkerMediationPort;
          const query = yield* ProjectionQueryPort;
          const boundary = yield* TransportBoundary;
          const usage = yield* UsageService;
          const catalog = yield* ToolCatalogPort;
          const probe = yield* PersistenceHealthProbe;
          const deployment = yield* ProductionDaemonService;

          // T1 recovery runs exactly once at daemon start and flips readiness.
          yield* deployment.daemon.start;
          const afterRecovery = yield* health.readiness();
          yield* deployment.daemon.pollConsumers;
          yield* deployment.daemon.recoveryTick;

          // transport boundary: authenticated external command -> resolver ->
          // gateway, then a real view query over the projection query face.
          const createResponse = yield* boundary.http.handle({
            method: "POST",
            path: "/commands",
            authorization: "Bearer test-token",
            body: {
              commandType: "CreateProject",
              commandId: parse(CommandId)(
                "cmd_018f2b3c-4d5e-7abc-8def-0123456789f3",
              ),
              projectId: PROJECT,
              actor: ACTOR,
              issuedAt: ISSUED_AT,
              payload: createProjectPayload(),
            },
          });
          const treeResponse = yield* boundary.http.handle({
            method: "POST",
            path: "/views/responsibility-tree",
            authorization: "Bearer local-view-token",
            body: { projectId: PROJECT },
          });

          return {
            beforeStartup,
            afterRecovery,
            probe,
            resolver,
            mediation,
            query,
            usage,
            catalog,
            deployment,
            createResponse,
            treeResponse,
          };
        }),
      );

      // B-8 schema baseline and T1 startup recovery readiness.
      expect(outcome.beforeStartup.dbOpen).toBe(true);
      expect(outcome.beforeStartup.migrationBaseline).toBe(true);
      expect(outcome.beforeStartup.t1RecoveryComplete).toBe(false);
      expect(outcome.afterRecovery.t1RecoveryComplete).toBe(true);
      expect(
        outcome.afterRecovery.dbOpen &&
          outcome.afterRecovery.migrationBaseline &&
          outcome.afterRecovery.t1RecoveryComplete,
      ).toBe(true);
      expect(typeof outcome.probe.probe).toBe("function");

      // B-7 assembly
      expect(typeof outcome.resolver.resolve).toBe("function");
      expect(typeof outcome.resolver.resolveInvocation).toBe("function");
      expect(typeof outcome.mediation.submit).toBe("function");
      expect(typeof outcome.query.query).toBe("function");
      expect(typeof outcome.usage.derive).toBe("function");
      expect(typeof outcome.catalog.visibleRefs).toBe("function");
      expect(outcome.deployment.consumers.length).toBeGreaterThan(0);
      expect(typeof outcome.deployment.driftWatcher.trigger).toBe("function");
      expect(outcome.deployment.daemon.start).toBeDefined();
      expect(outcome.deployment.daemon.pollConsumers).toBeDefined();
      expect(outcome.deployment.daemon.recoveryTick).toBeDefined();

      // B-7 transport end-to-end: command committed + real view query rendered.
      expect(outcome.createResponse.ok).toBe(true);
      if (outcome.createResponse.ok) {
        const body = outcome.createResponse.body as {
          readonly resolution: string;
        };
        expect(body.resolution).toBe("Committed");
      }
      expect(
        outcome.treeResponse.ok,
        JSON.stringify(outcome.treeResponse),
      ).toBe(true);
      if (outcome.treeResponse.ok) {
        const body = outcome.treeResponse.body as {
          readonly value?: { readonly nodes: ReadonlyArray<unknown> };
        };
        expect(body.value?.nodes.length).toBeGreaterThan(0);
      }
    },
  );

  itWithSchema44Database(
    "B-7: the production daemon entrypoint smoke-runs (migrate -> T1 -> scheduler/loop -> consumers -> sweep)",
    async (database) => {
      const outcome = await runWith(
        database.databaseFilename,
        Effect.gen(function* () {
          yield* p7SeedProject;
          const deployment = yield* ProductionDaemonService;
          // the runnable entrypoint: start (migrations + T1 recovery), scheduler
          // loop, consumer polls, recovery sweep.
          yield* runDaemonOnce({
            databaseFile: database.databaseFilename,
            workspaceId: p7RootWorkspace,
            principalRef: "runtime:system",
          });
          const health = yield* HealthPort;
          return { readiness: yield* health.readiness(), deployment };
        }),
      );
      expect(outcome.readiness.dbOpen).toBe(true);
      expect(outcome.readiness.migrationBaseline).toBe(true);
      expect(outcome.readiness.t1RecoveryComplete).toBe(true);
      // Per-project formation/verification/completion stays behind one dynamic
      // aggregator; the shared P10 Attention poller remains an independent
      // consumer.
      expect(
        outcome.deployment.consumers
          .map((consumer) => consumer.consumerId)
          .sort(),
      ).toEqual(
        ["dynamic-project-consumers", V10_ATTENTION_CONSUMER_ID].sort(),
      );
    },
  );

  it("B-7: production no longer references the P5 provisional runnable source", () => {
    const srcDir = join(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "apps",
      "single-workspace",
      "src",
    );
    const compositionDir = join(srcDir, "composition");
    const source = [
      readFileSync(join(srcDir, "composition.ts"), "utf8"),
      ...readdirSync(compositionDir)
        .filter((name) => name.endsWith(".ts"))
        .map((name) => readFileSync(join(compositionDir, name), "utf8")),
    ].join("\n");
    expect(source).toContain("DependencyAwareRunnableWorkSourceLive");
    expect(source).not.toContain("ProvisionalRunnableWorkSourceLive");
    expect(source).toContain("AuthorityResolverPortLive");
    expect(source).toContain("RemoteWorkerMediationPortLive");
    expect(source).toContain("TransportBoundaryLive");
    expect(source).toContain("ProductionDaemonServiceLive");
    expect(source).toContain("PersistenceHealthProbeSqliteLive");
    expect(source).toContain("ProjectionQueryPortLive");
    expect(source).toContain("ToolCatalogPortLive");
  });

  itWithSchema44Database(
    "excludes fake providers, TrustedLocalProcessPortLive, and /tmp/arbor-blobs from production closure",
    async (database) => {
      const repoRoot = join(import.meta.dirname, "..", "..", "..");
      const appPkg = JSON.parse(
        readFileSync(
          join(repoRoot, "apps/single-workspace/package.json"),
          "utf8",
        ),
      ) as { dependencies?: Record<string, string> };
      expect(appPkg.dependencies?.["@arbor/provider-fake"]).toBeUndefined();
      expect(appPkg.dependencies?.["@arbor/provider-testecho"]).toBeUndefined();

      const composition = readFileSync(
        join(repoRoot, "apps/single-workspace/src/composition.ts"),
        "utf8",
      );
      const registryTable = readFileSync(
        join(
          repoRoot,
          "apps/single-workspace/src/settings/provider-registry.table.ts",
        ),
        "utf8",
      );
      for (const forbidden of [
        "@arbor/provider-fake",
        "@arbor/provider-testecho",
        "TrustedLocalProcessPortLive",
        "buildFunctionalTestSingleWorkspaceLayer",
        "arbor-blobs",
      ]) {
        expect(composition).not.toContain(forbidden);
        expect(registryTable).not.toContain(forbidden);
      }

      expect(DEFAULT_MODEL_CATALOG.defaultModelRef).toBe(
        "model-openai-responses",
      );
      expect(
        DEFAULT_MODEL_CATALOG.entries.some(
          (entry) =>
            entry.modelRef === "model-fake" ||
            entry.modelRef === "model-testecho",
        ),
      ).toBe(false);

      const failure = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const provider = yield* ProviderPort;
              return yield* Effect.flip(
                Stream.runCollect(
                  provider.runTurn({
                    request: {
                      modelRef: "model-openai-responses",
                      instructions: [],
                      messages: [],
                      toolDefinitions: [],
                      outputContractRef: "agent-directive-v1",
                      budget: { maxOutputTokens: 64 },
                      cacheHints: [],
                    },
                    context: {
                      providerTurnId:
                        "ptn_018f2b3c-4d5e-7abc-8def-0123456789f1" as never,
                      attemptNo: 0,
                      cancellationSignal: new AbortController().signal,
                      turnDeadlineAt: new Date(
                        Date.now() + 5_000,
                      ).toISOString(),
                    },
                  }),
                ),
              );
            }),
            buildSingleWorkspaceLayer({
              databaseFile: database.databaseFilename,
            }) as unknown as import("effect").Layer.Layer<ProviderPort>,
          ),
        ),
      );
      expect(failure).toEqual({
        _tag: "ProviderFailure",
        kind: "RequestRejected",
      });
    },
  );
});
