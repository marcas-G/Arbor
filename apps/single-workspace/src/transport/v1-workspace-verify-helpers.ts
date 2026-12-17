import type { WorkspaceVerifyRes } from "@arbor/api-contracts";
import { newUuid7 } from "@arbor/application";
import {
  EvidenceId,
  type ExecutionId,
  type ProjectId,
  parse,
  startVerification,
  type Verification,
  type VerificationId,
  type VerificationMission,
  type VerificationVerdict,
  WorkRevision,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import {
  ClockLive,
  EvidenceRepositoryLive,
  makeTransactionPortLive,
  VerificationRepositoryLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  EvidenceRepository,
  type EvidenceRepositoryService,
  TransactionPort,
  type TransactionPortService,
  VerificationRepository,
  type VerificationRepositoryService,
  WorkspaceRepository,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeDaemonWorkspaceDiffProvider } from "../runtime/work-diff-provider.js";
import { resolveVerificationRuntimeDirectory } from "../sandbox/verification-runtime-directory.js";
import { computeChildChangesetForWorkspace } from "../sandbox/workspace-isolation-materializer.js";
import { resolveVerificationRuntimeDirectory as resolveRuntimeContextVerificationDir } from "../settings/runtime-context.js";
import type { V1TransportConfig } from "./v1-transport-common.js";

export const MAX_VERIFY_OUTPUT_CHARS = 16_000;

export const clipOutput = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_VERIFY_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_VERIFY_OUTPUT_CHARS)}\n...[output truncated]`;
};

export interface ResolvedVerifyDeps {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly verifications: VerificationRepositoryService;
  readonly evidence?: EvidenceRepositoryService;
  readonly tx: TransactionPortService;
}

export const resolveVerifyDeps = async (
  config: V1TransportConfig,
): Promise<ResolvedVerifyDeps | null> => {
  if (
    config.workspaces !== undefined &&
    config.verifications !== undefined &&
    config.tx !== undefined &&
    config.sql === undefined
  ) {
    return {
      workspaces: config.workspaces,
      verifications: config.verifications,
      tx: config.tx,
    };
  }
  if (config.sql === undefined) return null;
  const baseLayer = Layer.merge(
    Layer.succeed(SqlClient, config.sql),
    ClockLive,
  );
  const txLayer = Layer.provide(makeTransactionPortLive(), baseLayer);
  const wsLayer = Layer.provide(WorkspaceRepositoryLive, baseLayer);
  const verLayer = Layer.provide(VerificationRepositoryLive, baseLayer);
  const evdLayer = Layer.provide(EvidenceRepositoryLive, baseLayer);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const tx = yield* TransactionPort;
      const workspaces = yield* WorkspaceRepository;
      const verifications = yield* VerificationRepository;
      const evidence = yield* EvidenceRepository;
      return {
        workspaces: config.workspaces ?? workspaces,
        verifications: config.verifications ?? verifications,
        evidence,
        tx: config.tx ?? tx,
      };
    }).pipe(
      Effect.provide(Layer.mergeAll(txLayer, wsLayer, verLayer, evdLayer)),
    ),
  );
};

export const readChangedPathsForWorkspace = async (
  workspace: Workspace,
  config: V1TransportConfig,
): Promise<ReadonlyArray<string>> => {
  if (workspace.parentWorkspaceId !== null) {
    const cs = await Effect.runPromise(
      computeChildChangesetForWorkspace({ childWorkspace: workspace }),
    );
    return cs?.changedPaths ?? [];
  }
  if (config.sql !== undefined) {
    const diff = await (
      config.workspaceDiffProvider ??
      makeDaemonWorkspaceDiffProvider(config.sql)
    )(workspace.workspaceId);
    return diff?.files.map((f) => f.path) ?? [];
  }
  return [];
};

const readSummaryBlobText = async (
  summaryRef: string | null,
  config: V1TransportConfig,
): Promise<string> => {
  if (summaryRef === null || summaryRef.trim().length === 0) return "";
  if (config.blobs !== undefined) {
    const decoded = await Effect.runPromise(
      Effect.match(config.blobs.get(summaryRef as never), {
        onFailure: () => null,
        onSuccess: (bytes) => new TextDecoder().decode(bytes),
      }),
    );
    if (decoded !== null) return clipOutput(decoded);
  }
  if (summaryRef.startsWith("verify-summary://")) {
    return "";
  }
  return "";
};

const parseExitCodeFromOutput = (text: string): number | null => {
  const match = /exitCode=(-?\d+)/u.exec(text);
  if (match?.[1] === undefined) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export const projectVerificationToDto = async (
  workspaceId: WorkspaceId,
  history: ReadonlyArray<Verification>,
  changedPaths: ReadonlyArray<string>,
  config: V1TransportConfig,
  override?: {
    readonly summary?: string;
    readonly summaryCode?: string;
    readonly output?: string;
    readonly exitCode?: number | null;
  },
): Promise<WorkspaceVerifyRes> => {
  const latest = history[0];
  const historyDtos = history.slice(0, 10).map((item) => ({
    verificationId: String(item.verificationId),
    state: item.state.status,
    verdict: item.state.status === "Concluded" ? item.state.verdict : null,
    triggerKind: item.triggerKind ?? ("WorkCompletion" as const),
    verificationTier: item.verificationTier ?? ("Standard" as const),
    changesetDigest: item.changesetDigest ?? null,
    createdAt: item.createdAt ?? "",
    updatedAt: item.updatedAt ?? "",
  }));

  if (latest === undefined) {
    return {
      workspaceId,
      status: "Unknown",
      summaryCode: "NotRun",
      command: null,
      exitCode: null,
      summary: "No verification has been run for this workspace yet.",
      output: "",
      changedPaths: [...changedPaths],
      checkedAt: null,
      criteriaResults: [],
      history: [],
    };
  }

  const command = latest.missionSnapshot.preflightCommands?.[0] ?? null;
  const tier = latest.verificationTier ?? "Standard";
  const mode: "agent" | "command" = tier === "Fast" ? "command" : "agent";
  const output =
    override?.output ?? (await readSummaryBlobText(latest.summaryRef, config));
  const exitCode =
    override?.exitCode !== undefined
      ? override.exitCode
      : parseExitCodeFromOutput(output);

  if (latest.state.status === "Open") {
    return {
      workspaceId,
      verificationId: String(latest.verificationId),
      state: "Open",
      status: "Unknown",
      triggerKind: latest.triggerKind ?? "HumanManual",
      verificationTier: tier,
      changesetDigest: latest.changesetDigest ?? null,
      command,
      exitCode: null,
      summaryCode: override?.summaryCode ?? "Running",
      mode,
      summary:
        override?.summary ??
        "Independent verification is currently running in an isolated temporary copy.",
      output,
      changedPaths: [...changedPaths],
      checkedAt: latest.updatedAt ?? latest.createdAt ?? null,
      criteriaResults: [],
      history: historyDtos,
    };
  }

  const verdict = latest.state.verdict;
  const firstOutputLine =
    output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const defaultSummary =
    verdict === "Pass"
      ? command !== null
        ? `Verification command passed in isolated temporary copy (${changedPaths.length} changed file(s)).`
        : "Independent verification passed in isolated temporary copy."
      : verdict === "Fail"
        ? command !== null && exitCode !== null
          ? `Verification command failed with exit code ${String(exitCode)}.`
          : firstOutputLine.length > 0
            ? firstOutputLine
            : "Independent verification found objective failures."
        : latest.state.conclusionReason === "Orphaned"
          ? "Independent verification ended without a conclusion (Orphaned)."
          : firstOutputLine.length > 0
            ? firstOutputLine
            : "Independent verification concluded Unknown.";

  const summaryCode =
    override?.summaryCode ??
    (verdict === "Pass"
      ? "Passed"
      : verdict === "Fail"
        ? "Failed"
        : latest.state.conclusionReason === "Orphaned"
          ? "Orphaned"
          : "Unknown");

  return {
    workspaceId,
    verificationId: String(latest.verificationId),
    state: "Concluded",
    status: verdict,
    triggerKind: latest.triggerKind ?? "WorkCompletion",
    verificationTier: tier,
    changesetDigest: latest.changesetDigest ?? null,
    command,
    exitCode,
    summaryCode,
    mode,
    summary: override?.summary ?? defaultSummary,
    output,
    changedPaths: [...changedPaths],
    checkedAt: latest.updatedAt ?? latest.createdAt ?? null,
    criteriaResults: (latest.criteriaResults ?? []).map((item) => ({
      criterionId: item.criterionId,
      requirement: item.requirement,
      required: item.required,
      verdict: item.verdict,
      evidenceRefs: item.evidenceRefs.map((ref) => String(ref)),
    })),
    history: historyDtos,
  };
};

export const resolveVerifyRuntimeDir = (config: V1TransportConfig): string => {
  if (
    typeof config.verificationRuntimeDirectory === "string" &&
    config.verificationRuntimeDirectory.trim().length > 0
  ) {
    return config.verificationRuntimeDirectory;
  }
  if (
    typeof config.databaseFile === "string" &&
    config.databaseFile.trim().length > 0 &&
    config.databaseFile !== ":memory:"
  ) {
    return resolveRuntimeContextVerificationDir(config.databaseFile);
  }
  return resolveVerificationRuntimeDirectory();
};

export const persistCommandVerificationRecord = async (input: {
  readonly deps: ResolvedVerifyDeps;
  readonly config: V1TransportConfig;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly verificationId: VerificationId;
  readonly executionId: ExecutionId;
  readonly missionSnapshot: VerificationMission;
  readonly changesetDigest: string | null;
  readonly verdict: VerificationVerdict;
  readonly summaryText: string;
  readonly recordedAt: string;
}): Promise<void> => {
  let summaryRef = `verify-summary://fast/${input.verificationId}`;
  if (input.config.blobs !== undefined) {
    const stored = await Effect.runPromise(
      Effect.match(
        input.config.blobs.put(new TextEncoder().encode(input.summaryText)),
        {
          onFailure: () => null,
          onSuccess: (ref) => ref,
        },
      ),
    );
    if (stored !== null) summaryRef = stored;
  }
  const verification = startVerification({
    verificationId: input.verificationId,
    workId: null,
    ownerWorkspaceId: input.workspaceId,
    targetWorkRevision: parse(WorkRevision)(0),
    missionSnapshot: input.missionSnapshot,
    verificationExecutionIds: [input.executionId],
    triggerKind: "HumanManual",
    verificationTier: "Fast",
    changesetDigest: input.changesetDigest,
  });
  const criterion = input.missionSnapshot.criteria[0] ?? {
    criterionId: "command-check",
    requirement: "Run verification command",
    required: true,
  };
  const evidenceId = parse(EvidenceId)(
    `evd_${newUuid7("ws-verify-fast-evd", String(input.verificationId))}`,
  );
  await Effect.runPromise(
    input.deps.tx.transact(
      Effect.gen(function* () {
        yield* input.deps.verifications.insert(
          verification,
          input.projectId,
          input.workspaceId,
        );
        if (input.deps.evidence !== undefined) {
          yield* input.deps.evidence.append({
            evidenceId,
            verificationId: input.verificationId,
            criterionId: criterion.criterionId,
            kind: "ReproductionLog",
            artifactRef: null,
            observedEnvironmentRevision: null,
            recordedByExecutionId: input.executionId,
            recordedAt: input.recordedAt,
          });
        }
        yield* input.deps.verifications.concludeIfOpen(
          input.verificationId,
          input.verdict,
          summaryRef,
          undefined,
          [
            {
              criterionId: criterion.criterionId,
              requirement: criterion.requirement,
              required: criterion.required,
              verdict: input.verdict,
              evidenceRefs: [evidenceId],
            },
          ],
        );
      }),
    ),
  );
};
