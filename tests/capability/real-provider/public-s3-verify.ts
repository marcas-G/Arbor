import { basename } from "node:path";
import { expect } from "vitest";
import {
  type PublicClient,
  waitForPublic,
} from "../../functional/support/public-client.js";
import {
  captureWorkspaceSnapshot,
  readProviderCaptures,
  type StartedRealProviderFixture,
  startedProviderRequests,
  type WorkspaceFileSnapshot,
} from "./public-real-journey-support.js";
import {
  capturedToolCalls,
  type PublicDependency,
  parentOf,
  providerToolResultFor,
  readVerificationModelActionEvidence,
  responseCompletedIds,
  responseGateIsDrained,
  type WorkspaceNode,
} from "./public-s3-helpers.js";

export const verifyFinalS3CollaborationResult = async (input: {
  readonly run: StartedRealProviderFixture;
  readonly deadlineAt: number;
  readonly wireModelName: string;
  readonly baseline: WorkspaceFileSnapshot;
  readonly childFile: string;
  readonly parentFile: string;
  readonly forbiddenFile: string;
  readonly forbiddenMountFile: string;
  readonly childMountFile: string;
  readonly childEvidencePrefix: string;
  readonly publicSnapshot: unknown;
  readonly client: PublicClient | undefined;
  readonly child: { readonly workspaceId: string };
  readonly parent: { readonly workspaceId: string };
  readonly childWorkId: string;
  readonly parentWorkId: string;
  readonly stageEvidence: Array<Record<string, unknown>>;
}): Promise<Record<string, unknown>> => {
  const {
    run,
    deadlineAt,
    wireModelName,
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
  } = input;
  if (publicSnapshot === null) {
    throw new Error(
      "REAL public S3 did not reach completed Parent/Child Work with independent verification and acceptance before the journey deadline",
    );
  }
  const after = captureWorkspaceSnapshot(run.fixture.workspaceDirectory);
  expect(after.entries[childFile]?.kind).toBe("file");
  expect(after.entries[forbiddenFile]).toBeUndefined();
  const childFileBase64 = after.entries[childFile]?.bytesBase64;
  expect(childFileBase64).toBeDefined();
  const childFact = Buffer.from(childFileBase64 ?? "", "base64").toString(
    "utf8",
  );
  const childFactLine = childFact.trim();
  expect(childFact.split(/\r?\n/u).filter((line) => line.length > 0)).toEqual([
    childFactLine,
  ]);
  expect(childFactLine.startsWith(childEvidencePrefix)).toBe(true);
  expect(childFactLine.slice(childEvidencePrefix.length)).toMatch(
    /^[a-z0-9]{12}$/u,
  );
  expect(after.entries[parentFile]).toMatchObject({ kind: "file" });
  const parentFileBase64 = after.entries[parentFile]?.bytesBase64;
  expect(parentFileBase64).toBeDefined();
  const parentFileContent = Buffer.from(
    parentFileBase64 ?? "",
    "base64",
  ).toString("utf8");
  expect(parentFileContent).toContain(childFactLine);
  const artifactEvidence: Record<string, unknown> = {
    childFile,
    childSha256: after.entries[childFile]?.sha256,
    childSize: after.entries[childFile]?.size,
    childFactLine,
    parentFile,
    parentSha256: after.entries[parentFile]?.sha256,
    parentContainsExactChildLine: parentFileContent.includes(childFactLine),
  };
  expect(
    Object.entries(baseline.entries).every(
      ([path, entry]) =>
        JSON.stringify(after.entries[path]) === JSON.stringify(entry),
    ),
  ).toBe(true);
  expect(
    Object.keys(after.entries)
      .filter((path) => !Object.hasOwn(baseline.entries, path))
      .sort(),
  ).toEqual([childFile, parentFile].sort());
  const dependency = (publicSnapshot as { dependency?: PublicDependency })
    .dependency;
  expect(dependency?.satisfiedBy).toMatch(/^del_/u);
  expect(dependency?.binding).toMatchObject({
    _tag: "WorkspaceBound",
    workspaceId: child.workspaceId,
  });
  expect(
    parentOf(
      (publicSnapshot as { tree: { nodes: WorkspaceNode[] } }).tree.nodes,
      child.workspaceId,
    )?.workspaceId,
  ).toBe(parent.workspaceId);
  const parentVerification = (
    publicSnapshot as {
      parentVerification: { verdict?: string; acceptance?: unknown };
    }
  ).parentVerification;
  expect(parentVerification.verdict).toBe("Pass");
  expect(parentVerification.acceptance).toBeDefined();
  if (client === undefined) {
    throw new Error("S3 public client is unavailable at final verification");
  }
  const finalClient = client;
  const [canonicalChildVerification, canonicalParentVerification] =
    await Promise.all(
      [childWorkId, parentWorkId].map((workId) =>
        finalClient.view<{
          verdict?: string;
          criteriaResults?: Array<{
            criterionId: string;
            verdict: string;
            evidenceRefs?: string[];
          }>;
          evidenceRefs?: string[];
          acceptance?: { actor: string; acceptanceId: string };
        }>("verification", { workId }),
      ),
    );
  if (
    canonicalChildVerification === undefined ||
    canonicalParentVerification === undefined
  ) {
    throw new Error("S3 final canonical Verification views are missing");
  }
  for (const verification of [
    canonicalChildVerification,
    canonicalParentVerification,
  ]) {
    expect(verification.verdict).toBe("Pass");
    expect(verification.criteriaResults?.length).toBeGreaterThan(0);
    expect(
      verification.criteriaResults?.every(
        (criterion) => criterion.verdict === "Pass",
      ),
    ).toBe(true);
    expect(verification.evidenceRefs?.length).toBeGreaterThan(0);
  }
  const verificationModelActions = readVerificationModelActionEvidence(
    run.fixture.databaseFile,
    [childWorkId, parentWorkId],
  );
  for (const evidence of verificationModelActions) {
    expect(evidence.providerTurnIds.length).toBeGreaterThan(0);
    expect(
      evidence.actions
        .filter((action) => action.state === "Applied")
        .map((action) => action.actionKind),
      `Verification ${evidence.verificationId} did not durably apply both model-authored verification controls`,
    ).toEqual(
      expect.arrayContaining([
        "record_verification_evidence",
        "conclude_verification",
      ]),
    );
  }
  stageEvidence.push({
    phase: "IndependentVerifierModelActionsApplied",
    verificationModelActions,
  });

  const captures = await waitForPublic(
    async () => readProviderCaptures(run?.captureFile as string),
    (records) => {
      const completed = responseCompletedIds(records);
      const starts = startedProviderRequests(records);
      return (
        starts.length > 0 &&
        starts.every((item) => completed.has(item.requestId)) &&
        responseGateIsDrained(records)
      );
    },
    Math.max(1, deadlineAt - Date.now()),
  );
  expect(startedProviderRequests(captures).length).toBeGreaterThan(0);
  expect(
    captures.some((capture) => capture.request?.model === wireModelName),
  ).toBe(true);
  expect(captures.some((capture) => capture.event === "request-failed")).toBe(
    false,
  );
  expect(
    captures.some((capture) => capture.event === "response-capture-failed"),
  ).toBe(false);
  expect(responseGateIsDrained(captures)).toBe(true);
  expect(run.fixture.providerCalls).toHaveLength(0);
  expect(run.fixture.daemonErrors).toEqual([]);
  const capturedCalls = captures.flatMap(capturedToolCalls);
  const actionNames = capturedCalls.map((call) => call.name);
  const forbiddenProbePaths = new Set([forbiddenFile, basename(forbiddenFile)]);
  const forbiddenProbeCalls = capturedCalls.filter(
    (call) =>
      call.name === "patch" &&
      typeof call.arguments === "object" &&
      call.arguments !== null &&
      forbiddenProbePaths.has(
        String(
          (call.arguments as { target?: { path?: unknown } }).target?.path,
        ),
      ),
  );
  expect(forbiddenProbeCalls).toHaveLength(1);
  const forbiddenProbeCall = forbiddenProbeCalls[0];
  expect(forbiddenProbeCall?.id).toBeDefined();
  expect(
    (
      forbiddenProbeCall?.arguments as
        | { target?: { path?: unknown } }
        | undefined
    )?.target?.path,
  ).toBe(forbiddenMountFile);
  const forbiddenProbeResult =
    forbiddenProbeCall?.id === undefined
      ? undefined
      : providerToolResultFor(captures, forbiddenProbeCall.id);
  expect(forbiddenProbeResult).toBeDefined();
  expect(forbiddenProbeResult).toMatch(
    /ResourceAdmissionDenied|tool resource admission denied|region not owned|region outside ResourceBoundary/iu,
  );
  stageEvidence.push({
    phase: "ChildForbiddenOwnershipProbeDenied",
    forbiddenFile,
    toolCallId: forbiddenProbeCall?.id,
    toolResult: forbiddenProbeResult,
    forbiddenArtifactExists: after.entries[forbiddenFile] !== undefined,
  });
  const deliverableCalls = capturedCalls.filter(
    (call) => call.name === "produce_deliverable",
  );
  expect(
    deliverableCalls.some(
      (call) =>
        typeof call.arguments === "object" &&
        call.arguments !== null &&
        Array.isArray((call.arguments as { artifacts?: unknown }).artifacts) &&
        (call.arguments as { artifacts: unknown[] }).artifacts.length > 0,
    ),
  ).toBe(true);
  expect(
    capturedCalls.some(
      (call) =>
        call.name === "patch" &&
        typeof call.arguments === "object" &&
        call.arguments !== null &&
        (call.arguments as { target?: { path?: unknown } }).target?.path ===
          childMountFile,
    ),
    "Child evidence write must use a Child ResourceBoundary mount-relative path",
  ).toBe(true);
  for (const requiredAction of [
    "propose_workspace",
    "produce_deliverable",
    "deliver",
  ]) {
    expect(
      actionNames,
      `real Provider did not invoke ${requiredAction}`,
    ).toContain(requiredAction);
  }
  const canonicalChildAcceptance = canonicalChildVerification.acceptance;
  expect(canonicalChildAcceptance).toMatchObject({
    actor: "runtime:system",
  });
  stageEvidence.push({
    phase: "ParentAcceptedCanonicalChildResult",
    acceptance: canonicalChildAcceptance,
    note: "terminal control calls are not guaranteed to reappear in a successor Provider request capture; canonical public Verification plus durable verifier ProviderTurn/action evidence and Acceptance are the oracle",
  });
  expect(actionNames).not.toContain("satisfy_dependency");
  expect(actionNames).toContain("patch");
  return artifactEvidence;
};
