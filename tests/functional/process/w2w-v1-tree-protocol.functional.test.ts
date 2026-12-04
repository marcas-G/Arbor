import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CapturedProviderCall,
  type ProductionFixture,
  type ScriptedProviderResponse,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
  proposeAndApproveChildWithInitialWork,
  waitForPublic,
} from "../support/public-client.js";
import { makeWorkProvider } from "../support/work-provider.js";

const fixtures: ProductionFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.stop();
  }
});

const toolNames = (call: CapturedProviderCall): ReadonlySet<string> =>
  new Set(
    call.tools
      .map((tool) => tool.function?.name)
      .filter((name): name is string => name !== undefined),
  );

const serialized = (call: CapturedProviderCall): string =>
  JSON.stringify(call.messages);

const readW2WState = (databaseFile: string) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      works: db
        .prepare(
          "SELECT work_id, workspace_id, lifecycle, revision, objective FROM works ORDER BY created_at, work_id",
        )
        .all() as Array<{
        work_id: string;
        workspace_id: string;
        lifecycle: string;
        revision: number;
        objective: string;
      }>,
      blockers: db
        .prepare(
          "SELECT blocker_id, workspace_id, work_id, state FROM work_blockers ORDER BY blocker_id",
        )
        .all() as Array<{
        blocker_id: string;
        workspace_id: string;
        work_id: string;
        state: string;
      }>,
      acceptances: db
        .prepare(
          "SELECT acceptance_id, work_id, target_work_revision FROM work_acceptances ORDER BY accepted_at",
        )
        .all() as Array<{
        acceptance_id: string;
        work_id: string;
        target_work_revision: number;
      }>,
      actions: db
        .prepare(
          "SELECT action_kind, state FROM agent_loop_step_actions ORDER BY action_index",
        )
        .all() as Array<{ action_kind: string; state: string }>,
    };
  } finally {
    db.close();
  }
};

const childProposalArgs = (
  marker: string,
  childDirectory: string,
  objective: string,
) => ({
  name: `child-${marker}`,
  rationale: "W2W v1 tree protocol functional test",
  responsibilityDraft: {
    purpose: `own ${marker}`,
    ownedResponsibilities: [marker],
    obligations: ["deliver verified child outcome"],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  resourceBoundaryDraft: {
    addresses: [{ _tag: "FileTree", path: childDirectory }],
  },
  initialWork: {
    objective,
    why: "exercise W2W v1 real daemon protocol",
    constraints: ["stay within child workspace"],
    completionExpectation: "verified child outcome",
    verificationMission: {
      goal: `Verify ${marker}`,
      criteria: [
        {
          criterionId: "functional-criterion",
          requirement: `proof.txt contains FUNCTIONAL_VERIFIED for ${marker}`,
          required: true,
        },
      ],
      riskRequirements: ["read-only verification"],
    },
  },
});

describe("W2W v1 real daemon tree protocol", () => {
  it("supports Rework on review_delivery, advancing WorkRevision before Accept", async () => {
    const marker = `W2W-REWORK-${crypto.randomUUID().slice(0, 8)}`;
    let childDirectory = "";
    let firstResultRef: string | undefined;
    let acceptSent = false;
    const childWorkProvider = makeWorkProvider({ marker, verdict: "Pass" });

    const reply = (call: CapturedProviderCall): ScriptedProviderResponse => {
      const available = toolNames(call);
      const context = serialized(call);
      const refs = [
        ...new Set(
          [...context.matchAll(/rref_[a-f0-9]{64}/gu)].map((m) => m[0]),
        ),
      ];
      if (available.has("review_delivery") && refs.length > 0) {
        if (firstResultRef === undefined) {
          firstResultRef = refs[0];
          return {
            _tag: "ToolCall",
            name: "review_delivery",
            arguments: {
              resultRef: firstResultRef,
              decision: "Rework",
              feedback: "Verify revision bump and re-deliver cleanly.",
            },
          };
        }
        const nextRef = refs.find((ref) => ref !== firstResultRef);
        if (nextRef !== undefined && !acceptSent) {
          acceptSent = true;
          return {
            _tag: "ToolCall",
            name: "review_delivery",
            arguments: {
              resultRef: nextRef,
              decision: "Accept",
            },
          };
        }
        return { _tag: "Text", text: `Reviewed ${marker}` };
      }
      if (
        available.has("propose_workspace") &&
        !available.has("claim_completion") &&
        context.includes(marker)
      ) {
        if (context.includes("ProposalRecorded(")) {
          return { _tag: "Text", text: `Proposed ${marker}` };
        }
        return {
          _tag: "ToolCall",
          name: "propose_workspace",
          arguments: childProposalArgs(
            marker,
            childDirectory,
            `Complete ${marker}.`,
          ),
        };
      }
      return childWorkProvider(call);
    };

    const fixture = await startProductionFixture({
      isolatedPortHandshake: true,
      admitWorkspaceDirectory: true,
      reply,
    });
    fixtures.push(fixture);
    childDirectory = fixture.workspaceDirectory;
    writeFileSync(
      resolve(fixture.workspaceDirectory, "proof.txt"),
      `FUNCTIONAL_VERIFIED ${marker}\n`,
    );
    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      `W2W Rework ${marker}`,
      { resourceSelection: "Profile" },
    );
    const child = await proposeAndApproveChildWithInitialWork(
      client,
      project,
      marker,
      `Propose a child workspace for ${marker}.`,
      { name: `child-${marker}` },
    );

    const state = await waitForPublic(
      async () => readW2WState(fixture.databaseFile),
      (snapshot) =>
        snapshot.works.some(
          (work) =>
            work.work_id === child.currentWork.workId &&
            work.lifecycle === "Completed" &&
            work.revision >= 1,
        ) &&
        snapshot.acceptances.length === 1 &&
        snapshot.actions.filter(
          (action) =>
            action.action_kind === "review_delivery" &&
            action.state === "Applied",
        ).length === 2,
      90_000,
    );
    expect(state.acceptances[0]).toMatchObject({
      work_id: child.currentWork.workId,
      target_work_revision: 1,
    });
    expect(
      state.actions.filter(
        (action) =>
          action.action_kind === "review_delivery" &&
          action.state === "Applied",
      ),
    ).toHaveLength(2);
    expect(fixture.daemonErrors).toEqual([]);
  }, 150_000);

  it("handles escalate(ContractConflict) -> guide_child(ContractAmendment) -> review_delivery(Accept)", async () => {
    const marker = `W2W-ESC-${crypto.randomUUID().slice(0, 8)}`;
    let childDirectory = "";
    let childEscalated = false;
    let parentGuided = false;
    let acceptSent = false;
    const childWorkProvider = makeWorkProvider({ marker, verdict: "Pass" });

    const reply = (call: CapturedProviderCall): ScriptedProviderResponse => {
      const available = toolNames(call);
      const context = serialized(call);
      const rref = /rref_[a-f0-9]{64}/u.exec(context)?.[0];
      const wref = /wref_[a-f0-9]{64}/u.exec(context)?.[0];

      if (
        available.has("review_delivery") &&
        rref !== undefined &&
        !acceptSent
      ) {
        acceptSent = true;
        return {
          _tag: "ToolCall",
          name: "review_delivery",
          arguments: { resultRef: rref, decision: "Accept" },
        };
      }
      if (
        available.has("guide_child") &&
        !available.has("claim_completion") &&
        context.includes("is blocked (ContractConflict)") &&
        !parentGuided
      ) {
        if (wref === undefined && available.has("list_workspaces")) {
          return {
            _tag: "ToolCall",
            name: "list_workspaces",
            arguments: { query: marker },
          };
        }
        if (wref !== undefined) {
          parentGuided = true;
          return {
            _tag: "ToolCall",
            name: "guide_child",
            arguments: {
              targetWorkspaceRef: wref,
              mode: "ContractAmendment",
              guidance: `Proceed under amended contract for ${marker}.`,
              objective: `Amended ${marker}.`,
              why: "Resolved ContractConflict via parent guide_child",
              constraints: ["stay within child workspace"],
              completionExpectation: "verified child outcome",
              verificationMission: {
                goal: `Verify ${marker}`,
                criteria: [
                  {
                    criterionId: "functional-criterion",
                    requirement: `proof.txt contains FUNCTIONAL_VERIFIED for ${marker}`,
                    required: true,
                  },
                ],
                riskRequirements: ["read-only verification"],
              },
            },
          };
        }
      }
      if (
        available.has("claim_completion") &&
        available.has("escalate") &&
        !childEscalated
      ) {
        childEscalated = true;
        return {
          _tag: "ToolCall",
          name: "escalate",
          arguments: {
            category: "ContractConflict",
            summary: `Need parent contract resolution for ${marker}`,
            triedSummary: "Inspected local child constraints",
          },
        };
      }
      if (
        available.has("propose_workspace") &&
        !available.has("claim_completion") &&
        context.includes(marker)
      ) {
        if (context.includes("ProposalRecorded(")) {
          return { _tag: "Text", text: `Proposed ${marker}` };
        }
        return {
          _tag: "ToolCall",
          name: "propose_workspace",
          arguments: childProposalArgs(
            marker,
            childDirectory,
            `Escalate then complete ${marker}.`,
          ),
        };
      }
      if (
        parentGuided &&
        !available.has("claim_completion") &&
        !available.has("record_verification_evidence")
      ) {
        return { _tag: "Text", text: `Guided ${marker}` };
      }
      return childWorkProvider(call);
    };

    const fixture = await startProductionFixture({
      isolatedPortHandshake: true,
      admitWorkspaceDirectory: true,
      reply,
    });
    fixtures.push(fixture);
    childDirectory = fixture.workspaceDirectory;
    writeFileSync(
      resolve(fixture.workspaceDirectory, "proof.txt"),
      `FUNCTIONAL_VERIFIED ${marker}\n`,
    );
    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      `W2W Escalate ${marker}`,
      { resourceSelection: "Profile" },
    );
    const child = await proposeAndApproveChildWithInitialWork(
      client,
      project,
      marker,
      `Propose a child workspace for ${marker}.`,
      { name: `child-${marker}` },
    );

    const state = await waitForPublic(
      async () => readW2WState(fixture.databaseFile),
      (snapshot) =>
        snapshot.works.some(
          (work) =>
            work.work_id === child.currentWork.workId &&
            work.lifecycle === "Completed" &&
            work.revision >= 1,
        ) &&
        snapshot.acceptances.length === 1 &&
        snapshot.actions.filter(
          (action) =>
            action.action_kind === "review_delivery" &&
            action.state === "Applied",
        ).length === 1,
      90_000,
    );
    expect(state.blockers.length).toBeGreaterThanOrEqual(1);
    expect(
      state.actions.some(
        (action) =>
          action.action_kind === "guide_child" && action.state === "Applied",
      ),
    ).toBe(true);
    expect(fixture.daemonErrors).toEqual([]);
  }, 150_000);

  it("cancels an Open child Work cleanly via cancel_child_work", async () => {
    const marker = `W2W-CANCEL-${crypto.randomUUID().slice(0, 8)}`;
    let childDirectory = "";
    let childEscalated = false;
    let parentCancelled = false;

    const reply = (call: CapturedProviderCall): ScriptedProviderResponse => {
      const available = toolNames(call);
      const context = serialized(call);
      const wref = /wref_[a-f0-9]{64}/u.exec(context)?.[0];

      if (
        available.has("cancel_child_work") &&
        !available.has("claim_completion") &&
        context.includes("is blocked (NeedDecision)") &&
        !parentCancelled
      ) {
        if (wref === undefined && available.has("list_workspaces")) {
          return {
            _tag: "ToolCall",
            name: "list_workspaces",
            arguments: { query: marker },
          };
        }
        if (wref !== undefined) {
          parentCancelled = true;
          return {
            _tag: "ToolCall",
            name: "cancel_child_work",
            arguments: {
              targetWorkspaceRef: wref,
              reason: `Cancel child work ${marker}`,
              retireWorkspace: false,
            },
          };
        }
      }
      if (
        available.has("claim_completion") &&
        available.has("escalate") &&
        !childEscalated
      ) {
        childEscalated = true;
        return {
          _tag: "ToolCall",
          name: "escalate",
          arguments: {
            category: "NeedDecision",
            summary: `Await cancel decision for ${marker}`,
            triedSummary: "Paused before execution",
          },
        };
      }
      if (
        available.has("propose_workspace") &&
        !available.has("claim_completion") &&
        context.includes(marker)
      ) {
        if (context.includes("ProposalRecorded(")) {
          return { _tag: "Text", text: `Proposed ${marker}` };
        }
        return {
          _tag: "ToolCall",
          name: "propose_workspace",
          arguments: childProposalArgs(
            marker,
            childDirectory,
            `Escalate then cancel ${marker}.`,
          ),
        };
      }
      return { _tag: "Text", text: `Observed ${marker}` };
    };

    const fixture = await startProductionFixture({
      isolatedPortHandshake: true,
      admitWorkspaceDirectory: true,
      reply,
    });
    fixtures.push(fixture);
    childDirectory = fixture.workspaceDirectory;
    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      `W2W Cancel ${marker}`,
      { resourceSelection: "Profile" },
    );
    const child = await proposeAndApproveChildWithInitialWork(
      client,
      project,
      marker,
      `Propose a child workspace for ${marker}.`,
      { name: `child-${marker}` },
    );

    const state = await waitForPublic(
      async () => readW2WState(fixture.databaseFile),
      (snapshot) =>
        snapshot.works.some(
          (work) =>
            work.work_id === child.currentWork.workId &&
            work.lifecycle === "Cancelled",
        ) &&
        snapshot.actions.some(
          (action) =>
            action.action_kind === "cancel_child_work" &&
            action.state === "Applied",
        ),
      90_000,
    );
    expect(
      state.actions.some(
        (action) =>
          action.action_kind === "cancel_child_work" &&
          action.state === "Applied",
      ),
    ).toBe(true);
    expect(fixture.daemonErrors).toEqual([]);
  }, 150_000);
});
