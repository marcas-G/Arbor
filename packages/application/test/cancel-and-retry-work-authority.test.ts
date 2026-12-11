import type {
  CommandId,
  Principal,
  ProjectId,
  ProjectPolicy,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AuthorityDecisionInput,
  AuthorityResolverPort,
  AuthorityResolverPortLive,
} from "../src/authority-resolver.js";

const projectId = "prj_018f1f62-7b3c-7abc-8def-0123456789ab" as ProjectId;
const workspaceId = "ws_018f1f62-7b3c-7abc-8def-0123456789ab" as WorkspaceId;
const workId = "wrk_018f1f62-7b3c-7abc-8def-0123456789ab" as WorkId;
const commandId = "cmd_018f1f62-7b3c-7abc-8def-0123456789ab" as CommandId;
const fingerprint = "fp_test" as never;
const emptyPolicy = {} as ProjectPolicy;

const resolveWith = (input: AuthorityDecisionInput) =>
  Effect.runPromise(
    Effect.match(
      Effect.flatMap(AuthorityResolverPort, (resolver) =>
        resolver.resolve(input),
      ),
      {
        onFailure: (error) => ({ ok: false as const, error }),
        onSuccess: (value) => ({ ok: true as const, value }),
      },
    ).pipe(Effect.provide(AuthorityResolverPortLive)),
  );

describe("CancelWork and RetryWorkExecution authority resolution", () => {
  it("resolves CancelWorkAuthority for an external authenticated human", async () => {
    const result = await resolveWith({
      principal: "user:local" as Principal,
      submissionContext: {
        _tag: "External",
        principal: "user:local" as Principal,
      },
      envelope: {
        commandType: "CancelWork",
        commandId,
        projectId,
        actor: "user:local" as never,
        issuedAt: "2026-10-12T08:30:00.000Z" as never,
        payload: {
          workId,
          workspaceId,
          expectedWorkRevision: 1,
          reason: "Cancelled by human",
          provenance: { source: "HumanInput" },
        },
      },
      semanticRequestFingerprint: fingerprint,
      canonicalFacts: { projectId },
      grants: [],
      governance: {
        authenticatedHumans: ["user:local" as Principal],
        directParentOf: [],
      },
      policy: emptyPolicy,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      _tag: "CancelWorkAuthority",
      principal: "user:local",
      projectId,
      targetWorkspaceId: workspaceId,
      workId,
    });
  });

  it("denies CancelWork for an unauthorized non-human principal", async () => {
    const result = await resolveWith({
      principal: "agent:other" as Principal,
      submissionContext: {
        _tag: "External",
        principal: "agent:other" as Principal,
      },
      envelope: {
        commandType: "CancelWork",
        commandId,
        projectId,
        actor: "agent:other" as never,
        issuedAt: "2026-10-12T08:30:00.000Z" as never,
        payload: {
          workId,
          workspaceId,
          expectedWorkRevision: 1,
          reason: "Unauthorized cancel",
          provenance: { source: "HumanInput" },
        },
      },
      semanticRequestFingerprint: fingerprint,
      canonicalFacts: { projectId },
      grants: [],
      governance: {
        authenticatedHumans: ["user:local" as Principal],
        directParentOf: [],
      },
      policy: emptyPolicy,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("NoApplicableGrant");
  });

  it("resolves SteerWorkAuthority for external human RetryWorkExecution", async () => {
    const result = await resolveWith({
      principal: "user:local" as Principal,
      submissionContext: {
        _tag: "External",
        principal: "user:local" as Principal,
      },
      envelope: {
        commandType: "RetryWorkExecution",
        commandId,
        projectId,
        actor: "user:local" as never,
        issuedAt: "2026-10-12T08:30:00.000Z" as never,
        payload: {
          workId,
          workspaceId,
          expectedWorkRevision: 2,
          reason: "Provider recovered",
        },
      },
      semanticRequestFingerprint: fingerprint,
      canonicalFacts: { projectId },
      grants: [],
      governance: {
        authenticatedHumans: ["user:local" as Principal],
        directParentOf: [],
      },
      policy: emptyPolicy,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      _tag: "SteerWorkAuthority",
      principal: "user:local",
      projectId,
      targetWorkspaceId: workspaceId,
      workId,
    });
  });

  it("rejects RetryWorkExecution for non-external origin or non-human principal", async () => {
    const nonExternal = await resolveWith({
      principal: "user:local" as Principal,
      submissionContext: {
        _tag: "System",
        principal: "system" as Principal,
        causationRef: "test-causation",
      },
      envelope: {
        commandType: "RetryWorkExecution",
        commandId,
        projectId,
        actor: "user:local" as never,
        issuedAt: "2026-10-12T08:30:00.000Z" as never,
        payload: {
          workId,
          workspaceId,
          expectedWorkRevision: 2,
        },
      },
      semanticRequestFingerprint: fingerprint,
      canonicalFacts: { projectId },
      grants: [],
      governance: {
        authenticatedHumans: ["user:local" as Principal],
        directParentOf: [],
      },
      policy: emptyPolicy,
    });
    expect(nonExternal.ok).toBe(false);
    if (!nonExternal.ok) {
      expect(nonExternal.error._tag).toBe("UnsupportedOrigin");
    }

    const nonHuman = await resolveWith({
      principal: "agent:ws_1" as Principal,
      submissionContext: {
        _tag: "External",
        principal: "agent:ws_1" as Principal,
      },
      envelope: {
        commandType: "RetryWorkExecution",
        commandId,
        projectId,
        actor: "agent:ws_1" as never,
        issuedAt: "2026-10-12T08:30:00.000Z" as never,
        payload: {
          workId,
          workspaceId,
          expectedWorkRevision: 2,
        },
      },
      semanticRequestFingerprint: fingerprint,
      canonicalFacts: { projectId },
      grants: [],
      governance: {
        authenticatedHumans: ["user:local" as Principal],
        directParentOf: [],
      },
      policy: emptyPolicy,
    });
    expect(nonHuman.ok).toBe(false);
    if (!nonHuman.ok) {
      expect(nonHuman.error._tag).toBe("NoApplicableGrant");
    }
  });

  it("CreateChildWorkspace resolves parentWorkspaceId from payload rather than canonicalFacts.workspace.parentWorkspaceId (grandparent)", async () => {
    const grandparentRootId =
      "ws_018f1f62-7b3c-7abc-8def-012345678900" as WorkspaceId;
    const l1ParentId = "ws_018f1f62-7b3c-7abc-8def-012345678901" as WorkspaceId;
    const l2ChildId = "ws_018f1f62-7b3c-7abc-8def-012345678902" as WorkspaceId;
    const result = await resolveWith({
      principal: "user:local" as Principal,
      submissionContext: {
        _tag: "External",
        principal: "user:local" as Principal,
      },
      envelope: {
        commandType: "CreateChildWorkspace",
        commandId,
        projectId,
        actor: "user:local" as never,
        issuedAt: "2026-12-11T08:30:00.000Z" as never,
        payload: {
          parentWorkspaceId: l1ParentId,
          workspaceId: l2ChildId,
        },
      },
      semanticRequestFingerprint: fingerprint,
      canonicalFacts: {
        projectId,
        workspace: {
          workspaceId: l1ParentId,
          projectId,
          parentWorkspaceId: grandparentRootId,
          lifecycle: "Active",
        },
      },
      grants: [],
      governance: {
        authenticatedHumans: ["user:local" as Principal],
        directParentOf: [],
      },
      policy: emptyPolicy,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      _tag: "CreateChildWorkspaceAuthority",
      principal: "user:local",
      projectId,
      parentWorkspaceId: l1ParentId,
    });
  });
});
