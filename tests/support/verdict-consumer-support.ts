import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import {
  ClockLive,
  DeliverableRepositoryLive,
  DomainEventJournalLive,
  EnvironmentRevisionStoreLive,
  EvidenceRepositoryLive,
  IdGeneratorLive,
  layer,
  RecordEnvironmentChangeLive,
  runMigrations,
  TransactionPortLive,
  V11_MIGRATIONS,
  VerificationRepositoryLive,
  WorkRepositoryLive,
  WorkWaitStoreLive,
} from "../../adapters/persistence-sqlite/src/index.js";
import {
  type ConcludeVerificationPayload,
  makeConcludeVerificationHandler,
  makeRecordVerificationEvidenceHandler,
  type RecordVerificationEvidencePayload,
} from "../../packages/application/src/commands/conclude-verification.js";
import {
  makeStartVerificationHandler,
  type StartVerificationPayload,
  type StartVerificationResult,
} from "../../packages/application/src/commands/start-verification.js";
import type { EnvironmentChangeFact } from "../../packages/application/src/environment-staleness.js";
import type {
  CommandOutcome,
  CommandResult,
  GatewayEnvelope,
} from "../../packages/application/src/index.js";
import {
  Actor,
  type CanonicalResourceRegion,
  CommandId,
  EnvironmentFingerprint,
  EvidenceId,
  ExecutionId,
  Principal,
  type ProjectId,
  parse,
  VerificationId,
  type VerificationMission,
  WorkId,
  WorkRevision,
} from "../../packages/domain/dist/index.js";
import {
  DeliverableRepository,
  type DeliverableRepositoryError,
  type EnvironmentObservation,
  EnvironmentReProbePort,
  EnvironmentRevisionStore,
  EvidenceRepository,
  type RecordEnvironmentChange,
  TransactionPort,
  VerificationRepository,
  WorkRepository,
} from "../../packages/ports/src/index.js";

export const PROJECT =
  "prj_018f2b3c-4d5e-7abc-8def-0123456789d1" as never as ProjectId;
export const WS = "ws_vc-root";
export const SES = "ses_vc-root";
export const WORK_1 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000001");
export const WORK_2 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000002");
export const EXE_1 = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000001",
);
const actor = parse(Actor)("user:gov");
const verifierPrincipal = parse(Principal)("agent:verifier");
export const VER = (suffix: string) =>
  parse(VerificationId)(`ver_00000000-0000-7000-8000-00000000${suffix}`);
export const CMD = (suffix: string) =>
  parse(CommandId)(`cmd_018f2b3c-4d5e-7abc-8def-${suffix}`);
export const EVD = (suffix: string) =>
  parse(EvidenceId)(`evd_00000000-0000-7000-8000-00000000${suffix}`);

export const externalContext = {
  _tag: "External",
  principal: parse(Principal)("user:gov"),
} as const;

export const executionContext = {
  _tag: "ExecutionOrigin",
  principal: verifierPrincipal,
  executionId: EXE_1,
  fencingGeneration: 0 as never,
} as const;

// No re-probe is ever expected here (observations always match the anchor);
// a failing seam makes an unexpected conflict loud instead of silent.
const reprobeUnavailable = Layer.succeed(EnvironmentReProbePort, {
  reprobe: () =>
    Effect.fail({
      _tag: "ReProbeFailed" as const,
      cause: "re-probe not wired in p11-verdict-consumer fixture",
    }),
});

const appLayer = () => {
  const base = layer({ filename: ":memory:" });
  const infra = Layer.mergeAll(base, ClockLive, IdGeneratorLive);
  const tx = Layer.provide(TransactionPortLive, base);
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const waits = Layer.provide(WorkWaitStoreLive, infra);
  const rec = Layer.provide(
    RecordEnvironmentChangeLive,
    Layer.mergeAll(journal, waits, base, IdGeneratorLive, reprobeUnavailable),
  );
  return Layer.mergeAll(
    base,
    tx,
    journal,
    waits,
    rec,
    Layer.provide(EnvironmentRevisionStoreLive, infra),
    Layer.provide(WorkRepositoryLive, infra),
    Layer.provide(VerificationRepositoryLive, base),
    Layer.provide(EvidenceRepositoryLive, base),
    Layer.provide(DeliverableRepositoryLive, base),
  );
};

export type AppEnv =
  | SqlClient
  | TransactionPort
  | RecordEnvironmentChange
  | EnvironmentRevisionStore
  | WorkRepository
  | VerificationRepository
  | EvidenceRepository
  | DeliverableRepository;

export const run = <A, E>(program: Effect.Effect<A, E, AppEnv>): Promise<A> =>
  Effect.runPromise(Effect.scoped(Effect.provide(program, appLayer())));

// FK-safe order: sessions -> projects -> workspaces -> works
export const seed = Effect.gen(function* () {
  yield* runMigrations(V11_MIGRATIONS);
  const sql = yield* SqlClient;
  const tx = yield* TransactionPort;
  yield* tx.transact(
    Effect.gen(function* () {
      yield* sql.unsafe(
        "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,'WorkspacePrimary',?,NULL,0,'t')",
        [SES, WS],
      );
      yield* sql.unsafe(
        "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,'p',?,'{}',0,'{}','local','Open',0,'t','t')",
        [PROJECT, WS],
      );
      yield* sql.unsafe(
        "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'root','{}',1,'{}',1,'{}',?,'{}',0,0,'Active','t','t')",
        [WS, PROJECT, SES],
      );
      const work = (id: WorkId) =>
        sql.unsafe(
          "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,'o','w','[]','c',?,'{}',0,'Open','t','t')",
          [
            id,
            PROJECT,
            WS,
            JSON.stringify({
              goal: "verify the outcome",
              criteria: [
                {
                  criterionId: "c1",
                  requirement: "tests pass",
                  required: true,
                },
                {
                  criterionId: "c2",
                  requirement: "lint clean",
                  required: false,
                },
              ],
              riskRequirements: [],
            }),
          ],
        );
      yield* work(WORK_1);
      yield* work(WORK_2);
    }),
  );
});

export const missionOf = (
  overrides: Partial<VerificationMission> = {},
): VerificationMission => ({
  goal: "verify the outcome",
  criteria: [
    { criterionId: "c1", requirement: "tests pass", required: true },
    { criterionId: "c2", requirement: "lint clean", required: false },
  ],
  riskRequirements: [],
  ...overrides,
});

export const makeHandlers = Effect.gen(function* () {
  const works = yield* WorkRepository;
  const verifications = yield* VerificationRepository;
  const evidence = yield* EvidenceRepository;
  const deliverableService = yield* DeliverableRepository;
  const environmentRevisions = yield* EnvironmentRevisionStore;
  const sql = yield* SqlClient;
  return {
    start: makeStartVerificationHandler({
      works,
      verifications,
      environmentRevisions,
      deliverables: {
        ...deliverableService,
        listArtifacts: (deliverableId) =>
          sql
            .unsafe<{ readonly role: string; readonly artifact_id: string }>(
              "SELECT role, artifact_id FROM deliverable_artifacts WHERE deliverable_id = ?",
              [deliverableId],
            )
            .pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  role: row.role,
                  artifactId: row.artifact_id as never,
                })),
              ),
              Effect.mapError(
                (cause) =>
                  ({
                    _tag: "PersistenceUnavailable",
                    repository: "DeliverableRepository",
                    operation: "list-artifacts",
                    retryDisposition: "non-retryable",
                    sourceTag: "SqlError",
                    cause,
                  }) as DeliverableRepositoryError,
              ),
            ),
      },
    }),
    recordEvidence: makeRecordVerificationEvidenceHandler({
      verifications,
      evidence,
    }),
    conclude: makeConcludeVerificationHandler({
      verifications,
      evidence,
      works,
    }),
  };
});

export const payloadOf = (
  overrides: Partial<StartVerificationPayload> = {},
): StartVerificationPayload => ({
  verificationId: VER("0001"),
  workId: WORK_1,
  observedWorkRevision: parse(WorkRevision)(0),
  missionSnapshot: missionOf(),
  verifierExecutionId: EXE_1,
  executableMission: false,
  ...overrides,
});

export const envelopeOf = <P>(
  commandType: string,
  commandId: CommandId,
  payload: P,
): GatewayEnvelope<P> => ({
  commandType,
  commandId,
  projectId: PROJECT,
  actor,
  issuedAt: "t",
  payload,
});

export type StartOutcome = CommandResult<
  CommandOutcome<StartVerificationResult>
>;

export const expectRejected = (outcome: StartOutcome, tag: string) => {
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.error._tag).toBe(tag);
  }
};

export const region = (
  path: string,
  resourceSpaceId = "space-fs",
): CanonicalResourceRegion => ({
  resourceSpaceId,
  normalizedRegion: { kind: "FileTree", path },
});

// The mission's resolved canonical regions (narrow input) —
// what the executable verification actually reads.
export const boundRegions: ReadonlyArray<CanonicalResourceRegion> = [
  region("/pkg-a/module-1"),
];

export const observation = (
  observedRevision: string,
  digest: string,
  changedRegions: ReadonlyArray<CanonicalResourceRegion>,
): EnvironmentObservation => ({
  projectId: PROJECT,
  observedRevision,
  fingerprint: EnvironmentFingerprint.of(digest),
  snapshotBlobRef: `blob:${digest}`,
  changedRegions,
});

export const changeFacts = (sql: SqlClient) =>
  sql
    .unsafe<{ to_revision: string; changed_regions_json: string }>(
      "SELECT to_revision, changed_regions_json FROM environment_changes WHERE project_id = ? ORDER BY to_revision",
      [PROJECT],
    )
    .pipe(
      Effect.map(
        (rows): ReadonlyArray<EnvironmentChangeFact> =>
          rows.map((row) => ({
            toRevision: row.to_revision,
            changedRegions: JSON.parse(
              row.changed_regions_json,
            ) as CanonicalResourceRegion[],
          })),
      ),
    );

const evidencePayload = (
  verificationId: VerificationId,
  evidenceId: EvidenceId,
  criterionId: string,
  observedRevision: string,
): RecordVerificationEvidencePayload => ({
  verificationId,
  evidence: {
    evidenceId,
    criterionId,
    kind: "ToolObservation",
    toolInvocationId: "tin_00000000-0000-7000-8000-000000000001" as never,
    observationRef: `observation:${criterionId}`,
    callRef: `call:${criterionId}`,
    observedEnvironmentRevision: observedRevision,
    recordedAt: "t1",
  },
});

const concludePassPayload = (
  verificationId: VerificationId,
  evidenceIds: ReadonlyArray<EvidenceId>,
): ConcludeVerificationPayload => ({
  verificationId,
  verdict: "Pass",
  criteriaResults: [
    {
      criterionId: "c1",
      requirement: "tests pass",
      required: true,
      verdict: "Pass",
      // biome-ignore lint/style/noNonNullAssertion: guarded by the preceding assertion
      evidenceRefs: [evidenceIds[0]!],
    },
    {
      criterionId: "c2",
      requirement: "lint clean",
      required: false,
      verdict: "Pass",
      // biome-ignore lint/style/noNonNullAssertion: guarded by the preceding assertion
      evidenceRefs: [evidenceIds[1]!],
    },
  ],
  summaryRef: "blob:summary",
});

export const concludeOrphanedPayload = (
  verificationId: VerificationId,
): ConcludeVerificationPayload => ({
  verificationId,
  verdict: "Unknown",
  conclusionReason: "Orphaned",
  criteriaResults: [],
  summaryRef: "orphan",
});

/** Full concluded-Pass lifecycle at the current counter: start (bind) →
 * evidence (observed = bound revision) → conclude. The caller asserts via
 * the repositories. */
export const concludePassAtCurrentRevision = (
  verificationId: VerificationId,
  startCommandId: CommandId,
  concludeCommandId: CommandId,
  evidenceIds: ReadonlyArray<EvidenceId>,
  evidenceCommandBase: string,
) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const handlers = yield* makeHandlers;
    const store = yield* EnvironmentRevisionStore;
    const current = yield* tx.transact(store.current(PROJECT));
    const bound = Option.getOrThrow(current);
    const started = yield* tx.transact(
      handlers.start.execute(
        envelopeOf(
          "StartVerification",
          startCommandId,
          payloadOf({ verificationId, executableMission: true }),
        ),
        externalContext,
      ),
    );
    expect(started.ok).toBe(true);
    let index = 0;
    for (const criterionId of ["c1", "c2"] as const) {
      const outcome = yield* tx.transact(
        handlers.recordEvidence.execute(
          envelopeOf(
            "RecordVerificationEvidence",
            CMD(`${evidenceCommandBase}${index}`),
            evidencePayload(
              verificationId,
              // biome-ignore lint/style/noNonNullAssertion: guarded by the preceding assertion
              evidenceIds[index]!,
              criterionId,
              bound,
            ),
          ),
          executionContext,
        ),
      );
      expect(outcome.ok).toBe(true);
      index += 1;
    }
    const concluded = yield* tx.transact(
      handlers.conclude.execute(
        envelopeOf(
          "ConcludeVerification",
          concludeCommandId,
          concludePassPayload(verificationId, evidenceIds),
        ),
        executionContext,
      ),
    );
    expect(concluded.ok).toBe(true);
  });
