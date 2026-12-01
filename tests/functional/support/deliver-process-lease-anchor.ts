import { DatabaseSync } from "node:sqlite";
import {
  appendSafeDaemonStdout,
  deliverChild,
  type ProcessProbe,
  readPublicAttention,
  recordProcessProbe,
} from "./deliver-process-probes.js";
import {
  expireExecutionLeaseAfterOwnerExitForQualification,
  type LeaseQualificationTuple,
  type QualificationDaemonController,
  type QualificationLeaseOwnerEvidence,
} from "./lease-qualification.js";
import type { ProductionFixture } from "./production-fixture.js";
import type { PublicClient } from "./public-client.js";

export interface LeaseOwnerProcessAnchor {
  readonly executionId: string;
  readonly processId: number;
  readonly workerId: string;
  readonly workerIncarnationId: string;
}

const leaseOwnerAnchorControllers = new WeakMap<
  LeaseOwnerProcessAnchor,
  QualificationDaemonController
>();

export const captureLeaseOwnerProcessAnchor = (input: {
  readonly executionId: string;
  readonly probes: ReadonlyArray<ProcessProbe>;
  readonly daemon: QualificationDaemonController;
}): LeaseOwnerProcessAnchor => {
  const snapshot = input.daemon.snapshot();
  if (
    snapshot === null ||
    snapshot.pid === undefined ||
    !snapshot.alive ||
    snapshot.exitCode !== null ||
    snapshot.signalCode !== null
  ) {
    throw new Error(
      `P37 owner anchor requires the live daemon controller: ${JSON.stringify({ executionId: input.executionId, snapshot })}`,
    );
  }
  const processProbes = input.probes.filter(
    (probe) =>
      probe.executionId === input.executionId &&
      probe.boundary === "AH10AfterLeaseAcquired" &&
      probe.processId === snapshot.pid,
  );
  if (processProbes.length === 0) {
    throw new Error(
      `P37 owner anchor has no observed lease-acquisition probe: ${JSON.stringify({ executionId: input.executionId, processId: snapshot.pid })}`,
    );
  }
  const identities = new Set(
    processProbes.map(
      (probe) =>
        `${probe.workerId ?? ""}\u0000${probe.workerIncarnationId ?? ""}`,
    ),
  );
  const probe = processProbes.at(-1);
  if (
    identities.size !== 1 ||
    probe?.workerId === undefined ||
    probe.workerId.length === 0 ||
    probe.workerIncarnationId === undefined ||
    probe.workerIncarnationId.length === 0 ||
    probe.fencingGeneration === undefined ||
    !Number.isSafeInteger(probe.fencingGeneration) ||
    probe.fencingGeneration < 0
  ) {
    throw new Error(
      `P37 owner anchor has conflicting or incomplete lease-acquisition probes: ${JSON.stringify({ executionId: input.executionId, processId: snapshot.pid, processProbes })}`,
    );
  }
  const anchor: LeaseOwnerProcessAnchor = Object.freeze({
    executionId: input.executionId,
    processId: snapshot.pid,
    workerId: probe.workerId,
    workerIncarnationId: probe.workerIncarnationId,
  });
  leaseOwnerAnchorControllers.set(anchor, input.daemon);
  return anchor;
};

const leaseOwnerEvidenceAfterOwnerExit = async (input: {
  readonly databaseFile: string;
  readonly probes: ReadonlyArray<ProcessProbe>;
  readonly executionId: string;
  readonly daemon: QualificationDaemonController;
  readonly ownerAnchor: LeaseOwnerProcessAnchor;
  readonly daemonErrors?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}): Promise<QualificationLeaseOwnerEvidence> => {
  const readLease = () => {
    const leaseDb = new DatabaseSync(input.databaseFile, { readOnly: true });
    try {
      return leaseDb
        .prepare(
          `SELECT execution_id, worker_id, worker_incarnation_id, generation,
                  expires_at FROM execution_leases WHERE execution_id = ?`,
        )
        .get(input.executionId) as LeaseQualificationTuple | undefined;
    } finally {
      leaseDb.close();
    }
  };
  const recentProbeGenerations = () =>
    input.probes
      .filter(
        (probe) =>
          probe.executionId === input.executionId &&
          probe.boundary === "AH10AfterLeaseAcquired",
      )
      .slice(-16)
      .map((probe) => ({
        processId: probe.processId,
        generation: probe.fencingGeneration,
        workerId: probe.workerId,
        workerIncarnationId: probe.workerIncarnationId,
      }));
  const ownerProbeCandidates = () =>
    input.probes.filter(
      (probe) =>
        probe.executionId === input.executionId &&
        probe.boundary === "AH10AfterLeaseAcquired",
    );
  const anchoredProbeCandidates = () =>
    ownerProbeCandidates().filter(
      (probe) =>
        probe.processId === input.ownerAnchor.processId &&
        probe.workerId === input.ownerAnchor.workerId &&
        probe.workerIncarnationId === input.ownerAnchor.workerIncarnationId,
    );
  const diagnostic = (
    message: string,
    processId: number | undefined,
    lease: LeaseQualificationTuple | undefined,
  ) =>
    new Error(
      `${message}: ${JSON.stringify({
        executionId: input.executionId,
        pid: processId ?? null,
        lease: lease ?? null,
        recentProbeGenerations: recentProbeGenerations(),
        daemonErrors:
          input.daemonErrors?.slice(-8).map((line) => line.slice(-1_000)) ?? [],
        daemon: input.daemon.snapshot(),
      })}`,
    );
  const assertExitedProcess = (): number => {
    const snapshot = input.daemon.snapshot();
    if (
      snapshot === null ||
      snapshot.pid !== input.ownerAnchor.processId ||
      snapshot.alive ||
      (snapshot.exitCode === null && snapshot.signalCode === null)
    ) {
      throw diagnostic(
        "P37 owner evidence requires the anchored daemon to have exited",
        input.ownerAnchor.processId,
        readLease(),
      );
    }
    return snapshot.pid;
  };
  const sameTuple = (
    actual: LeaseQualificationTuple | undefined,
    expected: LeaseQualificationTuple,
  ) =>
    actual !== undefined &&
    actual.execution_id === expected.execution_id &&
    actual.worker_id === expected.worker_id &&
    actual.worker_incarnation_id === expected.worker_incarnation_id &&
    Number(actual.generation) === Number(expected.generation) &&
    actual.expires_at === expected.expires_at;
  const probeGeneration = (probe: ProcessProbe) => {
    const generation = probe.fencingGeneration;
    return generation !== undefined &&
      Number.isSafeInteger(generation) &&
      generation >= 0
      ? generation
      : undefined;
  };
  const probeMatchesTuple = (
    probe: ProcessProbe,
    lease: LeaseQualificationTuple,
    processId: number,
  ) =>
    probe.processId === processId &&
    probe.workerId === lease.worker_id &&
    probe.workerIncarnationId === lease.worker_incarnation_id &&
    probeGeneration(probe) === Number(lease.generation);
  const probeMatchesAnchor = (probe: ProcessProbe) =>
    probe.executionId === input.ownerAnchor.executionId &&
    probe.processId === input.ownerAnchor.processId &&
    probe.workerId === input.ownerAnchor.workerId &&
    probe.workerIncarnationId === input.ownerAnchor.workerIncarnationId;
  const assertNoProbeConflict = (
    processId: number,
    lease: LeaseQualificationTuple,
  ) => {
    const targetGeneration = Number(lease.generation);
    const candidates = ownerProbeCandidates();
    const conflictingTarget = candidates.find(
      (probe) =>
        probeGeneration(probe) === targetGeneration &&
        (!probeMatchesAnchor(probe) ||
          !probeMatchesTuple(probe, lease, processId)),
    );
    const contradictoryHigher = candidates.find(
      (probe) =>
        probe.workerIncarnationId === lease.worker_incarnation_id &&
        (probeGeneration(probe) ?? -1) > targetGeneration,
    );
    if (conflictingTarget !== undefined || contradictoryHigher !== undefined) {
      throw diagnostic(
        conflictingTarget !== undefined
          ? "P37 conflicting owner probe exists at the durable generation"
          : "P37 same-incarnation probe exceeds the durable lease generation",
        processId,
        lease,
      );
    }
  };
  const latestStablePriorProbe = (
    processId: number,
    lease: LeaseQualificationTuple,
  ) =>
    anchoredProbeCandidates()
      .filter((probe) => {
        const generation = probeGeneration(probe);
        return (
          probe.processId === processId &&
          probe.workerId === lease.worker_id &&
          probe.workerIncarnationId === lease.worker_incarnation_id &&
          generation !== undefined &&
          generation < Number(lease.generation)
        );
      })
      .sort(
        (left, right) =>
          (probeGeneration(right) ?? -1) - (probeGeneration(left) ?? -1),
      )[0];

  if (
    input.ownerAnchor.executionId !== input.executionId ||
    leaseOwnerAnchorControllers.get(input.ownerAnchor) !== input.daemon
  ) {
    throw diagnostic(
      "P37 owner anchor does not belong to this execution and daemon controller",
      input.ownerAnchor.processId,
      readLease(),
    );
  }
  const processId = assertExitedProcess();
  const initialLease = readLease();
  if (
    initialLease === undefined ||
    initialLease.execution_id !== input.executionId ||
    initialLease.worker_id !== input.ownerAnchor.workerId ||
    initialLease.worker_incarnation_id !== input.ownerAnchor.workerIncarnationId
  ) {
    throw diagnostic(
      "P37 durable lease row is absent or differs from the live-process anchor",
      processId,
      initialLease,
    );
  }
  const durableGeneration = Number(initialLease.generation);
  if (!Number.isSafeInteger(durableGeneration) || durableGeneration < 0) {
    throw diagnostic(
      "P37 durable lease generation is not a safe nonnegative integer",
      processId,
      initialLease,
    );
  }
  const deadline = Date.now() + (input.timeoutMs ?? 5_000);
  const pollIntervalMs = input.pollIntervalMs ?? 20;
  for (;;) {
    assertExitedProcess();
    const currentLease = readLease();
    if (!sameTuple(currentLease, initialLease)) {
      throw diagnostic(
        "P37 durable lease tuple changed while awaiting owner stdout",
        processId,
        currentLease,
      );
    }
    assertNoProbeConflict(processId, initialLease);
    const probe = anchoredProbeCandidates().find((candidate) =>
      probeMatchesTuple(candidate, initialLease, processId),
    );
    if (probe !== undefined) {
      assertExitedProcess();
      const finalLease = readLease();
      if (!sameTuple(finalLease, initialLease)) {
        throw diagnostic(
          "P37 durable lease tuple changed after exact owner probe arrived",
          processId,
          finalLease,
        );
      }
      return {
        executionId: input.executionId,
        processId,
        workerId: initialLease.worker_id,
        workerIncarnationId: initialLease.worker_incarnation_id,
        generation: durableGeneration,
        provenance: "ExactLeaseAcquireProbe",
      };
    }
    if (Date.now() >= deadline) {
      const priorProbe = latestStablePriorProbe(processId, initialLease);
      if (priorProbe !== undefined) {
        assertExitedProcess();
        const finalLease = readLease();
        if (!sameTuple(finalLease, initialLease)) {
          throw diagnostic(
            "P37 durable lease tuple changed after stable-incarnation evidence",
            processId,
            finalLease,
          );
        }
        return {
          executionId: input.executionId,
          processId,
          workerId: initialLease.worker_id,
          workerIncarnationId: initialLease.worker_incarnation_id,
          generation: durableGeneration,
          provenance: "DurableGenerationWithStableIncarnation",
        };
      }
      throw diagnostic(
        `P37 exact owner probe did not arrive within ${input.timeoutMs ?? 5_000}ms and no stable-incarnation prior probe exists`,
        processId,
        currentLease,
      );
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, pollIntervalMs));
  }
};

export const expireLeaseForQualification = async (input: {
  readonly databaseFile: string;
  readonly executionId: string;
  readonly daemon: QualificationDaemonController;
  readonly ownerAnchor: LeaseOwnerProcessAnchor;
  readonly probes: ReadonlyArray<ProcessProbe>;
  readonly daemonErrors?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}) => {
  const ownerEvidence = await leaseOwnerEvidenceAfterOwnerExit(input);
  const leaseDb = new DatabaseSync(input.databaseFile, { readOnly: true });
  let lease:
    | {
        readonly execution_id: string;
        readonly worker_id: string;
        readonly worker_incarnation_id: string;
        readonly generation: number;
        readonly expires_at: string;
      }
    | undefined;
  try {
    lease = leaseDb
      .prepare(
        `SELECT execution_id, worker_id, worker_incarnation_id, generation,
                expires_at FROM execution_leases WHERE execution_id = ?`,
      )
      .get(input.executionId) as typeof lease;
  } finally {
    leaseDb.close();
  }
  if (lease === undefined)
    throw new Error(`P37 lease ${input.executionId} is absent before takeover`);
  if (
    !Number.isSafeInteger(Number(lease.generation)) ||
    Number(lease.generation) < 0 ||
    ownerEvidence.executionId !== input.executionId ||
    ownerEvidence.workerId !== lease.worker_id ||
    ownerEvidence.workerIncarnationId !== lease.worker_incarnation_id ||
    ownerEvidence.generation !== Number(lease.generation)
  ) {
    throw new Error(
      `P37 lease owner evidence does not match durable tuple: ${JSON.stringify({
        executionId: input.executionId,
        lease,
        ownerEvidence,
      })}`,
    );
  }
  const expired = await expireExecutionLeaseAfterOwnerExitForQualification({
    databaseFile: input.databaseFile,
    executionId: input.executionId,
    expected: {
      generation: Number(lease.generation),
      expiresAt: lease.expires_at,
      workerId: lease.worker_id,
      workerIncarnationId: lease.worker_incarnation_id,
    },
    daemon: input.daemon,
    ownerEvidence,
  });
  return {
    ...expired,
    ownerEvidenceProvenance: ownerEvidence.provenance,
  };
};

export const startRecoveryDaemon = (
  fixture: ProductionFixture,
  role: "new",
  probes: ProcessProbe[],
  boundaries?: string,
  maxNoProgressTurns?: number,
  diagnostics = false,
  settlementExecutionId?: string,
  daemonStdoutLines?: string[],
) =>
  fixture.startAdditionalDaemon({
    entry: deliverChild,
    daemonEnvironment: {
      ARBOR_P37_ROLE: role,
      ...(boundaries === undefined
        ? {}
        : {
            ARBOR_P37_PAUSE_ROLE: role,
            ARBOR_P37_PAUSE_BOUNDARY: boundaries,
          }),
      ...(maxNoProgressTurns === undefined
        ? {}
        : {
            ARBOR_P37_MAX_NO_PROGRESS_TURNS: String(maxNoProgressTurns),
          }),
      ...(diagnostics ? { ARBOR_P37_DIAGNOSTICS: "1" } : {}),
      ...(settlementExecutionId === undefined
        ? {}
        : { ARBOR_P37_SETTLEMENT_EXECUTION_ID: settlementExecutionId }),
    },
    onStdout: (line) => {
      if (daemonStdoutLines !== undefined) {
        appendSafeDaemonStdout(daemonStdoutLines, line);
      }
      try {
        const probe = JSON.parse(line) as ProcessProbe;
        if (probe.tag === "P37_DELIVER_PROBE") {
          const diagnosticBoundary =
            probe.boundary === "SchedulerTickEnter" ||
            probe.boundary === "SchedulerTickExit" ||
            probe.boundary === "PollConsumersEnter" ||
            probe.boundary === "PollConsumersExit" ||
            probe.boundary === "WorkspaceWakeEnter" ||
            probe.boundary === "WorkspaceWakeExit" ||
            probe.boundary === "WorkspaceResumeEnter" ||
            probe.boundary === "WorkspaceResumeExit" ||
            probe.boundary === "ActiveExecutionQueryEnter" ||
            probe.boundary === "ActiveExecutionQueryExit" ||
            probe.boundary === "PreDispatchCheckEnter" ||
            probe.boundary === "PreDispatchCheckExit" ||
            probe.boundary === "RunExecutionEnter" ||
            probe.boundary === "RunExecutionExit" ||
            probe.boundary === "P10TryClaimBegin" ||
            probe.boundary === "P10TryClaimResult";
          if (diagnosticBoundary) {
            const oldest = probes.findIndex(
              (item) =>
                item.boundary === "SchedulerTickEnter" ||
                item.boundary === "SchedulerTickExit" ||
                item.boundary === "PollConsumersEnter" ||
                item.boundary === "PollConsumersExit" ||
                item.boundary === "WorkspaceWakeEnter" ||
                item.boundary === "WorkspaceWakeExit" ||
                item.boundary === "WorkspaceResumeEnter" ||
                item.boundary === "WorkspaceResumeExit" ||
                item.boundary === "ActiveExecutionQueryEnter" ||
                item.boundary === "ActiveExecutionQueryExit" ||
                item.boundary === "PreDispatchCheckEnter" ||
                item.boundary === "PreDispatchCheckExit" ||
                item.boundary === "RunExecutionEnter" ||
                item.boundary === "RunExecutionExit" ||
                item.boundary === "P10TryClaimBegin" ||
                item.boundary === "P10TryClaimResult",
            );
            const count = probes.filter(
              (item) =>
                item.boundary === "SchedulerTickEnter" ||
                item.boundary === "SchedulerTickExit" ||
                item.boundary === "PollConsumersEnter" ||
                item.boundary === "PollConsumersExit" ||
                item.boundary === "WorkspaceWakeEnter" ||
                item.boundary === "WorkspaceWakeExit" ||
                item.boundary === "WorkspaceResumeEnter" ||
                item.boundary === "WorkspaceResumeExit" ||
                item.boundary === "ActiveExecutionQueryEnter" ||
                item.boundary === "ActiveExecutionQueryExit" ||
                item.boundary === "PreDispatchCheckEnter" ||
                item.boundary === "PreDispatchCheckExit" ||
                item.boundary === "RunExecutionEnter" ||
                item.boundary === "RunExecutionExit" ||
                item.boundary === "P10TryClaimBegin" ||
                item.boundary === "P10TryClaimResult",
            ).length;
            if (count >= 256 && oldest >= 0) probes.splice(oldest, 1);
          }
          recordProcessProbe(probes, probe);
        }
      } catch {
        // The fixture retains stderr; unrelated stdout is not a P37 signal.
      }
    },
  });

export const restartDeliverNormally = async (fixture: ProductionFixture) =>
  fixture.restart({
    entry: deliverChild,
    daemonEnvironment: { ARBOR_P37_ROLE: "new" },
  });

export const publicDeliverReplayRows = async (
  client: PublicClient,
  projectId: string,
) => {
  const attention = await readPublicAttention(client, projectId);
  return attention.rows.filter((row) => row.source === "DeliverReplayFailure");
};
