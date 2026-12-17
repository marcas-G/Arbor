import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CommandGatewayService,
  newUuid7,
  type StartWorkspaceVerificationPayload,
  type StartWorkspaceVerificationResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import type {
  Actor,
  CommandId,
  ExecutionId,
  ProjectId,
  Verification,
  VerificationId,
  VerificationMission,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type {
  BlobStorePortService,
  ClockService,
  ConversationAttemptStoreService,
  ConversationResponseJob,
  ConversationResponseJobStoreService,
  CpuIrqStoreService,
  CpuRunStoreService,
  ExecutionRepositoryService,
  InboxProjectionStoreService,
  ProjectRepositoryService,
  SessionRepositoryService,
  TransactionPortService,
  VerificationRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import type { ProductionDaemonConfig } from "./daemon-types.js";

export const DEFAULT_DELIVERY_GATE_MAX_AUTO_REWORK_ROUNDS = 2;

const IGNORED_TREE_ENTRIES = new Set([
  ".git",
  ".arbor",
  ".blobs",
  ".dev-data",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "target",
  "dist",
  "build",
  ".next",
  "coverage",
  ".cache",
  ".turbo",
  ".direnv",
]);

const isIgnoredRuntimeArtifact = (name: string): boolean =>
  IGNORED_TREE_ENTRIES.has(name) ||
  /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/iu.test(name);

const MAX_SCAN_FILES = 10_000;
const MAX_HASH_FILE_BYTES = 256 * 1024;
const MAX_REQUEST_SNIPPET_CHARS = 1_500;
const MAX_REWORK_SUMMARY_CHARS = 6_000;

const hashFileEntry = (fullPath: string): string => {
  try {
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      return `l:${readlinkSync(fullPath)}`;
    }
    if (!st.isFile()) return `nonfile:${st.mode}`;
    if (st.size <= MAX_HASH_FILE_BYTES) {
      const content = readFileSync(fullPath);
      const digest = createHash("sha256").update(content).digest("hex");
      return `f:${st.size}:${digest}`;
    }
    return `f:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
};

/**
 * Deterministic content-addressed workspace changeset digest (`sha256:...`).
 * Pure filesystem walk (zero subprocesses, SandboxProcessPort-boundary safe)
 * that works identically for Git repositories and ordinary directories while
 * skipping build/dependency caches.
 */
export const computeWorkspaceChangesetDigest = (
  treePath: string,
): string | null => {
  if (!existsSync(treePath)) return null;
  const hash = createHash("sha256");

  let fileCount = 0;
  const entries: string[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    if (fileCount >= MAX_SCAN_FILES) return;
    let dirents: Dirent[];
    try {
      dirents = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (fileCount >= MAX_SCAN_FILES) return;
      if (isIgnoredRuntimeArtifact(dirent.name)) continue;
      const rel =
        relPrefix.length === 0 ? dirent.name : `${relPrefix}/${dirent.name}`;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full, rel);
      } else if (dirent.isFile() || dirent.isSymbolicLink()) {
        fileCount += 1;
        entries.push(`${rel}=${hashFileEntry(full)}`);
      }
    }
  };
  walk(treePath, "");
  hash.update(`fs:count=${fileCount}\0`);
  for (const item of entries) {
    hash.update(`${item}\0`);
  }
  return `sha256:${hash.digest("hex")}`;
};

/**
 * Safely auto-detects fast, deterministic Phase 0 preflight commands for
 * small/single-package repositories. Skips root-wide test suites in multi-
 * package monorepos (`pnpm-workspace.yaml` / `lerna.json`) so Phase 1
 * IndependentVerifier can run targeted checks for changed modules instead of
 * timing out on full-monorepo runs.
 */
export const detectSafePreflightCommands = (
  treePath: string,
): ReadonlyArray<string> => {
  if (!existsSync(treePath)) return [];
  const isMonorepo =
    existsSync(join(treePath, "pnpm-workspace.yaml")) ||
    existsSync(join(treePath, "lerna.json"));
  if (isMonorepo) return [];

  const pkgPath = join(treePath, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly scripts?: Record<string, unknown>;
      };
      const scripts = pkg.scripts ?? {};
      const runner = existsSync(join(treePath, "pnpm-lock.yaml"))
        ? "pnpm"
        : existsSync(join(treePath, "yarn.lock"))
          ? "yarn"
          : "npm run";
      const cmds: string[] = [];
      if (
        typeof scripts.typecheck === "string" &&
        scripts.typecheck.trim().length > 0
      ) {
        cmds.push(
          runner === "npm run" ? "npm run typecheck" : `${runner} typecheck`,
        );
      }
      if (
        typeof scripts.test === "string" &&
        scripts.test.trim().length > 0 &&
        !scripts.test.includes("no test specified")
      ) {
        cmds.push(runner === "npm run" ? "npm test" : `${runner} test`);
      }
      if (cmds.length > 0) return cmds;
    } catch {
      // Ignore invalid package.json.
    }
  }
  if (existsSync(join(treePath, "go.mod"))) {
    return ["go test ./..."];
  }
  if (existsSync(join(treePath, "Cargo.toml"))) {
    return ["cargo test"];
  }
  if (
    existsSync(join(treePath, "pytest.ini")) ||
    existsSync(join(treePath, "pyproject.toml"))
  ) {
    if (
      existsSync(join(treePath, "tests")) ||
      existsSync(join(treePath, "test"))
    ) {
      return ["pytest -q"];
    }
  }
  return [];
};

export const buildDeliveryGateMission = (input: {
  readonly humanRequest: string;
  readonly treePath: string;
}): VerificationMission => {
  const clippedRequest =
    input.humanRequest.trim().length > MAX_REQUEST_SNIPPET_CHARS
      ? `${input.humanRequest.trim().slice(0, MAX_REQUEST_SNIPPET_CHARS)}...`
      : input.humanRequest.trim() || "Satisfy the user's request accurately.";
  const preflightCommands = detectSafePreflightCommands(input.treePath);
  return {
    goal: "Independently verify that the workspace changes satisfy the user's request without regressions.",
    criteria: [
      {
        criterionId: "user-request",
        requirement: `Satisfies the stated user request: ${clippedRequest}`,
        required: true,
      },
      {
        criterionId: "build-and-tests",
        requirement:
          "All relevant builds, typechecks, and tests pass in the isolated copy without regressions.",
        required: true,
      },
    ],
    riskRequirements: [
      "Inspect and run checks strictly inside the isolated temporary copy; never modify producer source.",
      "Fail ONLY for objective, falsifiable defects (failing tests/build, unmet stated requirements, broken behavior). Never fail for subjective style preferences or unsolicited refactors.",
    ],
    ...(preflightCommands.length > 0 ? { preflightCommands } : {}),
  };
};

export const formatVerificationFailureFeedback = (input: {
  readonly verification: Verification;
  readonly summaryText: string | null;
  readonly reworkRound: number;
  readonly maxReworkRounds: number;
}): string => {
  const failedCriteria = (input.verification.criteriaResults ?? []).filter(
    (c) => c.verdict !== "Pass",
  );
  const lines = [
    `[Independent Verifier Report — Delivery Gate Failed (Auto-Rework ${input.reworkRound}/${input.maxReworkRounds})]`,
    `Verification ID: ${input.verification.verificationId}`,
  ];
  if (failedCriteria.length > 0) {
    lines.push("Failed/Unknown Criteria:");
    for (const c of failedCriteria) {
      lines.push(`- [${c.verdict}] ${c.criterionId}: ${c.requirement}`);
    }
  }
  if (input.summaryText !== null && input.summaryText.trim().length > 0) {
    const clipped =
      input.summaryText.trim().length > MAX_REWORK_SUMMARY_CHARS
        ? `${input.summaryText.trim().slice(0, MAX_REWORK_SUMMARY_CHARS)}\n...[truncated]`
        : input.summaryText.trim();
    lines.push("Verifier Evidence & Summary:", clipped);
  }
  lines.push(
    "Action Required: Fix the objective failures identified above, verify locally that they pass, and provide an updated final response.",
  );
  return lines.join("\n\n");
};

export interface DeliveryGateDeps {
  readonly config: ProductionDaemonConfig;
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly jobs: ConversationResponseJobStoreService;
  readonly attempts: ConversationAttemptStoreService;
  readonly projects: ProjectRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly verifications: VerificationRepositoryService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly blobs?: Pick<BlobStorePortService, "get">;
  readonly sessions?: Pick<SessionRepositoryService, "appendEntry">;
  readonly cpuIrqs?: Pick<
    CpuIrqStoreService,
    "enqueueIdempotent" | "listPending"
  >;
  readonly cpuRuns?: Pick<CpuRunStoreService, "findActiveByWorkspace">;
  readonly inbox?: Pick<InboxProjectionStoreService, "listUnconsumed">;
}

export const computeWorkspaceDigestEffect = (
  workspaces: Pick<WorkspaceRepositoryService, "findById">,
  tx: TransactionPortService,
  workspaceId: WorkspaceId,
): Effect.Effect<{
  readonly digest: string;
  readonly treePath: string;
} | null> =>
  Effect.gen(function* () {
    const wsOpt = yield* Effect.match(
      tx.transact(workspaces.findById(workspaceId)),
      {
        onFailure: () => Option.none<Workspace>(),
        onSuccess: (found) => found,
      },
    );
    if (Option.isNone(wsOpt) || wsOpt.value.lifecycle !== "Active") return null;
    const treePath = resolveWorkspaceTreePath(wsOpt.value);
    if (treePath === null) return null;
    const digest = yield* Effect.sync(() =>
      computeWorkspaceChangesetDigest(treePath),
    );
    return digest === null ? null : { digest, treePath };
  });

/**
 * Predicate used by `runConversationResponseTrigger` for jobs yielded via
 * `wait_external`: returns true (stay silently suspended, 0 tokens) while
 * `cpu_runs.status === 'SUSPENDED_WAIT_EXTERNAL'`, no pending IRQs exist, and
 * no unconsumed inbox entries arrived after the job yielded.
 */
export const makeWaitExternalPredicate =
  (deps: {
    readonly tx: TransactionPortService;
    readonly cpuRuns?: Pick<CpuRunStoreService, "findActiveByWorkspace">;
    readonly cpuIrqs?: Pick<CpuIrqStoreService, "listPending">;
    readonly inbox?: Pick<InboxProjectionStoreService, "listUnconsumed">;
  }) =>
  (job: ConversationResponseJob): Effect.Effect<boolean, never, never> =>
    Effect.gen(function* () {
      if (deps.cpuRuns === undefined) return false;
      const runs = yield* Effect.match(
        deps.tx.transact(
          deps.cpuRuns.findActiveByWorkspace(job.rootWorkspaceId),
        ),
        {
          onFailure: () => [],
          onSuccess: (found) => found,
        },
      );
      const activeRun = runs[0];
      if (activeRun === undefined) return false;
      if (activeRun.status !== "SUSPENDED_WAIT_EXTERNAL") return false;
      if (deps.cpuIrqs !== undefined) {
        const pendingIrqs = yield* Effect.match(
          deps.tx.transact(deps.cpuIrqs.listPending(job.rootWorkspaceId)),
          {
            onFailure: () => [],
            onSuccess: (rows) => rows,
          },
        );
        if (pendingIrqs.length > 0) return false;
      }
      if (deps.inbox !== undefined) {
        const unconsumed = yield* Effect.match(
          deps.tx.transact(deps.inbox.listUnconsumed(job.rootWorkspaceId)),
          {
            onFailure: () => [],
            onSuccess: (rows) => rows,
          },
        );
        const hasNewerInbox = unconsumed.some(
          (entry) =>
            entry.entryKey !== `humanmsg:${job.messageId}` &&
            entry.admittedAt >= job.updatedAt,
        );
        if (hasNewerInbox) return false;
      }
      return true;
    });

/**
 * OS Delivery Gate (Scheme B) pre-sweep for Root conversation jobs.
 *
 * Returns the set of `messageId`s that MUST be held out of
 * `runConversationResponseSettlementSweep` on this tick (either because an
 * external Verification is currently Open, or because an Auto-Rework round was
 * just queued). Jobs that pass, hit rework cap, conclude Unknown, or made 0
 * workspace mutations are left eligible for `runConversationResponseSettlementSweep`
 * (with `verificationId` / `verificationVerdict` already stamped when verified).
 */
export const evaluateDeliveryGateForProject = (
  deps: DeliveryGateDeps,
  projectId: ProjectId,
): Effect.Effect<ReadonlySet<string>, unknown> =>
  Effect.gen(function* () {
    const held = new Set<string>();
    if (deps.config.deliveryGateEnabled === false) {
      return held;
    }
    const maxAutoReworkRounds = Math.max(
      0,
      deps.config.deliveryGateMaxAutoReworkRounds ??
        DEFAULT_DELIVERY_GATE_MAX_AUTO_REWORK_ROUNDS,
    );
    const projectOpt = yield* deps.tx.transact(
      deps.projects.findById(projectId),
    );
    if (Option.isNone(projectOpt)) return held;
    const rootWorkspaceId = projectOpt.value.rootWorkspaceId;

    const runningJobs = yield* deps.tx.transact(
      deps.jobs.listRunning(projectId),
    );
    for (const job of runningJobs) {
      if (job.state._tag !== "Running") continue;
      // Delivery Gate gates Root -> Human deliveries only; Child workspaces
      // verify via WorkCompletion / Parent opt-in or unified Parent merge.
      if (job.rootWorkspaceId !== rootWorkspaceId) continue;

      const runningState = job.state;
      const executionOpt = yield* deps.tx.transact(
        deps.executions.findById(runningState.executionId),
      );
      if (Option.isNone(executionOpt)) continue;
      const execution = executionOpt.value;
      if (execution.state.status !== "Settled") continue;
      const settlement = execution.state.settlement;
      if (
        settlement._tag !== "Completed" ||
        settlement.result._tag !== "ConversationResponseProduced"
      ) {
        continue;
      }

      // Case 1: A DeliveryGate Verification is already attached to this job.
      if (job.verificationId !== undefined && job.verificationId !== null) {
        const verOpt = yield* deps.tx.transact(
          deps.verifications.findById(job.verificationId),
        );
        if (Option.isNone(verOpt)) {
          // Verification disappeared unexpectedly; settle transparently Unknown.
          const now = yield* deps.clock.now();
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationVerdict: "Unknown",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
        const verification = verOpt.value;
        if (verification.state.status === "Open") {
          held.add(String(job.messageId));
          continue;
        }
        const verdict = verification.state.verdict;
        const now = yield* deps.clock.now();
        const reworkCount = job.verificationReworkCount ?? 0;

        if (verdict === "Fail" && reworkCount < maxAutoReworkRounds) {
          let summaryText: string | null = null;
          if (deps.blobs !== undefined && verification.summaryRef !== null) {
            summaryText = yield* Effect.match(
              deps.blobs.get(verification.summaryRef as never),
              {
                onFailure: () => null,
                onSuccess: (bytes) => new TextDecoder().decode(bytes),
              },
            );
          }
          const reworkRound = reworkCount + 1;
          const feedbackText = formatVerificationFailureFeedback({
            verification,
            summaryText,
            reworkRound,
            maxReworkRounds: maxAutoReworkRounds,
          });
          if (deps.sessions !== undefined) {
            yield* Effect.match(
              deps.tx.transact(
                deps.sessions.appendEntry(execution.sessionId, {
                  entryKind: "Observation",
                  payload: {
                    source: "Runtime",
                    kind: "delivery_gate_verification_failed",
                    verificationId: verification.verificationId,
                    reworkRound,
                    observation: {
                      text: feedbackText,
                      truncated: false,
                    },
                  },
                }),
              ),
              {
                onFailure: () => undefined,
                onSuccess: () => undefined,
              },
            );
          }
          if (deps.cpuIrqs !== undefined && deps.cpuRuns !== undefined) {
            const cpuIrqs = deps.cpuIrqs;
            const cpuRuns = deps.cpuRuns;
            yield* Effect.match(
              deps.tx.transact(
                Effect.gen(function* () {
                  const activeRuns =
                    yield* cpuRuns.findActiveByWorkspace(rootWorkspaceId);
                  const activeRun = activeRuns[0];
                  if (activeRun === undefined) return;
                  yield* cpuIrqs.enqueueIdempotent({
                    irqId: `irq_dg_rework_${verification.verificationId}_${reworkRound}`,
                    executionId: activeRun.executionId,
                    workspaceId: rootWorkspaceId,
                    originFrontierEpoch: activeRun.frontierEpoch,
                    priority: 1,
                    sourceKind: "VERIFIER_FAIL",
                    trust: {
                      trustLevel: "CONTROL",
                      externalTainted: false,
                    },
                    dedupKey: `dg-rework:${verification.verificationId}:${reworkRound}`,
                    payloadMode: "INLINE",
                    inlineJson: JSON.stringify({
                      verificationId: verification.verificationId,
                      reworkRound,
                      maxAutoReworkRounds,
                      summaryRef: verification.summaryRef,
                    }),
                    blobId: null,
                    previewText: `Delivery Gate Verification ${verification.verificationId} failed (rework ${reworkRound}/${maxAutoReworkRounds})`,
                    payloadRegRef: null,
                    status: "PENDING",
                    createdAt: now,
                    consumedAt: null,
                  });
                }),
              ),
              {
                onFailure: () => undefined,
                onSuccess: () => undefined,
              },
            );
          }
          yield* deps.tx.transact(
            Effect.gen(function* () {
              yield* deps.attempts.settle({
                messageId: job.messageId,
                attemptNo: runningState.attemptNo,
                settledAt: now,
                settlementKind: "DeliveryGateRework",
                failureClass: null,
                failureFingerprint: `delivery-gate-fail:${verification.verificationId}`,
                retryDecision: { _tag: "RetryAt", nextEligibleAt: now },
              });
              yield* deps.jobs.transition({
                messageId: job.messageId,
                expectedRevision: job.revision,
                expectedState: "Running",
                next: {
                  ...job,
                  state: { _tag: "Queued" },
                  verificationId: null,
                  verificationVerdict: null,
                  verificationReworkCount: reworkRound,
                  revision: job.revision + 1,
                  updatedAt: now,
                },
              });
            }),
          );
          held.add(String(job.messageId));
          continue;
        }

        // Pass, Unknown, or Fail at rework cap -> stamp verdict and allow
        // settlement to Answered transparently.
        if (job.verificationVerdict !== verdict) {
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationVerdict: verdict,
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
        }
        continue;
      }

      // Case 2: No Verification attached yet — detect whether workspace files
      // were mutated relative to the job's baseline digest.
      const baseline = job.baselineChangesetDigest ?? null;
      if (baseline === null) continue;
      const currentSnapshot = yield* computeWorkspaceDigestEffect(
        deps.workspaces,
        deps.tx,
        rootWorkspaceId,
      );
      if (currentSnapshot === null || currentSnapshot.digest === baseline) {
        // Pure Q&A / 0 workspace mutations -> settle immediately, 0 overhead.
        continue;
      }

      // Mutated delivery! First check canonical Pass cache for this exact digest.
      if (
        deps.verifications.findLatestPassedByWorkspaceAndDigest !== undefined
      ) {
        const cachedPass = yield* deps.tx.transact(
          deps.verifications.findLatestPassedByWorkspaceAndDigest(
            rootWorkspaceId,
            currentSnapshot.digest,
          ),
        );
        if (Option.isSome(cachedPass)) {
          const now = yield* deps.clock.now();
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationId: cachedPass.value.verificationId,
                verificationVerdict: "Pass",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
      }

      // Check if an Open workspace verification already exists (e.g. concurrent
      // manual trigger) before starting a new one.
      if (deps.verifications.findOpenByWorkspace !== undefined) {
        const existingOpen = yield* deps.tx.transact(
          deps.verifications.findOpenByWorkspace(rootWorkspaceId),
        );
        if (Option.isSome(existingOpen)) {
          if (existingOpen.value.changesetDigest === currentSnapshot.digest) {
            const now = yield* deps.clock.now();
            yield* deps.tx.transact(
              deps.jobs.transition({
                messageId: job.messageId,
                expectedRevision: job.revision,
                expectedState: "Running",
                next: {
                  ...job,
                  verificationId: existingOpen.value.verificationId,
                  verificationVerdict: null,
                  revision: job.revision + 1,
                  updatedAt: now,
                },
              }),
            );
          }
          held.add(String(job.messageId));
          continue;
        }
      }

      // Read authoritative human prompt for kernel-built missionSnapshot.
      const promptRows = yield* withSerializedSqliteRead(
        deps.sql,
        deps.sql.unsafe<{ readonly body_ref: string }>(
          "SELECT body_ref FROM human_messages WHERE message_id = ? LIMIT 1",
          [job.messageId],
        ),
      );
      const humanRequest = promptRows[0]?.body_ref ?? "";
      const missionSnapshot = buildDeliveryGateMission({
        humanRequest,
        treePath: currentSnapshot.treePath,
      });

      const seed = `${job.messageId}:${runningState.executionId}:${currentSnapshot.digest}`;
      const verificationId =
        `ver_${newUuid7("delivery-gate-ver", seed)}` as VerificationId;
      const verifierExecutionId =
        `exe_${newUuid7("delivery-gate-exec", seed)}` as ExecutionId;
      const commandId =
        `cmd_${newUuid7("delivery-gate-cmd", seed)}` as CommandId;
      const now = yield* deps.clock.now();
      const actor = String(deps.config.principal) as Actor;
      const payload: StartWorkspaceVerificationPayload = {
        verificationId,
        workspaceId: rootWorkspaceId,
        triggerKind: "DeliveryGate",
        tier: "Standard",
        missionSnapshot,
        verifierExecutionId,
        sourceExecutionId: runningState.executionId,
        changesetDigest: currentSnapshot.digest,
      };
      const outcome = yield* deps.gateway
        .execute<
          StartWorkspaceVerificationPayload,
          StartWorkspaceVerificationResult
        >(
          {
            commandType: "StartWorkspaceVerification",
            commandId,
            projectId,
            actor,
            issuedAt: now,
            causationRef: String(job.messageId),
            payload,
          },
          {
            _tag: "System",
            principal: deps.config.principal,
            causationRef: `delivery-gate:${job.messageId}`,
          },
          {
            _tag: "StartWorkspaceVerificationAuthority",
            principal: deps.config.principal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "StartWorkspaceVerification",
              projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId,
            targetWorkspaceId: rootWorkspaceId,
            triggerKind: "DeliveryGate",
          },
        )
        .pipe(Effect.result);

      if (
        outcome._tag === "Success" &&
        outcome.success.resolution._tag === "Committed"
      ) {
        const started = outcome.success.resolution.result;
        if (started.state === "ReusedPass") {
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationId: started.verificationId,
                verificationVerdict: "Pass",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
        yield* deps.tx.transact(
          deps.jobs.transition({
            messageId: job.messageId,
            expectedRevision: job.revision,
            expectedState: "Running",
            next: {
              ...job,
              verificationId: started.verificationId,
              verificationVerdict: null,
              revision: job.revision + 1,
              updatedAt: now,
            },
          }),
        );
        held.add(String(job.messageId));
      }
    }
    return held;
  });
