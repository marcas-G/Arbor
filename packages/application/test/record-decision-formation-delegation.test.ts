import {
  Actor,
  admitFormationProposal,
  CommandId,
  FormationProposalId,
  type FormationProposalRecord,
  Principal,
  ProjectId,
  parse,
  ResponsibilityRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  type FormationFulfillmentRecord,
  TransactionScope,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { makeRecordDecisionHandler } from "../src/commands/record-decision.js";
import {
  anchorDraftAddressesToParent,
  runFormationConsumer,
} from "../src/formation-consumer.js";
import { isChildWorkspaceProposal } from "../src/formation-plan.js";

const actor = parse(Actor)("user:formation-test");
const principal = parse(Principal)("user:formation-test");
const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const proposalId = parse(FormationProposalId)(
  "fpr_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a1");
const address = { _tag: "FileTree" as const, path: "src/child" };
const proposal = {
  name: "child",
  rationale: "bounded responsibility",
  responsibilityDraft: {
    purpose: "own the child slice",
    ownedResponsibilities: [],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  resourceBoundaryDraft: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
    addresses: [address],
  },
  resourceOwnershipDelegation: { addresses: [address] },
} as const;

const pending = (): FormationProposalRecord =>
  admitFormationProposal({ proposalId, parentWorkspaceId, proposal });

const invoke = (claims: ReadonlyArray<{ readonly claimRevision: number }>) => {
  let decided: FormationProposalRecord | undefined;
  const handler = makeRecordDecisionHandler({
    proposals: {
      findById: (_proposalId: FormationProposalId) =>
        Effect.succeed(Option.some(decided ?? pending())),
      decideIfPendingRevision: (
        _proposalId: FormationProposalId,
        _expectedRevision: number,
        next: FormationProposalRecord,
      ) => {
        decided = next;
        return Effect.succeed(Option.some(next));
      },
    } as never,
    inbox: {
      markConsumed: () => Effect.void,
      admitUpsert: () => Effect.void,
    } as never,
    workspaces: {
      findById: () =>
        Effect.succeed(
          Option.some({
            lifecycle: "Active",
            revision: 7,
            resourceBoundaryRevision: 9,
          } as unknown as Workspace),
        ),
    } as never,
    resourceOwnership: {
      listActiveByWorkspace: () => Effect.succeed(claims as never),
    } as never,
    originatingWorkspaceOf: () => parentWorkspaceId,
  });
  return Effect.provideService(
    handler.execute(
      {
        commandType: "RecordDecision",
        commandId,
        projectId,
        actor,
        issuedAt: "2026-10-26T00:00:00.000Z",
        payload: {
          proposalId,
          expectedProposalRevision: 1,
          outcome: { _tag: "Approve" },
        },
      } as never,
      { _tag: "External", principal },
    ),
    TransactionScope,
    { session: { id: "formation-delegation-test" } },
  );
};

describe("RecordDecision formation ownership delegation provenance", () => {
  it.effect(
    "persists exact human decision and frozen Parent/Child revisions",
    () =>
      Effect.gen(function* () {
        const result = yield* invoke([{ claimRevision: 13 }]);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const event = result.value.events.find(
          (candidate) => candidate.eventType === "DecisionRecorded",
        );
        expect(event?.payload).toMatchObject({
          proposalId,
          proposalRevision: 1,
          decision: "Approve",
          decidedBy: actor,
          delegationApproval: {
            delegationSourceId: `formation:${proposalId}:1`,
            formationProposalId: proposalId,
            formationProposalRevision: 1,
            addresses: [address],
            approvedBy: actor,
            causedByCommandId: commandId,
            parentWorkspaceId,
            expectedParentWorkspaceRevision: 7,
            expectedChildWorkspaceRevision: 0,
            expectedParentBoundaryRevision: 9,
            expectedParentOwnershipRevision: 13,
            expectedChildOwnershipRevision: 0,
          },
        });
      }),
  );

  it.effect(
    "fails closed when Parent ownership cannot be bound to one exact claim",
    () =>
      Effect.gen(function* () {
        const result = yield* invoke([
          { claimRevision: 13 },
          { claimRevision: 14 },
        ]);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toMatchObject({
          _tag: "AuthorityDenied",
          reason: expect.stringContaining("exactly one active Parent claim"),
        });
      }),
  );
});

describe("Wave A: formation consumer L1->L2 relative anchoring, Blocked fulfillment & proposal metadata", () => {
  const l1RootPath = "/var/lib/arbor/workspaces/ws_l1/tree";
  const l1Parent = {
    workspaceId: parentWorkspaceId,
    projectId,
    parentWorkspaceId: parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-012345678900",
    ),
    isolationRoot: {
      _tag: "IsolatedGitWorktree" as const,
      worktreePath: l1RootPath,
      branchName: "arbor/ws_l1",
      baseCommitSha: "a".repeat(40),
    },
    resourceBoundary: {
      basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
      addresses: [{ _tag: "FileTree" as const, path: l1RootPath }],
    },
  } as unknown as Workspace;

  const approvedEvent = {
    eventType: "DecisionRecorded",
    eventId: "evt-l1-to-l2",
    occurredAt: "2026-12-11T10:00:00.000Z",
    payload: {
      proposalId,
      proposalRevision: 1,
      decision: "Approve" as const,
      decidedBy: actor,
    },
  };

  it("anchors relative L1->L2 FileTree paths to L1 isolated root, passes responsibilityScope, and succeeds with or without environment", async () => {
    const anchored = anchorDraftAddressesToParent(l1Parent, [
      { _tag: "FileTree", path: "packages/auth/tokens" },
    ]);
    expect(anchored).toEqual({
      ok: true,
      parentBaseDir: l1RootPath,
      addresses: [
        { _tag: "FileTree", path: `${l1RootPath}/packages/auth/tokens` },
      ],
    });

    const snapshot: FormationProposalRecord = {
      ...admitFormationProposal({
        proposalId,
        parentWorkspaceId,
        proposal: {
          name: "tokens-l2",
          rationale: "subdivide auth tokens",
          responsibilityDraft: {
            purpose: "own token verification",
            ownedResponsibilities: ["tokens"],
            obligations: [],
            includes: ["packages/auth/tokens/**"],
            excludes: [],
            interfaces: [],
          },
          resourceBoundaryDraft: {
            basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
            addresses: [{ _tag: "FileTree", path: "packages/auth/tokens" }],
          },
          responsibilityScope: {
            allowedWriteGlobs: ["packages/auth/tokens/**"],
          },
          formationDepthHint: "Single",
          initialPrompt: "Implement JWT verification",
        },
      }),
      state: "Approved",
    };

    const resolvedInputs: Array<ReadonlyArray<{ readonly path?: string }>> = [];
    const submittedCommands: Array<{
      readonly commandType: string;
      readonly payload: Record<string, unknown>;
    }> = [];

    const executedWithEnv = await Effect.runPromise(
      runFormationConsumer(
        [approvedEvent],
        {
          gateway: {
            execute: (envelope: {
              readonly commandType: string;
              readonly payload: Record<string, unknown>;
            }) => {
              submittedCommands.push(envelope);
              return Effect.succeed({
                resolution: { _tag: "Committed" as const, result: {} },
              } as never);
            },
          } as never,
          workspaces: {
            findById: () => Effect.succeed(Option.some(l1Parent)),
          },
          proposals: {
            findById: () => Effect.succeed(Option.some(snapshot)),
          },
          environment: {
            resolve: (_projectId, addresses) => {
              resolvedInputs.push(
                addresses as ReadonlyArray<{ readonly path?: string }>,
              );
              return Effect.succeed({
                observedEnvironmentRevision: "env-1",
                regions: addresses.map((addr) => ({
                  resourceSpaceId: "filesystem",
                  normalizedRegion: {
                    kind: "FileTree",
                    path: "path" in addr ? addr.path : "",
                  },
                })),
              });
            },
          },
        },
        projectId,
      ),
    );

    expect(executedWithEnv).toEqual([
      "CreateChildWorkspace",
      "SubmitHumanMessage",
    ]);
    expect(resolvedInputs[1]).toEqual([
      { _tag: "FileTree", path: `${l1RootPath}/packages/auth/tokens` },
    ]);
    expect(submittedCommands[0]?.payload.responsibilityScope).toEqual({
      allowedWriteGlobs: ["packages/auth/tokens/**"],
    });

    // Fallback ceiling check when environment is undefined also succeeds on anchored relative path
    const executedFallback = await Effect.runPromise(
      runFormationConsumer(
        [approvedEvent],
        {
          gateway: {
            execute: () =>
              Effect.succeed({
                resolution: { _tag: "Committed" as const, result: {} },
              } as never),
          } as never,
          workspaces: {
            findById: () => Effect.succeed(Option.some(l1Parent)),
          },
          proposals: {
            findById: () => Effect.succeed(Option.some(snapshot)),
          },
        },
        projectId,
      ),
    );
    expect(executedFallback).toEqual([
      "CreateChildWorkspace",
      "SubmitHumanMessage",
    ]);
  });

  it("marks FormationFulfillment Blocked with FormationBoundaryOutsideParentCeiling on traversal or out-of-ceiling paths", async () => {
    const traversal = anchorDraftAddressesToParent(l1Parent, [
      { _tag: "FileTree", path: "../../etc/passwd" },
    ]);
    expect(traversal.ok).toBe(false);

    for (const badPath of ["../escape", "/etc/passwd"]) {
      const fulfillments: FormationFulfillmentRecord[] = [];
      let gatewayCalls = 0;
      const badSnapshot: FormationProposalRecord = {
        ...admitFormationProposal({
          proposalId,
          parentWorkspaceId,
          proposal: {
            name: "escaped-child",
            rationale: "attempt escape",
            responsibilityDraft: proposal.responsibilityDraft,
            resourceBoundaryDraft: {
              basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
              addresses: [{ _tag: "FileTree", path: badPath }],
            },
          },
        }),
        state: "Approved",
      };

      const executed = await Effect.runPromise(
        runFormationConsumer(
          [approvedEvent],
          {
            gateway: {
              execute: () => {
                gatewayCalls += 1;
                return Effect.succeed({
                  resolution: { _tag: "Committed" as const, result: {} },
                } as never);
              },
            } as never,
            workspaces: {
              findById: () => Effect.succeed(Option.some(l1Parent)),
            },
            proposals: {
              findById: () => Effect.succeed(Option.some(badSnapshot)),
            },
            fulfillments: {
              put: (record) =>
                Effect.sync(() => {
                  fulfillments.push(record);
                }),
            },
          },
          projectId,
        ),
      );

      expect(executed).toEqual([]);
      expect(gatewayCalls).toBe(0);
      expect(fulfillments.at(-1)).toMatchObject({
        state: "Blocked",
        typedBlock: "FormationBoundaryOutsideParentCeiling",
      });
    }
  });

  it("validates responsibilityScope, formationDepthHint, and plannedSubdivisions in isChildWorkspaceProposal", () => {
    const base = {
      name: "backend",
      rationale: "domain",
      responsibilityDraft: proposal.responsibilityDraft,
      resourceBoundaryDraft: proposal.resourceBoundaryDraft,
    };
    expect(
      isChildWorkspaceProposal({
        ...base,
        responsibilityScope: { allowedWriteGlobs: ["packages/api/**"] },
        formationDepthHint: "Recursive",
        plannedSubdivisions: ["auth", "billing"],
      }),
    ).toBe(true);
    expect(
      isChildWorkspaceProposal({
        ...base,
        formationDepthHint: "InvalidHint",
      }),
    ).toBe(false);
    expect(
      isChildWorkspaceProposal({
        ...base,
        plannedSubdivisions: Array.from({ length: 13 }, (_, i) => `d-${i}`),
      }),
    ).toBe(false);
    expect(
      isChildWorkspaceProposal({
        ...base,
        plannedSubdivisions: ["valid", "   "],
      }),
    ).toBe(false);
    expect(
      isChildWorkspaceProposal({
        ...base,
        responsibilityScope: { allowedWriteGlobs: [] },
      }),
    ).toBe(false);
  });
});
