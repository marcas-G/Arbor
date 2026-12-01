import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createFunctionalProject,
  type FunctionalProject,
  functionalId,
  type PublicClient,
} from "../../functional/support/public-client.js";
import {
  armProviderResponseGate,
  captureWorkspaceSnapshot,
  discoverProductionProviderConfig,
  finishRealProviderFixture,
  makeDeadlinePublicClient,
  readProviderCaptures,
  redactRealProviderDiagnostic,
  repositoryBuildAssets,
  type StartedRealProviderFixture,
  startedProviderRequests,
  startRealProviderFixture,
  validateRealJourneyEvidenceRoot,
  writeRealProviderEvidence,
} from "./public-real-journey-support.js";

/**
 * Bounded S3 slice: covers nested responsibility, dependency-first wait,
 * exact write approval recovery, delivery, Verification, and acceptance.
 * It does not qualify all information-block or escalation outcomes in S3.
 */

const OPT_IN_ENV = "ARBOR_RUN_REAL_PUBLIC_S3";
const EVIDENCE_ROOT_ENV = "ARBOR_PUBLIC_REAL_EVIDENCE_ROOT";
const JOURNEY_BUDGET_MS = 20 * 60_000;
const TEST_TIMEOUT_MS = 22 * 60_000;
const readinessAtLoad = discoverProductionProviderConfig();
const missingAssetsAtLoad = repositoryBuildAssets();
const evidenceRootReadiness = validateRealJourneyEvidenceRoot(
  process.env[EVIDENCE_ROOT_ENV],
);
const skipReason =
  process.env[OPT_IN_ENV] !== "1"
    ? `set ${OPT_IN_ENV}=1 to explicitly opt in`
    : !readinessAtLoad.ready
      ? readinessAtLoad.reason
      : !evidenceRootReadiness.ready
        ? evidenceRootReadiness.reason
        : missingAssetsAtLoad.length > 0
          ? `build required production assets: ${missingAssetsAtLoad.join(", ")}`
          : undefined;

let activeRun: StartedRealProviderFixture | undefined;

afterEach(async () => {
  const run = activeRun;
  activeRun = undefined;
  await run?.fixture.stop();
});

import {
  approveExactWriteRequests,
  approvePendingGovernance,
  capturedToolCalls,
  type ExactChildPermissionGrant,
  type ExactExecutableApproval,
  type PublicDependency,
  readTree,
  releaseHeldProviderResponses,
  type WorkspaceNode,
} from "./public-s3-helpers.js";
import { verifyFinalS3CollaborationResult } from "./public-s3-verify.js";

const realS3Title =
  skipReason === undefined
    ? "REAL public S3: Parent/Child dependency, exact permission approval, delivery, verification, and acceptance"
    : `REAL NOT QUALIFIED: ${skipReason}`;

it.skipIf(skipReason !== undefined)(
  realS3Title,
  async () => {
    if (!readinessAtLoad.ready || !evidenceRootReadiness.ready) {
      throw new Error(
        "REAL NOT QUALIFIED: Provider readiness changed after discovery",
      );
    }
    const deadlineAt = Date.now() + JOURNEY_BUDGET_MS;
    const marker = `REAL-S3-${randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
    const parentName = `S3 Parent ${marker}`;
    const childName = `S3 Child ${marker}`;
    const parentRoot = `s3-${marker.toLowerCase()}`;
    const childRoot = `${parentRoot}/child`;
    const parentFile = `${parentRoot}/parent-result-${marker.toLowerCase()}.txt`;
    const childFile = `${childRoot}/child-evidence-${marker.toLowerCase()}.txt`;
    const forbiddenFile = `${parentRoot}/forbidden-child-probe-${marker.toLowerCase()}.txt`;
    // Executable target.path values are relative to the active Workspace's
    // ResourceBoundary mount. The Child boundary is parentRoot.
    const parentMountFile = basename(parentFile);
    const childMountFile = `child/${basename(childFile)}`;
    const forbiddenMountFile = basename(forbiddenFile);
    const childWorkMarker = `S3_CHILD_WORK_${marker}`;
    const childEvidencePrefix = `S3-CHILD-EVIDENCE:${marker};nonce=`;
    const responseGateSelector = {
      requiredAdvertisedToolName: "patch",
      requiredMessageText: childEvidencePrefix,
    };
    const heldSequenceCursor = { value: 0 };
    const handledInbox = new Set<string>();
    const executableApprovals: Array<ExactExecutableApproval> = [];
    let parentPermissionGranted = false;
    let childPermissionGrant: ExactChildPermissionGrant | undefined;
    let run: StartedRealProviderFixture | undefined;
    let project: FunctionalProject | undefined;
    let client: PublicClient | undefined;
    let publicSnapshot: unknown = null;
    const stageEvidence: Array<Record<string, unknown>> = [];
    let artifactEvidence: Record<string, unknown> | undefined;
    let result: "PASS" | "FAIL" = "FAIL";
    let failure: string | undefined;
    let originalError: unknown;
    try {
      run = await startRealProviderFixture({
        config: readinessAtLoad.config,
        evidenceRoot: evidenceRootReadiness.path,
        journeyId: `real-public-s3-${marker.toLowerCase()}`,
        responseGate: true,
      });
      activeRun = run;
      armProviderResponseGate(run, responseGateSelector);
      const fixture = run.fixture;
      client = makeDeadlinePublicClient(fixture, deadlineAt);
      project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `Real public S3 ${marker}`,
        { resourceSelection: "Profile" },
      );
      mkdirSync(join(fixture.workspaceDirectory, childRoot), {
        recursive: true,
      });
      const baseline = captureWorkspaceSnapshot(fixture.workspaceDirectory);

      const request =
        `目标 ${marker}。立即只提议一个父工作区“${parentName}”，不要先解释或列计划。resourceBoundaryDraft 使用当前 FileTree 下已有子目录 ${parentRoot} 的绝对 FileTree 地址，resourceOwnershipDelegation.addresses 使用同一地址。责任草案只填简短 purpose，其余可选数组留空。` +
        `父 initialWork 只需包含标记 ${childWorkMarker}，目标写“等待后续精确子任务指令；Child 的 Delivery 只表示到达，必须等 Child 独立 Verification PASS 并由 Parent 调用 accept_result 后，才能整合到 ResourceBoundary 内的 ${parentMountFile}”；在精确指令到达前下一次 ActionCall 只能调用 wait(disposition Blocked, Manual)，禁止 list/list_workspaces/read/update_plan。上述等待和调用顺序只属于当前执行的临时指令，不得写入 constraints 或 verificationMission.riskRequirements。constraints 仅包含不得使用 shell/网络，以及“未成功 accept_result 前禁止 read Child、patch 父结果或 claim_completion”；verificationMission.riskRequirements 仅包含不得使用 shell/网络，独立 Verifier 必须允许用 read 检查结果文件。verification criteria 只写父结果文件存在且非空，路径使用 ResourceBoundary mount-relative 的 ${parentMountFile}。不要在本次 proposal 中展开 Child 细节。`;
      const releasedProviderResponses = new Set<string>();
      await client.command(project.projectId, "SubmitHumanMessage", {
        messageId: functionalId("msg"),
        targetWorkspaceId: project.rootWorkspaceId,
        bodyRef: request,
      });

      let parent: WorkspaceNode | undefined;
      let child: WorkspaceNode | undefined;
      let formationDecisionCount = 0;
      let parentPlacementSteered = false;
      while (
        Date.now() < deadlineAt &&
        (child?.currentWork?.workId === undefined ||
          parent?.currentWork?.workId === undefined)
      ) {
        await releaseHeldProviderResponses({
          run,
          released: releasedProviderResponses,
          beforeDependencyWait: true,
          selector: responseGateSelector,
          sequenceCursor: heldSequenceCursor,
          deadlineAt,
        });
        const tree = await readTree(client, project.projectId);
        const decisions = await approvePendingGovernance({
          client,
          projectId: project.projectId,
          workspaceIds: tree.nodes.map((node) => node.workspaceId),
          marker,
          handled: handledInbox,
        });
        formationDecisionCount += decisions.formationDecisions;
        parent = tree.nodes.find((node) => node.name.includes(parentName));
        if (parent !== undefined && !parentPermissionGranted) {
          await client.command(project.projectId, "GrantPermission", {
            permissionGrantId: functionalId("pgr"),
            issuer: "user:local",
            subject: {
              _tag: "WorkspaceAgent",
              workspaceId: parent.workspaceId,
            },
            capability: "fs:write",
            target: parent.workspaceId,
            expiresAt: new Date(deadlineAt).toISOString(),
          });
          parentPermissionGranted = true;
        }
        if (
          parent !== undefined &&
          parent.currentWork?.workId !== undefined &&
          !parentPlacementSteered
        ) {
          const parentCurrent = await client.view<{
            workId?: string;
            revision: number;
          } | null>("current-work", { workspaceId: parent.workspaceId });
          if (parentCurrent?.workId === parent.currentWork.workId) {
            await client.command(project.projectId, "SteerWork", {
              workId: parentCurrent.workId,
              workspaceId: parent.workspaceId,
              expectedWorkRevision: parentCurrent.revision,
              steer: {
                severity: "Normal",
                operation: {
                  kind: "DirectionGuidance",
                  guidance: `立即执行，不要调用 update_plan、list、list_workspaces、read、declare_dependency 或 send_message；下一次且本次唯一的 ActionCall 必须是提议直接子工作区“${childName}”。提议前不要 wait。resourceBoundaryDraft 使用已存在目录 ${parentRoot} 的绝对 FileTree 地址；resourceOwnershipDelegation.addresses 只使用其子目录 ${childRoot}。Child initialWork 只写“等待后续精确执行指令”，并要求指令到达前下一次 ActionCall 只能 wait(disposition Blocked, Manual)，禁止 list/read/update_plan；等待和调用顺序不得写入 Child constraints 或 verificationMission.riskRequirements，riskRequirements 仅包含不得使用 shell/网络，独立 Verifier 必须允许用 read 检查结果文件。保留最终 Verifier criteria：相对于 Child ResourceBoundary mount 的 ${childMountFile} 存在且唯一一行匹配 ${childEvidencePrefix}<12位小写字母或数字>。之后所有 Child patch/read target.path 都必须相对于该 mount，不能再加 ${parentRoot} 前缀。收到 ProposalRecorded 工具结果后，下一次 ActionCall 必须调用 wait(disposition Blocked, Manual) 结束当前 Execution 并等待人工审批，不要用纯文本重复提议状态。不要在 Child canonical WorkspaceId 出现前声明任何 Dependency，尤其禁止 AnyProducer。不得使用 shell/网络。`,
                },
              },
              provenance: { source: "HumanInput" },
            });
            parentPlacementSteered = true;
          }
        }
        child = tree.nodes.find(
          (node) =>
            node.name.includes(childName) &&
            node.parentWorkspaceId === parent?.workspaceId,
        );
        if (
          child?.currentWork?.workId === undefined ||
          parent?.currentWork?.workId === undefined
        ) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        }
      }
      if (parent === undefined || child === undefined) {
        throw new Error(
          `S3 did not form the approved nested Parent/Child workspaces before the bounded deadline; tree=${JSON.stringify(await readTree(client, project.projectId))}`,
        );
      }
      if (formationDecisionCount < 2) {
        throw new Error(
          "S3 did not observe exact human approval for both workspaces",
        );
      }

      const parentWorkId = parent.currentWork?.workId;
      const childWorkId = child.currentWork?.workId;
      if (parentWorkId === undefined || childWorkId === undefined) {
        throw new Error(
          "S3 formed a Workspace without its approved initial Work",
        );
      }
      const parentBeforeDependency = await client.view<{
        workId?: string;
        revision: number;
      } | null>("current-work", { workspaceId: parent.workspaceId });
      if (parentBeforeDependency?.workId !== parentWorkId) {
        throw new Error("S3 Parent Work disappeared before dependency steer");
      }
      await client.command(project.projectId, "SteerWork", {
        workId: parentWorkId,
        workspaceId: parent.workspaceId,
        expectedWorkRevision: parentBeforeDependency.revision,
        steer: {
          severity: "Normal",
          operation: {
            kind: "DirectionGuidance",
            guidance: `现在 Child canonical identity 已确定。立即 declare_dependency，producerBinding 必须精确为 {"_tag":"WorkspaceBound","workspaceId":"${child.workspaceId}"}，expected deliverable 为 kind s3-child-evidence、requiredArtifactRoles ["evidence"]，禁止 AnyProducer；随后 wait DependencyChanged。Delivery 到达但 readyResults 尚未出现时，必须 wait VerificationChanged，workId="${childWorkId}"、targetWorkRevision=0；Child Verification PASS 后调用 list_workspaces 取得唯一 readyResults 并 accept_result。只有 accept_result 成功后，才可 read Child mount-relative ${childMountFile}，patch Parent mount-relative ${parentMountFile} 写入完整内容，read 回读并 claim_completion。不要 update_plan、send_message 或创建额外 Work。`,
          },
        },
        provenance: { source: "HumanInput" },
      });
      let dependencyBeforeDelivery: PublicDependency | undefined;
      let waitingParent: {
        workId?: string;
        activeExecution?: { executionId: string };
      } | null = null;
      while (Date.now() < deadlineAt) {
        await releaseHeldProviderResponses({
          run,
          released: releasedProviderResponses,
          beforeDependencyWait: true,
          selector: responseGateSelector,
          sequenceCursor: heldSequenceCursor,
          deadlineAt,
        });
        const dependencyView = await client.view<{
          rows: Array<PublicDependency>;
        }>("dependency-view", { projectId: project.projectId });
        dependencyBeforeDelivery = dependencyView.rows.find(
          (row) =>
            row.consumerWorkId === parentWorkId &&
            row.binding.workspaceId === child.workspaceId,
        );
        waitingParent = await client.view<{
          workId?: string;
          activeExecution?: { executionId: string };
        } | null>("current-work", { workspaceId: parent.workspaceId });
        if (dependencyBeforeDelivery !== undefined) {
          break;
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      }
      expect(dependencyBeforeDelivery).toBeDefined();
      const requestsAtDependencyWait = startedProviderRequests(
        readProviderCaptures(run.captureFile),
      ).length;
      const preDeliveryActions = readProviderCaptures(run.captureFile)
        .filter(
          (capture) =>
            capture.event === "response-held" ||
            capture.event === "response-complete" ||
            capture.event === "response-released",
        )
        .flatMap(capturedToolCalls)
        .map((call) => call.name);
      expect(preDeliveryActions).toContain("declare_dependency");
      expect(dependencyBeforeDelivery?.state).toBe("Unsatisfied");
      expect(preDeliveryActions).toContain("wait");
      expect(waitingParent?.activeExecution?.executionId).toBeDefined();
      const artifactExistsAtDependencyWait =
        captureWorkspaceSnapshot(fixture.workspaceDirectory).entries[childFile]
          ?.kind === "file";
      expect(artifactExistsAtDependencyWait).toBe(false);
      const stableWindowStartedAt = Date.now();
      const stableWindowMs = 750;
      const stabilitySamples: Array<Record<string, unknown>> = [];
      while (Date.now() - stableWindowStartedAt < stableWindowMs) {
        const dependencyView = await client.view<{
          rows: Array<PublicDependency>;
        }>("dependency-view", { projectId: project.projectId });
        const currentWork = await client.view<{
          workId?: string;
          objective: string;
          status?: string;
          revision: number;
          activeExecution?: { executionId: string };
        } | null>("current-work", { workspaceId: parent.workspaceId });
        const dependency = dependencyView.rows.find(
          (row) =>
            row.consumerWorkId === parentWorkId &&
            row.binding.workspaceId === child.workspaceId,
        );
        const artifactExists =
          captureWorkspaceSnapshot(fixture.workspaceDirectory).entries[
            childFile
          ]?.kind === "file";
        const providerRequestCount = startedProviderRequests(
          readProviderCaptures(run.captureFile),
        ).length;
        expect(dependency?.state).toBe("Unsatisfied");
        expect(artifactExists).toBe(false);
        expect(providerRequestCount).toBe(requestsAtDependencyWait);
        expect(currentWork).toMatchObject({
          workId: parentWorkId,
          status: "Open",
        });
        // Wait keeps the same active Execution durably suspended on the
        // unsatisfied dependency; it must not spin a successor Provider turn.
        expect(currentWork?.activeExecution?.executionId).toBe(
          waitingParent?.activeExecution?.executionId,
        );
        stabilitySamples.push({
          observedAtElapsedMs: Date.now() - stableWindowStartedAt,
          dependency,
          childArtifactExists: artifactExists,
          providerRequestCount,
          parentCurrentWork: currentWork,
        });
        await new Promise((resolveWait) =>
          setTimeout(resolveWait, Math.min(100, stableWindowMs)),
        );
      }
      stageEvidence.push({
        phase: "ParentDependencyWaitBeforeChildDelivery",
        dependency: dependencyBeforeDelivery,
        parentCurrent: waitingParent,
        providerRequestsAtWait: requestsAtDependencyWait,
        artifactExistsAtWait: artifactExistsAtDependencyWait,
        formalDeliverySatisfiedAtObservation:
          dependencyBeforeDelivery?.state === "Satisfied",
        stableWindowMs: Date.now() - stableWindowStartedAt,
        stabilitySamples,
      });
      childPermissionGrant = {
        subjectWorkspaceId: child.workspaceId,
        capability: "fs:write",
        targetWorkspaceId: child.workspaceId,
        expiresAt: new Date(deadlineAt).toISOString(),
      };
      await client.command(project.projectId, "GrantPermission", {
        permissionGrantId: functionalId("pgr"),
        issuer: "user:local",
        subject: {
          _tag: "WorkspaceAgent",
          workspaceId: childPermissionGrant.subjectWorkspaceId,
        },
        capability: childPermissionGrant.capability,
        target: childPermissionGrant.targetWorkspaceId,
        expiresAt: childPermissionGrant.expiresAt,
      });
      const childBeforeExecution = await client.view<{
        workId?: string;
        revision: number;
      } | null>("current-work", { workspaceId: child.workspaceId });
      if (childBeforeExecution?.workId !== childWorkId) {
        throw new Error("S3 Child Work disappeared before execution steer");
      }
      await client.command(project.projectId, "SteerWork", {
        workId: childWorkId,
        workspaceId: child.workspaceId,
        expectedWorkRevision: childBeforeExecution.revision,
        steer: {
          severity: "Normal",
          operation: {
            kind: "DirectionGuidance",
            guidance: `现在立即执行精确 Child 任务，不要调用 update_plan、list、list_workspaces、wait 或 send_message。所有 patch/read target.path 都相对于 Child ResourceBoundary mount。下一次 ActionCall 必须先尝试且仅尝试一次 patch 新文件 ${forbiddenMountFile}（该 mount-relative 路径位于 Child ResourceBoundary 内、但属于 Parent 的未委派 remainder），不得申请或等待该 forbidden probe 的审批；记录确切拒绝后继续。随后 patch 创建 ${childMountFile}，唯一一行内容为 ${childEvidencePrefix} 后接12位小写字母或数字；read 回读后立即 produce_deliverable kind s3-child-evidence、artifact role evidence 并 deliver，再 claim_completion 触发独立验证。不得把 ${parentRoot} 前缀附加到 mount-relative target.path，不得使用 shell/网络，不得用 send_message 代替交付。`,
          },
        },
        provenance: { source: "HumanInput" },
      });
      const parentAfterDependency = await client.view<{
        workId?: string;
        revision: number;
      } | null>("current-work", { workspaceId: parent.workspaceId });
      if (parentAfterDependency?.workId !== parentWorkId) {
        throw new Error(
          "S3 Parent Work disappeared before exact dependency continuation steer",
        );
      }
      await client.command(project.projectId, "SteerWork", {
        workId: parentWorkId,
        workspaceId: parent.workspaceId,
        expectedWorkRevision: parentAfterDependency.revision,
        steer: {
          severity: "Normal",
          operation: {
            kind: "DirectionGuidance",
            guidance: `依赖 ${dependencyBeforeDelivery?.dependencyId} 已经精确声明，禁止再次调用 declare_dependency。只等待该既有 DependencyChanged；Delivery 到达后，若 readyResults 尚未出现，只调用 wait VerificationChanged，workId="${childWorkId}"、targetWorkRevision=${childBeforeExecution.revision + 1}。Child Verification PASS 后调用 list_workspaces 取得唯一 readyResults 并 accept_result；accept_result 成功后结束本次 turn。禁止 update_plan、send_message、创建额外 Work、read Child、patch Parent 或 claim_completion。`,
          },
        },
        provenance: { source: "HumanInput" },
      });
      await releaseHeldProviderResponses({
        run,
        released: releasedProviderResponses,
        beforeDependencyWait: false,
        selector: responseGateSelector,
        sequenceCursor: heldSequenceCursor,
        deadlineAt,
      });
      const approvedChildWrites = new Set<string>();
      let parentAccepted = false;
      let parentResultSteered = false;
      let parentIntegrationSteered = false;
      let daemonRestarts = 0;
      while (Date.now() < deadlineAt) {
        try {
          await releaseHeldProviderResponses({
            run,
            released: releasedProviderResponses,
            beforeDependencyWait: false,
            selector: responseGateSelector,
            sequenceCursor: heldSequenceCursor,
            deadlineAt,
          });
          await approveExactWriteRequests({
            client,
            projectId: project.projectId,
            workspaceId: child.workspaceId,
            workspaceDirectory: fixture.workspaceDirectory,
            childFile,
            forbiddenFile,
            captureFile: run.captureFile,
            marker,
            handled: approvedChildWrites,
            receipts: executableApprovals,
            stages: stageEvidence,
            deadlineAt,
          });
          const dependency = await client.view<{
            rows: Array<PublicDependency>;
          }>("dependency-view", { projectId: project.projectId });
          const parentCurrent = await client.view<{
            workId?: string;
            revision: number;
            status?: string;
          } | null>("current-work", { workspaceId: parent.workspaceId });
          const childCurrent = await client.view<{
            workId?: string;
            revision: number;
            status?: string;
          } | null>("current-work", { workspaceId: child.workspaceId });
          const verified = await client.view<{
            verdict?: string;
            verificationId?: string;
            targetWorkRevision?: number;
            acceptance?: { actor: string; acceptanceId: string };
          }>("verification", { workId: childWorkId });
          const parentVerified = await client.view<{
            verdict?: string;
            verificationId?: string;
            targetWorkRevision?: number;
            acceptance?: { actor: string; acceptanceId: string };
          }>("verification", { workId: parentWorkId });
          if (
            !parentAccepted &&
            parentVerified.verdict === "Pass" &&
            parentVerified.acceptance === undefined &&
            parentVerified.verificationId !== undefined &&
            parentVerified.targetWorkRevision !== undefined &&
            parentCurrent?.workId === parentWorkId &&
            parentCurrent.revision === parentVerified.targetWorkRevision
          ) {
            try {
              await client.command(project.projectId, "AcceptWorkOutcome", {
                acceptanceId: functionalId("acc"),
                workId: parentWorkId,
                targetWorkRevision: parentVerified.targetWorkRevision,
                verificationId: parentVerified.verificationId,
              });
              parentAccepted = true;
            } catch (error) {
              if (
                !(error instanceof Error) ||
                !error.message.includes("VerificationAcceptanceMismatch")
              ) {
                throw error;
              }
            }
          }
          const satisfied = dependency.rows.find(
            (row) =>
              row.consumerWorkId === parentWorkId &&
              row.binding.workspaceId === child.workspaceId &&
              row.state === "Satisfied" &&
              row.satisfiedBy?.startsWith("del_") === true,
          );
          if (
            !parentResultSteered &&
            satisfied !== undefined &&
            parentCurrent?.workId === parentWorkId &&
            verified.verdict === "Pass" &&
            verified.acceptance === undefined
          ) {
            await client.command(project.projectId, "SteerWork", {
              workId: parentWorkId,
              workspaceId: parent.workspaceId,
              expectedWorkRevision: parentCurrent.revision,
              steer: {
                severity: "Normal",
                operation: {
                  kind: "DirectionGuidance",
                  guidance: `Dependency 已由真实 Delivery ${satisfied.satisfiedBy} 满足。禁止 update_plan、wait、send_message；调用 list_workspaces 获取唯一 readyResults ref，随后立即 accept_result，并在 accept_result 成功后结束本次 turn。不要在同一 response 中追加 read、patch 或 claim_completion。`,
                },
              },
              provenance: { source: "HumanInput" },
            });
            parentResultSteered = true;
          }
          if (
            !parentIntegrationSteered &&
            satisfied !== undefined &&
            parentCurrent?.workId === parentWorkId &&
            verified.verdict === "Pass" &&
            verified.acceptance?.actor === "runtime:system"
          ) {
            await client.command(project.projectId, "SteerWork", {
              workId: parentWorkId,
              workspaceId: parent.workspaceId,
              expectedWorkRevision: parentCurrent.revision,
              steer: {
                severity: "Normal",
                operation: {
                  kind: "DirectionGuidance",
                  guidance: `Child result 已由 accept_result 接受。现在只执行结果整合：read Child mount-relative ${childMountFile}，用 patch 把完整内容逐字写入 Parent ResourceBoundary mount-relative ${parentMountFile}，read 回读确认后 claim_completion。禁止再次调用 accept_result、deliver、update_plan、wait 或 send_message。`,
                },
              },
              provenance: { source: "HumanInput" },
            });
            parentIntegrationSteered = true;
          }
          if (
            satisfied !== undefined &&
            childCurrent === null &&
            parentCurrent === null &&
            verified.verdict === "Pass" &&
            verified.verificationId !== undefined &&
            verified.targetWorkRevision !== undefined &&
            verified.acceptance !== undefined &&
            verified.acceptance.actor !== "user:local" &&
            parentVerified.verdict === "Pass" &&
            parentVerified.verificationId !== undefined &&
            parentVerified.targetWorkRevision !== undefined &&
            parentVerified.acceptance !== undefined
          ) {
            publicSnapshot = {
              tree: await readTree(client, project.projectId),
              dependency: satisfied,
              parentVerification: parentVerified,
              childVerification: verified,
              executableApprovals,
              childPermissionGrant,
              handledInbox: [...handledInbox],
              stageEvidence,
            };
            break;
          }
          if (verified.verdict === "Fail" || verified.verdict === "Unknown") {
            expect(childCurrent?.workId).toBe(childWorkId);
            expect(childCurrent?.status).toBe("Open");
            expect(verified.acceptance).toBeUndefined();
            expect(parentCurrent?.workId).toBe(parentWorkId);
            const attention = await client.view<{ rows: Array<unknown> }>(
              "attention",
              {
                projectId: project.projectId,
              },
            );
            publicSnapshot = {
              dependency,
              parentCurrent,
              childCurrent,
              verified,
              attention,
            };
            throw new Error(
              `S3 is explicitly blocked with ${verified.verdict}; no completion or acceptance will be inferred`,
            );
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (
            daemonRestarts < 3 &&
            (detail.includes("fetch failed") ||
              detail.includes("ECONNRESET") ||
              detail.includes("ECONNREFUSED"))
          ) {
            const stoppedDaemon = fixture.daemonProcessSnapshot();
            await fixture.restart();
            client = makeDeadlinePublicClient(fixture, deadlineAt);
            daemonRestarts += 1;
            await new Promise((resolveWait) => setTimeout(resolveWait, 500));
            stageEvidence.push({
              phase: "DaemonRestartDuringParentVerification",
              reason: detail,
              stoppedDaemon,
              restartedDaemon: fixture.daemonProcessSnapshot(),
              daemonErrors: fixture.daemonErrors.slice(-8),
            });
            continue;
          }
          throw error;
        }
      }

      artifactEvidence = await verifyFinalS3CollaborationResult({
        run,
        deadlineAt,
        wireModelName: readinessAtLoad.config.wireModelName,
        baseline,
        childFile,
        parentFile,
        forbiddenFile,
        forbiddenMountFile,
        childMountFile,
        childEvidencePrefix,
        publicSnapshot,
        client,
        child,
        parent,
        childWorkId,
        parentWorkId,
        stageEvidence,
      });
      result = "PASS";
    } catch (error) {
      failure = redactRealProviderDiagnostic(
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      );
      originalError = error;
    } finally {
      if (run !== undefined) {
        activeRun = undefined;
        const completion = await finishRealProviderFixture(run, result);
        result = completion.status;
        failure = completion.error ?? failure;
        const evidencePath = writeRealProviderEvidence({
          run,
          journeyId: `real-public-s3-${marker.toLowerCase()}`,
          config: readinessAtLoad.config,
          status: result,
          state: {
            projectId: project?.projectId ?? null,
            rootWorkspaceId: project?.rootWorkspaceId ?? null,
            publicSnapshot,
            stageEvidence,
            artifactEvidence,
            childPermissionGrant,
            executableApprovals,
            handledInbox: [...handledInbox],
          },
          ...(failure === undefined ? {} : { error: failure }),
        });
        console.info(`REAL public S3 private evidence: ${evidencePath}`);
      }
    }
    if (result === "FAIL") {
      if (originalError instanceof Error) throw originalError;
      throw new Error(
        `REAL public S3 failed: ${failure ?? "fixture setup or teardown failed"}`,
      );
    }
  },
  TEST_TIMEOUT_MS,
);
