import {
  ContextEpochNumber,
  type Execution,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import type { ProjectInstructionDocument } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  compileProjectInstructionFragments,
  compileTurn,
  GENERIC_COGNITION_PROGRAM,
  hashInstructionContent,
  type InstructionFragment,
  makeTurnProfileResolver,
  resolveInstructions,
} from "../src/index.js";

const makeFrag = (
  identity: string,
  authorityRole: InstructionFragment["authorityRole"],
  cacheClass: InstructionFragment["cacheClass"],
): InstructionFragment => ({
  identity,
  revision: 1,
  hash: hashInstructionContent(identity),
  semanticKind: "TestRule",
  source: "Canonical",
  scope: "test-scope",
  authorityRole,
  strength: "Soft",
  compositionMode: "Extend",
  activationCondition: "always",
  lifetime: cacheClass === "TurnDynamic" ? "Evictable" : "Protected",
  cacheClass,
  budgetClass: "protocol",
  modelCompatibility: [],
  contentRef: `ref:${identity}`,
  provenance: {
    provenanceKind: "CanonicalInternal",
    instructionCapability: "CanonicalInstruction",
    epistemicStatus: "Established",
  },
});

describe("Wave 5A — cacheClass ordering, promptCacheKey & profile pruning", () => {
  it("orders Stable < SemiStable < TurnDynamic before authorityRole and preserves cacheClass + promptCacheKey in compileTurn", () => {
    const dynamicA1 = makeFrag("dyn-a1", "A1", "TurnDynamic");
    const semiA4 = makeFrag("semi-a4", "A4", "SemiStable");
    const stableA4 = makeFrag("stable-a4", "A4", "Stable");

    const resolved = resolveInstructions({
      fragments: [dynamicA1, semiA4, stableA4],
      slots: GENERIC_COGNITION_PROGRAM.slots,
    });
    expect(resolved.effective.map((f) => f.identity)).toEqual([
      "stable-a4",
      "semi-a4",
      "dyn-a1",
    ]);

    const compiled = compileTurn({
      plan: {
        instructions: resolved,
        instructionContents: new Map([
          ["ref:stable-a4", "Stable rule"],
          ["ref:semi-a4", "Semi rule"],
          ["ref:dyn-a1", "Dynamic rule"],
        ]),
        context: [],
        tools: [],
        skills: [],
        outputContract: "tool-invocation-v1",
        continuation: "recent-frontier",
        controlBasis: {
          projectPolicyRevision: 0,
          workspacePolicyRevision: 0,
          responsibilityRevision: 0,
          resourceBoundaryRevision: 0,
          authorizationDigest: "digest",
          environmentRevision: "env-1",
        },
      },
      capability: {
        modelRef: "claude-sonnet-4",
        family: "anthropic",
        contextWindow: 100_000,
        outputCeiling: 4096,
        toolProtocol: "json",
      },
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-01234567895a",
      ),
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-01234567895a",
      ),
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-01234567895a"),
      contextEpoch: parse(ContextEpochNumber)(2),
      maxOutputTokens: 2048,
    });

    expect(compiled.request.requestVersion).toBe(2);
    if (compiled.request.requestVersion !== 2) return;
    expect(compiled.request.promptCacheKey).toBe(
      "arbor:ses_018f2b3c-4d5e-7abc-8def-01234567895a:e2",
    );
    expect(compiled.request.instructions.map((i) => i.cacheClass)).toEqual([
      "Stable",
      "SemiStable",
      "TurnDynamic",
    ]);
  });

  it("tags path-scoped .arbor/rules as TurnDynamic while keeping global docs SemiStable", () => {
    const docs: ReadonlyArray<ProjectInstructionDocument> = [
      {
        identity: "project-instruction:AGENTS.md",
        relativePath: "AGENTS.md",
        sourceKind: "AgentsMd",
        content: "Always check types.",
        sha256: "h1",
        truncated: false,
      },
      {
        identity: "project-instruction:.arbor/rules/ui.md",
        relativePath: ".arbor/rules/ui.md",
        sourceKind: "ScopedRule",
        paths: ["apps/web/**"],
        content: "Use Tailwind tokens.",
        sha256: "h2",
        truncated: false,
      },
    ];
    const compiled = compileProjectInstructionFragments(docs, [
      "apps/web/src/App.tsx",
    ]);
    expect(compiled.fragments.map((f) => [f.identity, f.cacheClass])).toEqual([
      ["project-instruction:AGENTS.md", "SemiStable"],
      ["project-instruction:.arbor/rules/ui.md", "TurnDynamic"],
    ]);
  });

  it("prunes escalate on Root and child-management controls when hasActiveChildren=false, and unlocks network in RootConversation", async () => {
    const workspaceId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-01234567895b",
    );
    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-01234567895b",
    );
    const execution: Execution = {
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-01234567895b",
      ),
      projectId,
      workspaceId,
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-01234567895b"),
      admittedAt: "t",
      stopRequestedAt: null,
      state: { status: "Active", settlement: null },
      binding: workspaceEpisodeExecution(workspaceId, {
        _tag: "WorkEpisode",
        workId: parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-01234567895b"),
        targetWorkRevision: 1 as never,
      }),
    };
    const resolver = makeTurnProfileResolver({
      toolCatalog: {
        visibleRefs: () =>
          Effect.succeed([
            { name: "read", version: "1", hash: "r" },
            { name: "fetch", version: "1", hash: "f" },
            { name: "websearch", version: "1", hash: "w" },
          ]),
        resolveForModel: (ref) =>
          Effect.succeed({
            name: ref.name,
            description: ref.name,
            schemaJson: "{}",
            version: ref.version,
            hash: ref.hash,
            capabilityMetadata: [],
            sideEffectSemantics: "ReadOnly",
          }),
      },
      controlCatalog: {
        visibleDefinitions: () =>
          Effect.succeed(
            [
              "core.control.claim-completion",
              "core.control.escalate",
              "core.control.guide-child",
              "core.control.review-delivery",
              "core.control.cancel-child-work",
              "core.control.allocate-workspace-sandbox",
              "core.control.assign-work",
            ].map((stableId) => ({
              stableId,
              name: (stableId.split(".").pop() ?? stableId).replaceAll(
                "-",
                "_",
              ),
              description: stableId,
              schemaJson: "{}",
              version: "1",
              hash: stableId,
              requiredCapability: "agent:test",
            })),
          ),
      },
    });

    const prunedWork = await Effect.runPromise(
      resolver.resolve({
        execution,
        conversation: false,
        isRootWorkspace: true,
        hasActiveChildren: false,
      }),
    );
    expect(prunedWork.controlTools.map((c) => c.name)).toEqual([
      "claim_completion",
      "assign_work",
    ]);

    const convNet = await Effect.runPromise(
      resolver.resolve({
        execution,
        conversation: true,
        networkEnabled: true,
        isRootWorkspace: true,
        hasActiveChildren: true,
      }),
    );
    expect(convNet.executableTools.map((t) => t.name)).toEqual([
      "read",
      "fetch",
      "websearch",
    ]);
    expect(convNet.controlTools.map((c) => c.name)).toContain(
      "review_delivery",
    );
  });
});
