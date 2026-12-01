import { Effect, Option } from "effect";
import { expect, it } from "vitest";
import {
  P23_MIGRATIONS,
  runMigrations,
} from "../../adapters/persistence-sqlite/src/index.js";
import {
  type ConcludeVerificationPayload,
  type ConcludeVerificationResult,
  type CriterionResultInput,
  makeConcludeVerificationHandler,
  makeRecordVerificationEvidenceHandler,
  type RecordVerificationEvidencePayload,
  type RecordVerificationEvidenceResult,
} from "../../packages/application/src/commands/conclude-verification.js";
import {
  type CommandOutcome,
  type CommandResult,
  type GatewayEnvelope,
  type VerifiedCommandAuthority,
  validateCommandAuthority,
} from "../../packages/application/src/index.js";
import {
  CommandId,
  EvidenceId,
  ExecutionId,
  LeaseGeneration,
  parse,
  startVerification,
  VerificationId,
  type VerificationMission,
  type VerificationVerdict,
  WorkId,
  WorkRevision,
} from "../../packages/domain/dist/index.js";
import {
  EvidenceRepository,
  TransactionPort,
  VerificationRepository,
  WorkRepository,
} from "../../packages/ports/src/index.js";
import {
  p7Project,
  p7RootWorkspace,
  p7SeedProject,
  p7SeedWork,
  p7TestActor,
  p7TestPrincipal,
} from "./consumer-harness.js";

export const WORK_1 = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000001");
export const ASSIGN_CMD = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
);

export const VER = (n: number) =>
  parse(VerificationId)(`ver_00000000-0000-7000-8000-00000000000${n}`);
export const EV = (n: number) =>
  parse(EvidenceId)(`evd_00000000-0000-7000-8000-00000000000${n}`);
export const CMD = (suffix: string) =>
  parse(CommandId)(`cmd_018f2b3c-4d5e-7abc-8def-${suffix}`);
export const EXE_1 = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000001",
);
export const EXE_2 = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000002",
);
export const UNKNOWN_VER = parse(VerificationId)(
  "ver_00000000-0000-7000-8000-0000000000ff",
);

export const mission: VerificationMission = {
  goal: "g",
  criteria: [
    { criterionId: "c1", requirement: "r1", required: true },
    { criterionId: "c2", requirement: "r2", required: true },
  ],
  riskRequirements: [],
};

export const seed = Effect.gen(function* () {
  yield* runMigrations(P23_MIGRATIONS);
  yield* p7SeedProject;
  const receipt = yield* p7SeedWork(WORK_1, ASSIGN_CMD);
  expect(receipt.resolution._tag).toBe("Committed");
});

/** P8-002 repository pattern (p8-ddl.test.ts) — seeding bypasses the
 * P8-003 handler; these tests own the Record/Conclude faces only. */
export const seedVerification = (verificationId: VerificationId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const verifications = yield* VerificationRepository;
    yield* tx.transact(
      verifications.insert(
        startVerification({
          verificationId,
          workId: WORK_1,
          targetWorkRevision: parse(WorkRevision)(0),
          missionSnapshot: mission,
          verificationExecutionIds: [EXE_1],
        }),
        p7Project,
        p7RootWorkspace,
      ),
    );
  });

export const seedEvidence = (
  verificationId: VerificationId,
  evidenceId: EvidenceId,
  criterionId: string,
) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const evidence = yield* EvidenceRepository;
    yield* tx.transact(
      evidence.append({
        evidenceId,
        verificationId,
        criterionId,
        kind: "ToolObservation",
        artifactRef: null,
        observedEnvironmentRevision: null,
        recordedByExecutionId: EXE_1,
        recordedAt: "t",
      }),
    );
  });

export const makeHandlers = Effect.gen(function* () {
  const verifications = yield* VerificationRepository;
  const evidence = yield* EvidenceRepository;
  const works = yield* WorkRepository;
  return {
    record: makeRecordVerificationEvidenceHandler({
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

export const verifierContext = {
  _tag: "ExecutionOrigin",
  principal: p7TestPrincipal,
  executionId: EXE_1,
  fencingGeneration: parse(LeaseGeneration)(0),
} as const;

export const governanceContext = {
  _tag: "External",
  principal: p7TestPrincipal,
} as const;

export const recordEnvelope = (
  commandId: CommandId,
  payload: RecordVerificationEvidencePayload,
): GatewayEnvelope<RecordVerificationEvidencePayload> => ({
  commandType: "RecordVerificationEvidence",
  commandId,
  projectId: p7Project,
  actor: p7TestActor,
  issuedAt: "t",
  payload,
});

export const concludeEnvelope = (
  commandId: CommandId,
  payload: ConcludeVerificationPayload,
): GatewayEnvelope<ConcludeVerificationPayload> => ({
  commandType: "ConcludeVerification",
  commandId,
  projectId: p7Project,
  actor: p7TestActor,
  issuedAt: "t",
  payload,
});

export const recordPayload = (
  verificationId: VerificationId,
  evidenceId: EvidenceId,
  criterionId = "c1",
): RecordVerificationEvidencePayload => ({
  verificationId,
  evidence: {
    evidenceId,
    criterionId,
    kind: "ToolObservation",
    toolInvocationId: "tin_00000000-0000-7000-8000-000000000001" as never,
    observationRef: "observation:test",
    callRef: "call:test",
    recordedAt: "t",
  },
});

export const criterionResult = (
  criterionId: string,
  verdict: VerificationVerdict,
  evidenceRefs: ReadonlyArray<EvidenceId>,
): CriterionResultInput => ({
  criterionId,
  requirement: criterionId === "c1" ? "r1" : "r2",
  required: true,
  verdict,
  evidenceRefs,
});

export const concludePayload = (
  verificationId: VerificationId,
  verdict: VerificationVerdict,
  results: ReadonlyArray<CriterionResultInput>,
  conclusionReason?: "Orphaned",
): ConcludeVerificationPayload =>
  conclusionReason === undefined
    ? {
        verificationId,
        verdict,
        criteriaResults: results,
        summaryRef: "summary:1",
      }
    : {
        verificationId,
        verdict,
        criteriaResults: results,
        summaryRef: "summary:1",
        conclusionReason,
      };

export type RecordOutcome = CommandResult<
  CommandOutcome<RecordVerificationEvidenceResult>
>;
export type ConcludeOutcome = CommandResult<
  CommandOutcome<ConcludeVerificationResult>
>;

export const expectRejected = (
  outcome: RecordOutcome | ConcludeOutcome,
  tag: string,
) => {
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.error._tag).toBe(tag);
  }
};

export const storedVerification = (verificationId: VerificationId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const verifications = yield* VerificationRepository;
    const found = yield* tx.transact(verifications.findById(verificationId));
    expect(Option.isSome(found)).toBe(true);
    return Option.isSome(found) ? found.value : undefined;
  });

export const registerConcludeAuthorityTests = (): void => {
  it("ConcludeVerification authority rule: verifier face is exact-bound and never Orphaned; OrphanConclusionAuthority pairs only with Orphaned; the gateway admits both faces", () => {
    const handler = makeConcludeVerificationHandler({
      verifications: undefined as never,
      evidence: undefined as never,
      works: undefined as never,
    });
    const orphanedPayload = concludePayload(VER(1), "Unknown", [], "Orphaned");
    const normalPayload = concludePayload(VER(1), "Pass", []);
    const verifier: VerifiedCommandAuthority = {
      _tag: "VerifierExecutionAuthority",
      principal: p7TestPrincipal,
      commandId: CMD("0123456789a1"),
      semanticRequestFingerprint: "fp" as never,
      projectId: p7Project,
      verificationId: VER(1),
      executionId: EXE_1,
    };
    const governance: VerifiedCommandAuthority = {
      _tag: "OrphanConclusionAuthority",
      principal: p7TestPrincipal,
      commandId: CMD("0123456789a2"),
      semanticRequestFingerprint: "fp" as never,
      projectId: p7Project,
      targetWorkspaceId: p7RootWorkspace,
      verificationId: VER(1),
    };

    expect(handler.commandType).toBe("ConcludeVerification");
    expect(handler.schemaVersion).toBe("2");
    expect(handler.authority.tag).toBe("VerifierExecutionAuthority");
    expect(handler.stopAdmission).toEqual({ _tag: "NormalExecutionMutation" });

    expect(handler.authority.targetMatches(verifier, normalPayload)).toBe(true);
    // Verifier face never submits the Orphaned governance conclusion.
    expect(handler.authority.targetMatches(verifier, orphanedPayload)).toBe(
      false,
    );
    expect(handler.authority.targetMatches(governance, orphanedPayload)).toBe(
      true,
    );
    expect(handler.authority.targetMatches(governance, normalPayload)).toBe(
      false,
    );
    // Exact-bound verificationId.
    expect(
      handler.authority.targetMatches(
        { ...verifier, verificationId: VER(2) },
        normalPayload,
      ),
    ).toBe(false);
    expect(
      handler.authority.targetMatches(
        { ...governance, verificationId: VER(2) },
        orphanedPayload,
      ),
    ).toBe(false);
    // Foreign tags never match.
    expect(
      handler.authority.targetMatches(
        { ...verifier, _tag: "SteerWorkAuthority" as never },
        normalPayload,
      ),
    ).toBe(false);

    // Gateway admission (alsoTags): both faces pass the kind gate with
    // matching facts; a foreign fact is rejected with a kind mismatch.
    const verifierFacts = {
      principal: p7TestPrincipal,
      commandId: verifier.commandId,
      projectId: p7Project,
      semanticRequestFingerprint: "fp" as never,
      submissionOrigin: "ExecutionOrigin",
      payload: normalPayload,
    };
    const governanceFacts = {
      principal: p7TestPrincipal,
      commandId: governance.commandId,
      projectId: p7Project,
      semanticRequestFingerprint: "fp" as never,
      submissionOrigin: "External",
      payload: orphanedPayload,
    };
    const validate = validateCommandAuthority;
    expect(
      Option.isNone(validate(verifier, handler.authority, verifierFacts)),
    ).toBe(true);
    expect(
      Option.isNone(validate(governance, handler.authority, governanceFacts)),
    ).toBe(true);
    const foreign = Option.isSome(
      validate(governance, handler.authority, verifierFacts),
    )
      ? "rejected"
      : "admitted";
    expect(foreign).toBe("rejected");
  });

  it("RecordVerificationEvidence authority rule: exact-bound (tag + verificationId) with the optional execution-membership seam", () => {
    const checked: Array<[string, string]> = [];
    const handler = makeRecordVerificationEvidenceHandler({
      verifications: undefined as never,
      evidence: undefined as never,
      verifyVerifierExecution: (verificationId, executionId) => {
        checked.push([verificationId, executionId]);
        return executionId === EXE_1;
      },
    });
    const payload = recordPayload(VER(1), EV(1));
    const verifier: VerifiedCommandAuthority = {
      _tag: "VerifierExecutionAuthority",
      principal: p7TestPrincipal,
      commandId: CMD("0123456789a1"),
      semanticRequestFingerprint: "fp" as never,
      projectId: p7Project,
      verificationId: VER(1),
      executionId: EXE_1,
    };

    expect(handler.commandType).toBe("RecordVerificationEvidence");
    expect(handler.schemaVersion).toBe("1");
    expect(handler.authority.tag).toBe("VerifierExecutionAuthority");
    expect(handler.stopAdmission).toEqual({ _tag: "NormalExecutionMutation" });

    expect(handler.authority.targetMatches(verifier, payload)).toBe(true);
    expect(
      handler.authority.targetMatches(
        { ...verifier, verificationId: VER(2) },
        payload,
      ),
    ).toBe(false);
    // Not one of this verification's bound Verifier Executions.
    expect(
      handler.authority.targetMatches(
        { ...verifier, executionId: EXE_2 },
        payload,
      ),
    ).toBe(false);
    expect(
      handler.authority.targetMatches(
        { ...verifier, _tag: "SteerWorkAuthority" as never },
        payload,
      ),
    ).toBe(false);
    expect(checked).toEqual([
      [VER(1), EXE_1],
      [VER(2), EXE_1],
      [VER(1), EXE_2],
    ]);
  });
};
