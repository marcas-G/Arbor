import { describe, expect, it } from "vitest";
import type {
  NewProjectResourceSource,
  Project,
  SealedRecordReasonCode,
  Work,
} from "../src/index.js";
import {
  Actor,
  amendWorkContract,
  assignWork,
  cancelWork,
  canProjectMutateFiles,
  closeProject,
  completeWork,
  concludeVerification,
  createAcceptance,
  createProject,
  createReplacementWork,
  directionGuideWork,
  isProjectLegacyUnknown,
  isProjectReadOnlyLegacy,
  isWorkExecutable,
  isWorkSealed,
  makeProjectPolicy,
  ProjectId,
  parse,
  Revision,
  rebindProjectDirectory,
  refineWork,
  sealWorkReadOnly,
  startVerification,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789ab");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789ab");
const replacementWorkId = parse(WorkId)(
  "wrk_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
const verificationId = parse(VerificationId)(
  "ver_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
const actor = parse(Actor)("user:operator");
const mission = { goal: "g", criteria: [], riskRequirements: [] };

const makeOpenWork = (revision = 2): Work => {
  const res = assignWork({
    workId,
    projectId,
    workspaceId,
    objective: "original objective",
    why: "original why",
    constraints: ["keep contracts intact"],
    completionExpectation: "tests pass",
    verificationMission: mission,
    provenance: { predecessorWorkId: null, reason: "initial" },
    revision: parse(WorkRevision)(revision),
    authorized: true,
    workspaceAcceptsWork: true,
  });
  if (!res.ok) throw new Error("expected assignWork to succeed");
  return res.value;
};

const makeLegacyProject = (revision = 3): Project => ({
  ...createProject({
    projectId,
    name: "Legacy Repo",
    rootWorkspaceId: workspaceId,
    projectPolicy: makeProjectPolicy({}),
    projectPolicyRevision: parse(Revision)(1),
    revision: parse(Revision)(revision),
    resourceSource: {
      _tag: "Profile",
      resourceProfileRef: "repo-default",
      version: "1",
    },
  }),
  resourceSource: { _tag: "LegacyUnknown" },
});

describe("Work sealing and replacement", () => {
  it("seals an existing Work as read-only while preserving lifecycle, provenance, and objective", () => {
    const work = makeOpenWork(4);
    expect(isWorkSealed(work)).toBe(false);
    expect(isWorkExecutable(work)).toBe(true);

    const reasonCode: SealedRecordReasonCode = "WorkIntegrityCorrupted";
    const sealed = sealWorkReadOnly(work, {
      authorized: true,
      reasonCode,
      sealedAt: "2026-11-29T08:00:00.000Z",
      auditSummary: "missing artifact sha256",
    });

    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;

    expect(sealed.value.lifecycle).toBe("Open");
    expect(sealed.value.objective).toBe(work.objective);
    expect(sealed.value.provenance).toEqual(work.provenance);
    expect(sealed.value.revision).toBe(work.revision);
    expect(isWorkSealed(sealed.value)).toBe(true);
    expect(isWorkExecutable(sealed.value)).toBe(false);
    expect(sealed.value.sealing).toEqual({
      sealedReadOnly: true,
      reasonCode: "WorkIntegrityCorrupted",
      sealedAt: "2026-11-29T08:00:00.000Z",
      auditSummary: "missing artifact sha256",
    });
  });

  it("rejects unauthorized sealing and rejects re-sealing an already sealed Work", () => {
    const work = makeOpenWork();
    const denied = sealWorkReadOnly(work, {
      authorized: false,
      reasonCode: "OriginEvidenceMissing",
      sealedAt: "2026-11-29T08:00:00.000Z",
      auditSummary: "unauthorized",
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error._tag).toBe("AuthorityDenied");
    }

    const sealed = sealWorkReadOnly(work, {
      authorized: true,
      reasonCode: "OriginEvidenceMissing",
      sealedAt: "2026-11-29T08:00:00.000Z",
      auditSummary: "sealed once",
    });
    if (!sealed.ok) throw new Error("expected first seal to succeed");

    const reseal = sealWorkReadOnly(sealed.value, {
      authorized: true,
      reasonCode: "SchemaUpgradeIncompatible",
      sealedAt: "2026-11-29T08:01:00.000Z",
      auditSummary: "second seal",
    });
    expect(reseal.ok).toBe(false);
    if (!reseal.ok) {
      expect(reseal.error._tag).toBe("TerminalLifecycleMutation");
    }
  });

  it("blocks refineWork, directionGuideWork, amendWorkContract, completeWork, and cancelWork on a sealed Work", () => {
    const sealedRes = sealWorkReadOnly(makeOpenWork(1), {
      authorized: true,
      reasonCode: "SchemaUpgradeIncompatible",
      sealedAt: "2026-11-29T08:00:00.000Z",
      auditSummary: "sealed",
    });
    if (!sealedRes.ok) throw new Error("expected seal");
    const sealed = sealedRes.value;

    const r1 = refineWork(sealed, {
      authorized: true,
      weakensProtectedRequirements: false,
      objective: "changed",
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error._tag).toBe("TerminalLifecycleMutation");

    const r2 = directionGuideWork(sealed, { authorized: true });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error._tag).toBe("TerminalLifecycleMutation");

    const r3 = amendWorkContract(sealed, {
      authorized: true,
      contract: {
        objective: "new",
        why: "new",
        constraints: [],
        completionExpectation: "new",
        verificationMission: mission,
      },
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error._tag).toBe("TerminalLifecycleMutation");

    const started = startVerification({
      verificationId,
      workId,
      targetWorkRevision: parse(WorkRevision)(1),
      missionSnapshot: mission,
    });
    const concluded = concludeVerification(
      started,
      "Pass",
      "summary:test",
      undefined,
      [],
    );
    if (!concluded.ok) throw new Error("expected conclude");
    const acceptance = createAcceptance({
      acceptanceId: "acc_00000000-0000-7000-8000-000000000001" as never,
      workId,
      targetWorkRevision: parse(WorkRevision)(1),
      verificationId,
      actor,
      acceptedAt: "2026-11-29T08:00:00.000Z",
    });
    const r4 = completeWork(sealed, concluded.value, acceptance);
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error._tag).toBe("TerminalLifecycleMutation");

    const r5 = cancelWork(sealed, { authorized: true });
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.error._tag).toBe("TerminalLifecycleMutation");
  });

  it("creates a clean Open replacement Work from a sealed Work with predecessor provenance", () => {
    const sealedRes = sealWorkReadOnly(makeOpenWork(5), {
      authorized: true,
      reasonCode: "WorkIntegrityCorrupted",
      sealedAt: "2026-11-29T08:00:00.000Z",
      auditSummary: "corrupted blob",
    });
    if (!sealedRes.ok) throw new Error("expected seal");

    const unconfirmed = createReplacementWork(sealedRes.value, {
      newWorkId: replacementWorkId,
      revision: parse(WorkRevision)(0),
      authorized: true,
      workspaceAcceptsWork: true,
      confirmFromSealed: false,
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.error._tag).toBe("AuthorityDenied");

    const fromUnsealed = createReplacementWork(makeOpenWork(5), {
      newWorkId: replacementWorkId,
      revision: parse(WorkRevision)(0),
      authorized: true,
      workspaceAcceptsWork: true,
      confirmFromSealed: true,
    });
    expect(fromUnsealed.ok).toBe(false);
    if (!fromUnsealed.ok)
      expect(fromUnsealed.error._tag).toBe("AuthorityDenied");

    const created = createReplacementWork(sealedRes.value, {
      newWorkId: replacementWorkId,
      objective: "replacement objective",
      revision: parse(WorkRevision)(0),
      authorized: true,
      workspaceAcceptsWork: true,
      confirmFromSealed: true,
      reason: "replace-sealed-work",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.value.workId).toBe(replacementWorkId);
    expect(created.value.projectId).toBe(projectId);
    expect(created.value.workspaceId).toBe(workspaceId);
    expect(created.value.objective).toBe("replacement objective");
    expect(created.value.why).toBe("original why");
    expect(created.value.constraints).toEqual(["keep contracts intact"]);
    expect(created.value.lifecycle).toBe("Open");
    expect(created.value.sealing).toBeUndefined();
    expect(isWorkSealed(created.value)).toBe(false);
    expect(isWorkExecutable(created.value)).toBe(true);
    expect(created.value.provenance).toEqual({
      predecessorWorkId: workId,
      reason: "replace-sealed-work",
    });
  });
});

describe("LegacyUnknown project read-only default and directory rebind", () => {
  it("treats unbound LegacyUnknown projects as read-only until rebound", () => {
    const legacy = makeLegacyProject(2);
    expect(isProjectLegacyUnknown(legacy)).toBe(true);
    expect(isProjectReadOnlyLegacy(legacy)).toBe(true);
    expect(canProjectMutateFiles(legacy)).toBe(false);

    const profileSource: NewProjectResourceSource = {
      _tag: "Profile",
      resourceProfileRef: "dir:abc123",
      version: "v1",
    };

    const unconfirmed = rebindProjectDirectory(legacy, {
      authorized: true,
      confirmRebind: false,
      expectedRevision: parse(Revision)(2),
      resourceSource: profileSource,
      directoryPath: "/srv/arbor/repo",
      reboundAt: "2026-11-29T08:05:00.000Z",
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.error._tag).toBe("AuthorityDenied");

    const stale = rebindProjectDirectory(legacy, {
      authorized: true,
      confirmRebind: true,
      expectedRevision: parse(Revision)(1),
      resourceSource: profileSource,
      directoryPath: "/srv/arbor/repo",
      reboundAt: "2026-11-29T08:05:00.000Z",
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error._tag).toBe("RevisionConflict");

    const rebound = rebindProjectDirectory(legacy, {
      authorized: true,
      confirmRebind: true,
      expectedRevision: parse(Revision)(2),
      resourceSource: profileSource,
      directoryPath: "/srv/arbor/repo",
      reboundAt: "2026-11-29T08:05:00.000Z",
      auditSummary: "operator confirmed directory rebind",
    });
    expect(rebound.ok).toBe(true);
    if (!rebound.ok) return;

    expect(rebound.value.revision).toBe(3);
    expect(rebound.value.resourceSource).toEqual(profileSource);
    expect(isProjectLegacyUnknown(rebound.value)).toBe(false);
    expect(isProjectReadOnlyLegacy(rebound.value)).toBe(false);
    expect(canProjectMutateFiles(rebound.value)).toBe(true);
    expect(rebound.value.directoryRebind).toEqual({
      directoryPath: "/srv/arbor/repo",
      previousResourceSource: { _tag: "LegacyUnknown" },
      reboundAt: "2026-11-29T08:05:00.000Z",
      reboundRevision: 3,
      auditSummary: "operator confirmed directory rebind",
    });
  });

  it("rejects directory rebind on Closed projects", () => {
    const closed = closeProject(makeLegacyProject(4), { authorized: true });
    if (!closed.ok) throw new Error("expected close");
    const res = rebindProjectDirectory(closed.value, {
      authorized: true,
      confirmRebind: true,
      expectedRevision: closed.value.revision,
      resourceSource: {
        _tag: "Profile",
        resourceProfileRef: "dir:abc123",
        version: "v1",
      },
      directoryPath: "/srv/arbor/repo",
      reboundAt: "2026-11-29T08:05:00.000Z",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error._tag).toBe("TerminalLifecycleMutation");
    expect(canProjectMutateFiles(closed.value)).toBe(false);
  });
});
