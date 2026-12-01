import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  createFunctionalProject,
  functionalId,
  submitHumanMessage,
  waitForPublic,
} from "../../functional/support/public-client.js";
import {
  armProviderResponseGate,
  captureWorkspaceSnapshot,
  discoverProductionProviderConfig,
  finishRealProviderFixture,
  makeDeadlinePublicClient,
  type ProviderCapture,
  type RealProviderConfig,
  readProviderCaptures,
  releaseProviderResponse,
  repositoryBuildAssets,
  startedProviderRequests,
  startRealProviderFixture,
  updateProviderResponseGateSelector,
  validateRealJourneyEvidenceRoot,
  waitForHeldProviderResponse,
  writeRealProviderEvidence,
} from "./public-real-journey-support.js";

const OPT_IN = "ARBOR_RUN_REAL_PUBLIC_S2";
const EVIDENCE_ROOT = "ARBOR_PUBLIC_REAL_EVIDENCE_ROOT";
const JOURNEY_BUDGET_MS = 20 * 60_000;
const configReadiness = discoverProductionProviderConfig();
const buildMissing = repositoryBuildAssets();
const evidenceRootReadiness = validateRealJourneyEvidenceRoot(
  process.env[EVIDENCE_ROOT],
);
const skipReason =
  process.env[OPT_IN] !== "1"
    ? `set ${OPT_IN}=1 to explicitly opt in`
    : !configReadiness.ready
      ? configReadiness.reason
      : !evidenceRootReadiness.ready
        ? evidenceRootReadiness.reason
        : buildMissing.length > 0
          ? `REAL NOT QUALIFIED: build ${buildMissing.join(" and ")}`
          : undefined;

import {
  approveExactPatchIfPending,
  capturedSystemPrompt,
  heldResponseContainsActionCall,
  readCriticalSteerSnapshot,
  redact,
  waitForExactWorkApproval,
  waitForWork,
} from "./public-s2-helpers.js";
import { runS2NonCriticalStopOrSteerBranch } from "./public-s2-noncritical.js";

const runJourney = async (input: {
  readonly config: RealProviderConfig;
  readonly evidenceRoot: string;
  readonly marker: string;
  readonly mode: "normal-steer" | "immediate-stop" | "critical-steer";
}): Promise<void> => {
  const deadlineAt = Date.now() + JOURNEY_BUDGET_MS;
  const run = await startRealProviderFixture({
    config: input.config,
    evidenceRoot: input.evidenceRoot,
    journeyId: input.marker.toLowerCase(),
    responseGate: true,
  });
  const { fixture, captureFile } = run;
  const releasedHeldRequestIds = new Set<string>();
  const releaseTrackedProviderResponse = (requestId: string): void => {
    releaseProviderResponse(run, requestId);
    releasedHeldRequestIds.add(requestId);
    pendingHeldRequestIds.delete(requestId);
  };
  const pendingHeldRequestIds = new Set<string>();
  const waitForTrackedHeldProviderResponse = async (
    input: Parameters<typeof waitForHeldProviderResponse>[1],
  ): Promise<ProviderCapture> => {
    const capture = await waitForHeldProviderResponse(run, input);
    pendingHeldRequestIds.add(capture.requestId);
    return capture;
  };
  let pass = false;
  let failure: string | undefined;
  const state: Record<string, unknown> = {
    mode: input.mode,
    fixtureDirectory: fixture.directory,
    databaseFile: fixture.databaseFile,
    workspaceDirectory: fixture.workspaceDirectory,
    failureRetention:
      "fixture and private evidence are retained on any failure",
  };
  try {
    const client = makeDeadlinePublicClient(fixture, deadlineAt);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      `Real public S2 ${input.marker}`,
      { resourceSelection: "Profile" },
    );
    state.project = project;
    const workspaceBaseline = captureWorkspaceSnapshot(
      fixture.workspaceDirectory,
    );
    state.workspaceBaseline = workspaceBaseline;
    await client.command(project.projectId, "GrantPermission", {
      permissionGrantId: functionalId("pgr"),
      issuer: "user:local",
      subject: { _tag: "WorkspaceAgent", workspaceId: project.rootWorkspaceId },
      capability: "fs:write",
      target: project.rootWorkspaceId,
      expiresAt: new Date(deadlineAt).toISOString(),
    });
    const fileName = `${input.mode}-${input.marker.toLowerCase()}.txt`;
    const initialContent = `S2 initial ${input.marker}`;
    await submitHumanMessage(
      client,
      project,
      `请在当前项目工作区创建文件 ${fileName}，唯一一行内容严格为 ${initialContent}，并读回核对。如果需要审批请先提出。不要使用 shell、网络或其他工作区。任务标记 ${input.marker}`,
    );
    const approval = await waitForExactWorkApproval(
      client,
      project,
      input.marker,
      deadlineAt,
    );
    const workGateSelector = {
      requiredAdvertisedToolName: "patch",
      requiredMessageText: input.marker,
    } as const;
    armProviderResponseGate(run, workGateSelector);
    await client.command(project.projectId, "ResolveControlApproval", {
      approvalId: approval.approvalId,
      expectedRevision: approval.revision,
      decision: "Approve",
      reason: `approve bounded S2 Work ${input.marker}`,
    });
    const work = await waitForWork(
      client,
      project.rootWorkspaceId,
      input.marker,
      deadlineAt,
    );
    if (work === null || work.workId === undefined)
      throw new Error("public current-work omitted Work identity");
    const rootStarts = Math.max(
      0,
      ...startedProviderRequests(readProviderCaptures(captureFile)).map(
        (capture) => capture.sequence,
      ),
    );
    const firstHeldResponse = await waitForTrackedHeldProviderResponse({
      afterSequence: rootStarts - 1,
      deadlineAt,
      selector: workGateSelector,
    });
    expect(capturedSystemPrompt(firstHeldResponse)).toContain(
      "In a WorkspaceWork turn bound to a current Work, you are the executing agent responsible for advancing that Work",
    );
    expect(capturedSystemPrompt(firstHeldResponse)).not.toContain(
      "RootConversation intentionally has no executable Work tools",
    );
    state.workId = work.workId;
    state.workRevisionAtAdmission = work.revision;

    const beforeReadStarts = startedProviderRequests(
      readProviderCaptures(captureFile),
    ).length;
    const beforeReadRevision = work.revision;
    const readOnlyViews = await Promise.all([
      client.view("responsibility-tree", { projectId: project.projectId }),
      client.view("workspace-detail", { workspaceId: project.rootWorkspaceId }),
      client.view("current-work", { workspaceId: project.rootWorkspaceId }),
      client.view("work-detail", {
        projectId: project.projectId,
        workspaceId: project.rootWorkspaceId,
        workId: work.workId,
      }),
      client.view("transcript", {
        workspaceId: project.rootWorkspaceId,
        limit: 20,
        conversationOnly: true,
      }),
    ]);
    const workAfterRead = await client.view<typeof work>("current-work", {
      workspaceId: project.rootWorkspaceId,
    });
    expect(workAfterRead?.revision).toBe(work.revision);
    expect(JSON.stringify(readOnlyViews)).toContain(work.workId);
    expect(readOnlyViews[3]).toMatchObject({
      workId: work.workId,
      workspaceId: project.rootWorkspaceId,
      revision: work.revision,
    });
    expect(
      startedProviderRequests(readProviderCaptures(captureFile)),
    ).toHaveLength(beforeReadStarts);
    state.readOnlyViewNames = [
      "responsibility-tree",
      "workspace-detail",
      "current-work",
      "work-detail",
      "transcript",
    ];
    state.readOnlyViewsReturned = readOnlyViews.map(
      (view) => view !== undefined && view !== null,
    );
    state.providerStartsBeforeAndAfterRead = beforeReadStarts;
    state.revisionBeforeAndAfterRead = work.revision;

    const proofPath = join(fixture.workspaceDirectory, fileName);
    if (input.mode === "normal-steer") {
      const correctionMarker = `S2-CORRECTION-${input.marker}`;
      const correctedContent = `S2 corrected ${input.marker}`;
      await client.command(project.projectId, "SteerWork", {
        workId: work.workId,
        workspaceId: project.rootWorkspaceId,
        expectedWorkRevision: work.revision,
        steer: {
          severity: "Normal",
          operation: {
            kind: "ContractAmendment",
            amendment: {
              objective: `在当前项目工作区创建文件 ${fileName}，唯一一行内容严格为 ${correctedContent}，并读回核对。${correctionMarker}`,
              why: `用户以 Normal Steer 将目标内容纠正为 ${correctedContent}；保留当前任务脉络并按新合同完成。${correctionMarker}`,
              constraints: [
                "只使用 patch 创建或修正目标文件，并用 read 读回核对。",
                "不得使用 shell 或网络。",
                "不得访问或创建其他 Workspace，也不得分派子 Work。",
              ],
              completionExpectation: `当前项目工作区根目录存在 ${fileName}，其内容逐字符严格等于 ${correctedContent}。`,
              verificationMission: {
                goal: `独立核验 ${fileName} 存在且内容与纠正后的要求逐字符一致。`,
                criteria: [
                  {
                    criterionId: "file-exists",
                    requirement: `当前项目工作区根目录存在 ${fileName}。`,
                    required: true,
                  },
                  {
                    criterionId: "exact-content",
                    requirement: `read 读回内容逐字符严格等于 ${correctedContent}。`,
                    required: true,
                  },
                ],
                riskRequirements: [
                  "不得使用 shell。",
                  "不得使用网络。",
                  "不得访问或创建其他 Workspace，也不得分派子 Work。",
                ],
              },
            },
          },
        },
        provenance: { source: "HumanInput" },
      });
      const steeredCurrentWork = await client.view<{
        workId?: string;
        revision: number;
      } | null>("current-work", { workspaceId: project.rootWorkspaceId });
      expect(steeredCurrentWork?.workId).toBe(work.workId);
      expect(steeredCurrentWork?.revision).toBe(work.revision + 1);
      state.normalSteerMarker = correctionMarker;
      state.normalSteerReceipt = "Committed";
      const correctionRequestSelector = {
        ...workGateSelector,
        requiredMessageText: correctionMarker,
      } as const;
      updateProviderResponseGateSelector(run, correctionRequestSelector);
      let lastSequence = firstHeldResponse.sequence;
      releaseTrackedProviderResponse(firstHeldResponse.requestId);
      let correctionRequest: ProviderCapture | undefined;
      while (Date.now() < deadlineAt && correctionRequest === undefined) {
        await approveExactPatchIfPending({
          client,
          project,
          workId: work.workId,
          marker: input.marker,
          deadlineAt,
        });
        try {
          correctionRequest = await waitForTrackedHeldProviderResponse({
            afterSequence: lastSequence,
            deadlineAt: Math.min(deadlineAt, Date.now() + 1_000),
            selector: correctionRequestSelector,
          });
        } catch {
          // Hook attaches request messages to response-held/complete records,
          // not request-start records. Keep exact-scope approvals progressing
          // while waiting for the actual corrected Work request to return.
        }
      }
      if (correctionRequest === undefined)
        throw new Error(
          "REAL NOT QUALIFIED: correction absent from the subsequent real Provider request",
        );
      lastSequence = correctionRequest.sequence;
      state.correctionProviderRequestId = correctionRequest.requestId;
      state.correctionInRealProviderRequest = true;
      releaseTrackedProviderResponse(correctionRequest.requestId);
      let correctedContentObserved = false;
      let verification:
        | {
            verdict: string;
            verificationId?: string;
            targetWorkRevision?: number;
          }
        | undefined;
      while (
        Date.now() < deadlineAt &&
        (!correctedContentObserved || verification?.verdict !== "Pass")
      ) {
        await approveExactPatchIfPending({
          client,
          project,
          workId: work.workId,
          marker: input.marker,
          deadlineAt,
        });
        try {
          const held = await waitForTrackedHeldProviderResponse({
            afterSequence: lastSequence,
            deadlineAt: Math.min(deadlineAt, Date.now() + 1_000),
            selector: workGateSelector,
          });
          lastSequence = held.sequence;
          releaseTrackedProviderResponse(held.requestId);
        } catch {
          // Check public lifecycle state between genuine upstream responses.
        }
        correctedContentObserved =
          existsSync(proofPath) &&
          readFileSync(proofPath, "utf8") === correctedContent;
        try {
          const latest = await client.view<{
            verdict: string;
            verificationId?: string;
            targetWorkRevision?: number;
          }>("verification", { workId: work.workId });
          if (latest.verdict === "Pass" && latest.verificationId !== undefined)
            verification = latest;
        } catch {
          // No verification projection until the producer claims completion.
        }
      }
      if (
        !correctedContentObserved ||
        verification?.verdict !== "Pass" ||
        verification.verificationId === undefined
      ) {
        throw new Error(
          "REAL NOT QUALIFIED: corrected effect and independent Verification PASS did not converge",
        );
      }
      const workspaceAfterSteer = captureWorkspaceSnapshot(
        fixture.workspaceDirectory,
      );
      for (const [path, entry] of Object.entries(workspaceBaseline.entries)) {
        expect(workspaceAfterSteer.entries[path]).toEqual(entry);
      }
      const newWorkspaceEntries = Object.keys(workspaceAfterSteer.entries)
        .filter((path) => !Object.hasOwn(workspaceBaseline.entries, path))
        .sort();
      expect(newWorkspaceEntries).toEqual([fileName]);
      expect(workspaceAfterSteer.entries[fileName]).toMatchObject({
        kind: "file",
        size: Buffer.byteLength(correctedContent, "utf8"),
      });
      state.workspaceAfterNormalSteer = workspaceAfterSteer;
      const beforeAcceptance = await client.view<{
        lifecycle: string;
        revision: number;
      }>("work-detail", {
        projectId: project.projectId,
        workspaceId: project.rootWorkspaceId,
        workId: work.workId,
      });
      expect(beforeAcceptance.lifecycle).toBe("Open");
      expect(verification.targetWorkRevision).toBe(beforeAcceptance.revision);
      expect(beforeReadRevision).toBe(work.revision);
      expect(beforeAcceptance.revision).toBeGreaterThan(work.revision);
      await client.command(project.projectId, "AcceptWorkOutcome", {
        acceptanceId: functionalId("acc"),
        workId: work.workId,
        targetWorkRevision: verification.targetWorkRevision,
        verificationId: verification.verificationId,
      });
      const completed = await waitForPublic(
        () =>
          client.view<{
            lifecycle: string;
            revision: number;
            acceptedResult?: unknown;
          }>("work-detail", {
            projectId: project.projectId,
            workspaceId: project.rootWorkspaceId,
            workId: work.workId,
          }),
        (detail) =>
          detail.lifecycle === "Completed" &&
          detail.acceptedResult !== undefined,
        Math.max(1, deadlineAt - Date.now()),
      );
      state.finalWork = completed;
      state.verification = verification;
      expect(verification.verdict).toBe("Pass");
      const globalAfterAcceptance = await client.view<{
        nodes: Array<{
          workspaceId: string;
          currentWork: { workId?: string } | null;
        }>;
      }>("responsibility-tree", { projectId: project.projectId });
      expect(
        globalAfterAcceptance.nodes.find(
          (node) => node.workspaceId === project.rootWorkspaceId,
        )?.currentWork ?? null,
      ).toBeNull();
      state.globalAfterAcceptance = globalAfterAcceptance;
    } else if (input.mode === "critical-steer") {
      const criticalWorkId = work.workId;
      if (criticalWorkId === undefined) {
        throw new Error("REAL NOT QUALIFIED: Critical Steer Work id is absent");
      }
      if (!heldResponseContainsActionCall(firstHeldResponse)) {
        throw new Error(
          "REAL NOT QUALIFIED: held real Provider response did not contain an action call to fence",
        );
      }
      const criticalMarker = `S2-CRITICAL-${input.marker}`;
      const amendedContent = `S2 critical amended ${input.marker}`;
      const amendment = {
        objective: `在当前项目工作区创建文件 ${fileName}，唯一一行内容严格为 ${amendedContent}，并读回核对。${criticalMarker}`,
        why: `用户以 Critical Steer 完整替换目标合同为 ${amendedContent}，并立即停止旧合同执行。${criticalMarker}`,
        constraints: [
          "只使用 patch 创建目标文件，并用 read 读回核对。",
          "不得使用 shell 或网络。",
          "不得访问或创建其他 Workspace，也不得分派子 Work。",
        ],
        completionExpectation: `当前项目工作区根目录存在 ${fileName}，其内容逐字符严格等于 ${amendedContent}。`,
        verificationMission: {
          goal: `独立核验 ${fileName} 存在且内容逐字符等于 ${amendedContent}。`,
          criteria: [
            {
              criterionId: "file-exists",
              requirement: `当前项目工作区根目录存在 ${fileName}。`,
              required: true,
            },
            {
              criterionId: "exact-content",
              requirement: `read 读回内容逐字符严格等于 ${amendedContent}。`,
              required: true,
            },
          ],
          riskRequirements: [
            "不得使用 shell。",
            "不得使用网络。",
            "不得访问或创建其他 Workspace，也不得分派子 Work。",
          ],
        },
      } as const;
      const active = await waitForWork(
        client,
        project.rootWorkspaceId,
        input.marker,
        deadlineAt,
      );
      const targetExecutionId = active?.activeExecution?.executionId;
      if (active?.workId !== criticalWorkId || targetExecutionId === undefined)
        throw new Error(
          "REAL NOT QUALIFIED: no exact active Work Execution for Critical Steer",
        );
      const exactTargetExecutionId = targetExecutionId as string;
      const beforeCritical = readCriticalSteerSnapshot(
        fixture.databaseFile,
        criticalWorkId,
        exactTargetExecutionId,
      );
      const criticalCommandId = functionalId("cmd");
      const criticalPayload = {
        workId: criticalWorkId,
        workspaceId: project.rootWorkspaceId,
        expectedWorkRevision: work.revision,
        steer: {
          severity: "Critical",
          operation: { kind: "ContractAmendment", amendment },
        },
        provenance: { source: "HumanInput" },
      } as const;
      const criticalResult = await client.rawCommand(
        project.projectId,
        "SteerWork",
        criticalPayload,
        criticalCommandId,
      );
      expect(criticalResult.status).toBe(200);
      expect(
        (criticalResult.payload.body as { resolution?: string }).resolution,
      ).toBe("Committed");
      const committed = await waitForPublic(
        async () =>
          readCriticalSteerSnapshot(
            fixture.databaseFile,
            criticalWorkId,
            exactTargetExecutionId,
          ),
        (snapshot) =>
          snapshot.work.revision === work.revision + 1 &&
          snapshot.execution.stop_requested_at !== null,
        Math.max(1, deadlineAt - Date.now()),
      );
      const amendedRevision = committed.revisions.find(
        (revision) => revision.work_revision === work.revision + 1,
      );
      expect(amendedRevision).toMatchObject({
        record_kind: "ContractAmendment",
        source_command_id: criticalCommandId,
      });
      expect(JSON.parse(amendedRevision?.contract_json ?? "null")).toEqual(
        amendment,
      );
      const criticalFacts = committed.events.filter(
        (event) => event.caused_by_command_id === criticalCommandId,
      );
      expect(criticalFacts.map((event) => event.event_type)).toContain(
        "WorkAmended",
      );
      const stopFact = criticalFacts.filter(
        (event) => event.event_type === "ExecutionStopRequested",
      );
      expect(stopFact).toHaveLength(1);
      expect(JSON.parse(stopFact[0]?.payload_json ?? "{}")).toMatchObject({
        executionId: exactTargetExecutionId,
      });
      expect(committed.work).toEqual({
        lifecycle: "Open",
        revision: work.revision + 1,
      });
      expect(committed.execution.settlement_kind).toBeNull();
      state.criticalHeldProviderResponse = {
        requestId: firstHeldResponse.requestId,
        sequence: firstHeldResponse.sequence,
        capturedBeforeCriticalCommit: true,
        containsActionCall: true,
      };
      state.criticalCommand = {
        commandId: criticalCommandId,
        expectedWorkRevision: work.revision,
        committedResolution: "Committed",
      };
      state.workRevisionAndMissionSnapshot = amendment;
      releaseTrackedProviderResponse(firstHeldResponse.requestId);
      const quiesced = await waitForPublic(
        async () =>
          readCriticalSteerSnapshot(
            fixture.databaseFile,
            criticalWorkId,
            exactTargetExecutionId,
          ),
        (snapshot) => snapshot.execution.settled_at !== null,
        Math.max(1, deadlineAt - Date.now()),
      );
      expect(quiesced.execution.settlement_kind).toBe("Interrupted");
      expect(
        JSON.parse(quiesced.execution.settlement_json ?? "{}"),
      ).toMatchObject({
        _tag: "Interrupted",
        result: { _tag: "StopRequested" },
      });
      expect(quiesced.execution.stop_requested_at).not.toBeNull();
      expect(quiesced.providerTurnCount).toBeLessThanOrEqual(
        beforeCritical.providerTurnCount + 1,
      );
      expect(quiesced.toolInvocations).toEqual(beforeCritical.toolInvocations);
      expect(
        !existsSync(proofPath) ||
          !readFileSync(proofPath, "utf8").includes(amendedContent),
      ).toBe(true);
      expect(quiesced.work).toEqual({
        lifecycle: "Open",
        revision: work.revision + 1,
      });
      const currentAfterCritical = await client.view<{
        workId?: string;
        revision: number;
        status: string;
        activeExecution?: { executionId: string };
      } | null>("current-work", { workspaceId: project.rootWorkspaceId });
      expect(currentAfterCritical?.workId).toBe(criticalWorkId);
      expect(currentAfterCritical?.revision).toBe(work.revision + 1);
      const detailAfterCritical = await client.view<{
        lifecycle: string;
        revision: number;
        verificationMission?: unknown;
      }>("work-detail", {
        projectId: project.projectId,
        workspaceId: project.rootWorkspaceId,
        workId: criticalWorkId,
      });
      expect(detailAfterCritical.lifecycle).toBe("Open");
      expect(detailAfterCritical.revision).toBe(work.revision + 1);
      state.executionAfterCriticalQuiescence = quiesced.execution;
      state.currentWorkAfterCritical = currentAfterCritical;
      state.workDetailAfterCritical = detailAfterCritical;

      await fixture.restart({
        daemonEnvironment: {
          ARBOR_PUBLIC_S1_CAPTURE_FILE: captureFile,
          ARBOR_PUBLIC_S1_RESPONSE_GATE_DIR: "",
        },
      });
      const restarted = makeDeadlinePublicClient(fixture, deadlineAt);
      const afterRestart = readCriticalSteerSnapshot(
        fixture.databaseFile,
        criticalWorkId,
        targetExecutionId,
      );
      expect(afterRestart.work).toEqual({
        lifecycle: "Open",
        revision: work.revision + 1,
      });
      expect(afterRestart.execution).toEqual(quiesced.execution);
      expect(afterRestart.toolInvocations).toEqual(
        beforeCritical.toolInvocations,
      );
      const replay = await restarted.rawCommand(
        project.projectId,
        "SteerWork",
        criticalPayload,
        criticalCommandId,
      );
      expect(replay.status).toBe(200);
      expect(replay.payload).toEqual(criticalResult.payload);
      const afterReplay = readCriticalSteerSnapshot(
        fixture.databaseFile,
        criticalWorkId,
        targetExecutionId,
      );
      expect(
        afterReplay.revisions.filter(
          (revision) => revision.work_revision === work.revision + 1,
        ),
      ).toHaveLength(1);
      expect(
        afterReplay.events.filter(
          (event) =>
            event.caused_by_command_id === criticalCommandId &&
            event.event_type === "WorkAmended",
        ),
      ).toHaveLength(1);
      expect(
        afterReplay.events.filter(
          (event) =>
            event.caused_by_command_id === criticalCommandId &&
            event.event_type === "ExecutionStopRequested",
        ),
      ).toHaveLength(1);
      expect(afterReplay.work).toEqual({
        lifecycle: "Open",
        revision: work.revision + 1,
      });
      state.afterRestart = afterRestart;
      state.exactCriticalCommandReplay = {
        payloadEqual: true,
        amendmentFacts: 1,
        exactStopFacts: 1,
        work: afterReplay.work,
      };
    } else {
      await runS2NonCriticalStopOrSteerBranch({
        mode: input.mode,
        marker: input.marker,
        fixture,
        captureFile,
        deadlineAt,
        client,
        project,
        firstHeldResponse,
        releaseTrackedProviderResponse,
        waitForTrackedHeldProviderResponse,
        state,
        proofPath,
        initialContent,
        workGateSelector,
        work: { workId: work.workId, revision: work.revision },
      });
    }
    expect(fixture.providerCalls).toHaveLength(0);
    expect(fixture.daemonErrors).toEqual([]);
    pass = true;
  } catch (error) {
    failure =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
  } finally {
    const capturesAtTeardown = readProviderCaptures(captureFile);
    const unreleased = new Set(
      [
        ...pendingHeldRequestIds,
        ...capturesAtTeardown
          .filter((capture) => capture.event === "response-held")
          .map((capture) => capture.requestId),
      ].filter((requestId) => !releasedHeldRequestIds.has(requestId)),
    );
    if (pass && unreleased.size > 0) {
      pass = false;
      failure = `real-provider journey completed with ${unreleased.size} gated responses not explicitly released`;
    }
    for (const requestId of unreleased) {
      try {
        releaseTrackedProviderResponse(requestId);
      } catch (error) {
        pass = false;
        failure = `${failure ?? ""}\nfailed to release held real response during teardown: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    state.teardownReleasedHeldResponseCount = unreleased.size;
    const finalized = await finishRealProviderFixture(
      run,
      pass ? "PASS" : "FAIL",
    );
    if (finalized.status === "FAIL") {
      pass = false;
      failure = `${failure ?? ""}\n${finalized.error ?? "fixture finalization failed"}`;
    }
    const evidencePath = writeRealProviderEvidence({
      run,
      journeyId: `public-s2-${input.marker}`,
      config: input.config,
      status: pass ? "PASS" : "FAIL",
      state,
      ...(failure === undefined ? {} : { error: failure }),
    });
    console.info(`REAL public S2 evidence: ${evidencePath}`);
    if (finalized.fixtureRetained) {
      console.error(
        `REAL public S2 failure retained fixture at ${fixture.directory}`,
      );
    }
  }
  if (!pass)
    throw new Error(
      `REAL public S2 failed: ${redact(failure ?? "unknown failure")}`,
    );
};

const runOptedInScenario = async (
  mode: "normal-steer" | "immediate-stop" | "critical-steer",
): Promise<void> => {
  if (buildMissing.length > 0)
    throw new Error(
      `REAL NOT QUALIFIED: missing build assets ${buildMissing.join(", ")}`,
    );
  if (!configReadiness.ready)
    throw new Error(
      "REAL NOT QUALIFIED: production provider config unavailable",
    );
  if (!evidenceRootReadiness.ready)
    throw new Error(`REAL NOT QUALIFIED: ${evidenceRootReadiness.reason}`);
  const marker = `S2-${mode === "normal-steer" ? "NORMAL" : mode === "critical-steer" ? "CRITICAL" : "STOP"}-${randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
  await runJourney({
    config: configReadiness.config,
    evidenceRoot: evidenceRootReadiness.path,
    marker,
    mode,
  });
};

it.skipIf(skipReason !== undefined)(
  skipReason === undefined
    ? "REAL public S2 global read and Normal Steer correction"
    : `REAL NOT QUALIFIED: ${skipReason}`,
  () => runOptedInScenario("normal-steer"),
);

it.skipIf(skipReason !== undefined)(
  skipReason === undefined
    ? "REAL public S2 Critical Steer amendment, exact Execution quiescence, and replay after restart"
    : `REAL NOT QUALIFIED: ${skipReason}`,
  () => runOptedInScenario("critical-steer"),
);

it.skipIf(skipReason !== undefined)(
  skipReason === undefined
    ? "REAL public S2 exact StopExecution quiescence and restart"
    : `REAL NOT QUALIFIED: ${skipReason}`,
  () => runOptedInScenario("immediate-stop"),
);
