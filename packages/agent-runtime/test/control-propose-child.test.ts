import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeControlToolRegistry } from "../src/control.js";
import { fixtureProviderTurnId } from "./fixtures/provider-turn.js";

const invocation = (argumentsJson: string): ToolInvocation => ({
  providerTurnId: fixtureProviderTurnId(),
  outputPosition: 0,
  callRef: "call_test",
  toolName: "propose_workspace",
  argumentsJson,
});

const stubHandler = {
  action: "ProposeChildWorkspace" as const,
  handle: () =>
    Effect.succeed({
      _tag: "Observation" as const,
      source: "Runtime" as const,
      observation: { text: "stub", truncated: false },
    }),
};

const fullProposal = {
  name: "data-pipeline",
  rationale: "independent long-lived responsibility",
  responsibilityDraft: {
    purpose: "own the nightly pipeline",
    ownedResponsibilities: ["pipeline"],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  resourceBoundaryDraft: {
    addresses: [{ _tag: "FileTree", path: "services/pipeline" }],
  },
  initialWork: {
    objective: "stabilize the nightly run",
    why: "flaky builds",
    constraints: [],
    completionExpectation: "5 green nights",
    verificationMission: {
      goal: "verify five consecutive successful nightly runs",
      criteria: [
        {
          criterionId: "green-runs",
          requirement: "five consecutive nightly runs are green",
          required: true,
        },
      ],
      riskRequirements: ["inspect the real scheduled-run output"],
    },
  },
};

describe("propose_workspace codec", () => {
  it("decodes a full proposal", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const decoded = await Effect.runPromise(
      registry.decode(invocation(JSON.stringify(fullProposal))),
    );
    expect(decoded.action._tag).toBe("ProposeChildWorkspace");
    if (decoded.action._tag !== "ProposeChildWorkspace") return;
    expect(decoded.action.proposal.name).toBe("data-pipeline");
    expect(decoded.action.proposal.initialWork?.objective).toBe(
      "stabilize the nightly run",
    );
    expect(decoded.action.proposal.initialWork?.verificationMission.goal).toBe(
      "verify five consecutive successful nightly runs",
    );
  });

  it("decodes a bounded ownership subregion for activation-time containment", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const delegated = {
      ...fullProposal,
      resourceOwnershipDelegation: {
        addresses: [{ _tag: "FileTree", path: "services/pipeline" }],
      },
    };
    const decoded = await Effect.runPromise(
      registry.decode(invocation(JSON.stringify(delegated))),
    );
    expect(decoded.action._tag).toBe("ProposeChildWorkspace");
    if (decoded.action._tag !== "ProposeChildWorkspace") return;
    expect(
      decoded.action.proposal.resourceOwnershipDelegation?.addresses,
    ).toEqual(delegated.resourceOwnershipDelegation.addresses);
  });

  it("rejects duplicate ownership delegation addresses", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const exit = await Effect.runPromise(
      Effect.exit(
        registry.decode(
          invocation(
            JSON.stringify({
              ...fullProposal,
              resourceOwnershipDelegation: {
                addresses: [
                  { _tag: "FileTree", path: "services/pipeline/child" },
                  { _tag: "FileTree", path: "services/pipeline/child" },
                ],
              },
            }),
          ),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("decodes a minimal proposal without initialWork", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const { initialWork: _omitted, ...minimal } = fullProposal;
    const decoded = await Effect.runPromise(
      registry.decode(invocation(JSON.stringify(minimal))),
    );
    expect(decoded.action._tag).toBe("ProposeChildWorkspace");
  });

  it("rejects a missing rationale", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const { rationale: _missing, ...rest } = fullProposal;
    const exit = await Effect.runPromise(
      Effect.exit(registry.decode(invocation(JSON.stringify(rest)))),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("rejects unknown top-level keys", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const exit = await Effect.runPromise(
      Effect.exit(
        registry.decode(
          invocation(JSON.stringify({ ...fullProposal, extra: 1 })),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("rejects an invalid resource address tag", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const exit = await Effect.runPromise(
      Effect.exit(
        registry.decode(
          invocation(
            JSON.stringify({
              ...fullProposal,
              resourceBoundaryDraft: {
                addresses: [{ _tag: "Database", path: "x" }],
              },
            }),
          ),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("rejects an initialWork without objective", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const exit = await Effect.runPromise(
      Effect.exit(
        registry.decode(
          invocation(
            JSON.stringify({
              ...fullProposal,
              initialWork: {
                why: "x",
                constraints: [],
                completionExpectation: "y",
              },
            }),
          ),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("rejects initialWork without an explicit verificationMission", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const { verificationMission: _missing, ...incompleteWork } =
      fullProposal.initialWork;
    const exit = await Effect.runPromise(
      Effect.exit(
        registry.decode(
          invocation(
            JSON.stringify({ ...fullProposal, initialWork: incompleteWork }),
          ),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("decodes responsibilityScope, formationDepthHint, and plannedSubdivisions", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const decoded = await Effect.runPromise(
      registry.decode(
        invocation(
          JSON.stringify({
            ...fullProposal,
            responsibilityScope: {
              allowedWriteGlobs: [
                " services/pipeline/** ",
                "tests/pipeline/**",
              ],
            },
            formationDepthHint: "Recursive",
            plannedSubdivisions: ["ingest", "transform", "load"],
          }),
        ),
      ),
    );
    expect(decoded.action._tag).toBe("ProposeChildWorkspace");
    if (decoded.action._tag !== "ProposeChildWorkspace") return;
    expect(decoded.action.proposal.responsibilityScope).toEqual({
      allowedWriteGlobs: ["services/pipeline/**", "tests/pipeline/**"],
    });
    expect(decoded.action.proposal.formationDepthHint).toBe("Recursive");
    expect(decoded.action.proposal.plannedSubdivisions).toEqual([
      "ingest",
      "transform",
      "load",
    ]);
  });

  it("rejects invalid responsibilityScope, formationDepthHint, or plannedSubdivisions", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const invalidCases = [
      { ...fullProposal, responsibilityScope: { allowedWriteGlobs: [] } },
      { ...fullProposal, responsibilityScope: { allowedWriteGlobs: ["  "] } },
      {
        ...fullProposal,
        responsibilityScope: { allowedWriteGlobs: ["src/**"], extra: true },
      },
      { ...fullProposal, formationDepthHint: "Deep" },
      {
        ...fullProposal,
        plannedSubdivisions: Array.from({ length: 9 }, (_, i) => `sub-${i}`),
      },
      { ...fullProposal, plannedSubdivisions: ["ok", ""] },
      { ...fullProposal, plannedSubdivisions: ["x".repeat(161)] },
    ];
    for (const candidate of invalidCases) {
      const exit = await Effect.runPromise(
        Effect.exit(registry.decode(invocation(JSON.stringify(candidate)))),
      );
      expect(exit._tag).toBe("Failure");
    }
  });

  it("decodes and deduplicates valid supersedesProposalIds while omitting empty arrays", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const decoded = await Effect.runPromise(
      registry.decode(
        invocation(
          JSON.stringify({
            ...fullProposal,
            supersedesProposalIds: [
              " fpr_018f2b3c-4d5e-7abc-8def-012345678a01 ",
              "fpr_018f2b3c-4d5e-7abc-8def-012345678a02",
              "fpr_018f2b3c-4d5e-7abc-8def-012345678a01",
            ],
          }),
        ),
      ),
    );
    expect(decoded.action._tag).toBe("ProposeChildWorkspace");
    if (decoded.action._tag !== "ProposeChildWorkspace") return;
    expect(decoded.action.proposal.supersedesProposalIds).toEqual([
      "fpr_018f2b3c-4d5e-7abc-8def-012345678a01",
      "fpr_018f2b3c-4d5e-7abc-8def-012345678a02",
    ]);

    const emptyDecoded = await Effect.runPromise(
      registry.decode(
        invocation(
          JSON.stringify({
            ...fullProposal,
            supersedesProposalIds: [],
          }),
        ),
      ),
    );
    expect(emptyDecoded.action._tag).toBe("ProposeChildWorkspace");
    if (emptyDecoded.action._tag !== "ProposeChildWorkspace") return;
    expect(emptyDecoded.action.proposal.supersedesProposalIds).toBeUndefined();
  });

  it("rejects invalid supersedesProposalIds entries or counts above 8", async () => {
    const registry = makeControlToolRegistry([stubHandler]);
    const invalidCases = [
      { ...fullProposal, supersedesProposalIds: "fpr_single" },
      { ...fullProposal, supersedesProposalIds: ["ws_not_a_proposal"] },
      { ...fullProposal, supersedesProposalIds: ["fpr_"] },
      { ...fullProposal, supersedesProposalIds: ["   "] },
      { ...fullProposal, supersedesProposalIds: [`fpr_${"a".repeat(125)}`] },
      {
        ...fullProposal,
        supersedesProposalIds: Array.from(
          { length: 9 },
          (_, i) => `fpr_018f2b3c-4d5e-7abc-8def-012345678a0${i}`,
        ),
      },
    ];
    for (const candidate of invalidCases) {
      const exit = await Effect.runPromise(
        Effect.exit(registry.decode(invocation(JSON.stringify(candidate)))),
      );
      expect(exit._tag).toBe("Failure");
    }
  });
});
