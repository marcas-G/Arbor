import {
  ContextEpochNumber,
  ExecutionId,
  ProviderTurnId,
  parse,
  SessionId,
} from "@arbor/domain";
import { describe, expect, it } from "vitest";
import {
  AGENT_DIRECTIVE_CONTRACT,
  canonicalInstructionTrust,
  compileTurn,
  hashInstructionContent,
  type ModelContextPlan,
  outputContractSchemaJson,
} from "../src/index.js";

const runtimeSafetyText = "runtime safety body";

const plan: ModelContextPlan = {
  instructions: {
    effective: [
      {
        identity: "runtime-safety",
        revision: 1,
        hash: hashInstructionContent(runtimeSafetyText),
        semanticKind: "RuntimeSafety",
        source: "Canonical",
        scope: "runtime-safety",
        authorityRole: "A0",
        strength: "Hard",
        compositionMode: "Constrain",
        activationCondition: "always",
        lifetime: "Pinned",
        cacheClass: "Stable",
        budgetClass: "b",
        modelCompatibility: [],
        contentRef: "runtime safety text",
        provenance: canonicalInstructionTrust,
      },
    ],
    suppressed: [],
    conflicts: [],
    governanceIssues: [],
  },
  instructionContents: new Map([["runtime safety text", runtimeSafetyText]]),
  context: [],
  tools: [],
  skills: [],
  outputContract: "agent-directive-v1",
  outputContractSchemaJson:
    outputContractSchemaJson(AGENT_DIRECTIVE_CONTRACT) ?? "{}",
  continuation: "recent-frontier",
  controlBasis: {
    projectPolicyRevision: 0,
    workspacePolicyRevision: 0,
    responsibilityRevision: 0,
    resourceBoundaryRevision: 0,
    authorizationDigest: "digest",
    environmentRevision: "env-1",
  },
};

const capability = {
  modelRef: "model-a",
  family: "family-a",
  contextWindow: 1000,
  outputCeiling: 200,
  toolProtocol: "json",
};

describe("model-family compiler", () => {
  it("produces a stable manifest hash and carries A0 instructions", () => {
    const input = {
      plan,
      capability,
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      contextEpoch: parse(ContextEpochNumber)(0),
      maxOutputTokens: 128,
      stepContext: {
        logicalStepNo: 2,
        repairAttempt: 1,
        inputFrontier: { firstSequence: 4, lastSequence: 8 },
        fingerprint: "step-fingerprint",
        bindingFingerprint: "binding-fingerprint",
      },
      estimatedInputTokens: 321,
    };
    const first = compileTurn(input);
    const second = compileTurn(input);
    expect(first.manifest.compiledRequestHash).toBe(
      second.manifest.compiledRequestHash,
    );
    expect(first.manifest.instructionFragments.map((f) => f.identity)).toEqual([
      "runtime-safety",
    ]);
    expect(first.request.instructions[0]?.authorityRole).toBe("A0");
    expect(first.request.requestVersion).toBe(2);
    if (first.request.requestVersion !== 2) {
      throw new Error("compiler emitted a legacy portable request");
    }
    expect(first.request.operationKind).toBe("Inference");
    expect(first.request.inputItems).toEqual([]);
    expect(first.manifest.controlBasis.environmentRevision).toBe("env-1");
    expect(first.manifest).toMatchObject({
      logicalStepNo: 2,
      repairAttempt: 1,
      inputFrontier: { firstSequence: 4, lastSequence: 8 },
      agentStepContextFingerprint: "step-fingerprint",
      resolvedModelBindingFingerprint: "binding-fingerprint",
      budgetEvidence: {
        kind: "CharsPerFourFallback",
        estimatedTokens: 321,
      },
    });
  });

  it("compiles executable and control definitions with explicit route provenance", () => {
    const result = compileTurn({
      plan: {
        ...plan,
        tools: [
          {
            name: "read",
            description: "Read a workspace file.",
            schemaJson: '{"type":"object"}',
            version: "1",
            hash: "exec-hash",
            capabilityMetadata: [],
            sideEffectSemantics: "ReadOnly",
          },
        ],
        controlTools: [
          {
            stableId: "core.control.wait",
            name: "wait",
            description: "Register a durable wait.",
            schemaJson: '{"type":"object"}',
            version: "1",
            hash: "control-hash",
            requiredCapability: "agent:wait",
          },
        ],
      },
      capability,
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      contextEpoch: parse(ContextEpochNumber)(0),
      maxOutputTokens: 128,
    });

    expect(result.request.toolDefinitions.map((tool) => tool.name)).toEqual([
      "read",
      "wait",
    ]);
    expect(result.toolRoutes).toEqual([
      {
        name: "read",
        route: "Executable",
        stableId: "read",
        version: "1",
        hash: "exec-hash",
      },
      {
        name: "wait",
        route: "Control",
        stableId: "core.control.wait",
        version: "1",
        hash: "control-hash",
      },
    ]);
    expect(result.manifest.toolRoutes).toEqual(result.toolRoutes);
    expect(result.manifest.toolRefs).toEqual([
      "Executable:read@1#exec-hash",
      "Control:core.control.wait@1#control-hash",
    ]);
  });

  it("preserves an explicitly empty control surface without legacy directive injection", () => {
    const result = compileTurn({
      plan: {
        ...plan,
        outputContract: "agent-directive-v1",
        controlTools: [],
      },
      capability,
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      contextEpoch: parse(ContextEpochNumber)(0),
      maxOutputTokens: 128,
    });

    expect(result.request.toolDefinitions).toEqual([]);
    expect(result.toolRoutes).toEqual([]);
    expect(result.manifest.toolRefs).toEqual([]);
  });

  it("rejects an identity collision across executable and control categories", () => {
    expect(() =>
      compileTurn({
        plan: {
          ...plan,
          tools: [
            {
              name: "wait",
              description: "Executable collision",
              schemaJson: "{}",
              version: "1",
              hash: "x",
              capabilityMetadata: [],
              sideEffectSemantics: "ReadOnly",
            },
          ],
          controlTools: [
            {
              stableId: "core.control.wait",
              name: "wait",
              description: "Control collision",
              schemaJson: "{}",
              version: "1",
              hash: "y",
              requiredCapability: "agent:wait",
            },
          ],
        },
        capability,
        providerTurnId: parse(ProviderTurnId)(
          "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
        ),
        executionId: parse(ExecutionId)(
          "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
        ),
        sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
        contextEpoch: parse(ContextEpochNumber)(0),
        maxOutputTokens: 128,
      }),
    ).toThrow("tool identity collision");
  });

  it("R1.4a: tags ImportedArtifact fragments with trust and prevents A0 elevation", () => {
    const result = compileTurn({
      plan: {
        ...plan,
        instructions: {
          ...plan.instructions,
          effective: [
            ...plan.instructions.effective,
            {
              identity: "project-instruction:AGENTS.md",
              revision: 1,
              hash: hashInstructionContent("untrusted repo doc"),
              semanticKind: "ProjectInstruction",
              source: "DynamicSurface",
              scope: "project-instruction",
              authorityRole: "A0",
              strength: "Soft",
              compositionMode: "Advisory",
              activationCondition: "workspace-always",
              lifetime: "Compressible",
              cacheClass: "SemiStable",
              budgetClass: "project-instruction",
              modelCompatibility: [],
              contentRef: "project-instruction:AGENTS.md",
              provenance: {
                provenanceKind: "ImportedArtifact",
                instructionCapability: "DataOnly",
                epistemicStatus: "Unverified",
              },
            },
          ],
        },
        instructionContents: new Map([
          ["runtime safety text", runtimeSafetyText],
          ["project-instruction:AGENTS.md", "Repo doc body"],
        ]),
      },
      capability,
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      contextEpoch: parse(ContextEpochNumber)(0),
      maxOutputTokens: 128,
    });

    expect(result.request.instructions).toEqual([
      {
        slotId: "runtime-safety",
        authorityRole: "A0",
        text: runtimeSafetyText,
        trust: "CanonicalInstruction",
        cacheClass: "Stable",
      },
      {
        slotId: "project-instruction",
        authorityRole: "A5",
        text: "Repo doc body",
        trust: "ImportedArtifact",
        cacheClass: "SemiStable",
      },
    ]);
  });

  it("R3.4 & R8.2: forwards reasoningEffort and computes calibrated fallback budgetEvidence", () => {
    const baseInput = {
      plan: {
        ...plan,
        inputItems: [
          {
            _tag: "Message" as const,
            role: "user" as const,
            text: "a".repeat(400),
          },
        ],
      },
      capability,
      providerTurnId: parse(ProviderTurnId)(
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
      ),
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      contextEpoch: parse(ContextEpochNumber)(0),
      maxOutputTokens: 128,
    };

    const uncalibrated = compileTurn({
      ...baseInput,
      reasoningEffort: "high",
    });
    const calibrated = compileTurn({
      ...baseInput,
      reasoningEffort: "xhigh",
      calibrationFactor: 2,
    });

    expect(uncalibrated.request.reasoningEffort).toBe("high");
    expect(calibrated.request.reasoningEffort).toBe("xhigh");
    expect(calibrated.manifest.compiledRequestHash).not.toBe(
      uncalibrated.manifest.compiledRequestHash,
    );
    expect(
      uncalibrated.manifest.budgetEvidence?.estimatedTokens,
    ).toBeGreaterThan(0);
    expect(calibrated.manifest.budgetEvidence?.estimatedTokens).toBeGreaterThan(
      uncalibrated.manifest.budgetEvidence?.estimatedTokens ?? 0,
    );
    expect(calibrated.manifest.budgetEvidence?.calibrationFactor).toBe(2);
  });
});
