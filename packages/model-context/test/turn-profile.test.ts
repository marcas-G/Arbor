import type { Execution } from "@arbor/domain";
import {
  ExecutionId,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { makeTurnProfileResolver } from "../src/turn-profile.js";

const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const base: Omit<Execution, "binding"> = {
  executionId: parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  projectId: parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  workspaceId,
  sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  admittedAt: "t",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
};

const resolver = makeTurnProfileResolver({
  toolCatalog: {
    visibleRefs: () =>
      Effect.succeed([{ name: "read", version: "1", hash: "read-hash" }]),
    resolveForModel: () =>
      Effect.succeed({
        name: "read",
        description: "read",
        schemaJson: "{}",
        version: "1",
        hash: "read-hash",
        capabilityMetadata: [],
        sideEffectSemantics: "ReadOnly",
      }),
  },
  controlCatalog: {
    visibleDefinitions: () =>
      Effect.succeed([
        {
          stableId: "core.control.claim-completion",
          name: "claim_completion",
          description: "claim",
          schemaJson: "{}",
          version: "1",
          hash: "claim-hash",
          requiredCapability: "agent:claim-completion",
        },
        {
          stableId: "core.control.send-message",
          name: "send_message",
          description: "send",
          schemaJson: "{}",
          version: "1",
          hash: "send-hash",
          requiredCapability: "agent:communicate",
        },
        {
          stableId: "core.control.assign-work",
          name: "assign_work",
          description: "assign work",
          schemaJson: "{}",
          version: "1",
          hash: "assign-hash",
          requiredCapability: "agent:assign-work",
        },
        {
          stableId: "core.control.list-workspaces",
          name: "list_workspaces",
          description: "list workspaces",
          schemaJson: "{}",
          version: "1",
          hash: "list-workspaces-hash",
          requiredCapability: "agent:inspect-workspaces",
        },
        {
          stableId: "core.control.read-workspace",
          name: "read_workspace",
          description: "read workspace",
          schemaJson: "{}",
          version: "1",
          hash: "read-workspace-hash",
          requiredCapability: "agent:inspect-workspaces",
        },
        {
          stableId: "core.control.allocate-workspace-sandbox",
          name: "allocate_workspace_sandbox",
          description: "allocate within Parent authorization",
          schemaJson: "{}",
          version: "1",
          hash: "allocate-workspace-sandbox-hash",
          requiredCapability: "agent:allocate-workspace-sandbox",
        },
        {
          stableId: "core.control.accept-result",
          name: "accept_result",
          description: "accept child result",
          schemaJson: "{}",
          version: "1",
          hash: "accept-result-hash",
          requiredCapability: "agent:accept-result",
        },
        {
          stableId: "core.control.select-current-work",
          name: "select_current_work",
          description: "select work",
          schemaJson: "{}",
          version: "1",
          hash: "select-hash",
          requiredCapability: "agent:select-work",
        },
        {
          stableId: "core.control.update-plan",
          name: "update_plan",
          description: "update plan",
          schemaJson: "{}",
          version: "1",
          hash: "plan-hash",
          requiredCapability: "agent:plan",
        },
        {
          stableId: "core.control.record-verification-evidence",
          name: "record_verification_evidence",
          description: "record evidence",
          schemaJson: "{}",
          version: "1",
          hash: "record-hash",
          requiredCapability: "agent:verify",
        },
        {
          stableId: "core.control.conclude-verification",
          name: "conclude_verification",
          description: "conclude",
          schemaJson: "{}",
          version: "1",
          hash: "conclude-hash",
          requiredCapability: "agent:verify",
        },
        {
          stableId: "core.control.propose-workspace",
          name: "propose_workspace",
          description: "propose a governed child workspace",
          schemaJson: "{}",
          version: "2",
          hash: "propose-hash",
          requiredCapability: "agent:formation",
        },
        {
          stableId: "core.control.guide-child",
          name: "guide_child",
          description: "guide or unblock direct child",
          schemaJson: "{}",
          version: "1",
          hash: "guide-hash",
          requiredCapability: "agent:steer-child",
        },
        {
          stableId: "core.control.review-delivery",
          name: "review_delivery",
          description: "review child PASS delivery",
          schemaJson: "{}",
          version: "1",
          hash: "review-hash",
          requiredCapability: "agent:accept-result",
        },
        {
          stableId: "core.control.cancel-child-work",
          name: "cancel_child_work",
          description: "cancel child work",
          schemaJson: "{}",
          version: "1",
          hash: "cancel-child-hash",
          requiredCapability: "agent:cancel-child-work",
        },
        {
          stableId: "core.control.escalate",
          name: "escalate",
          description: "escalate to parent",
          schemaJson: "{}",
          version: "1",
          hash: "escalate-hash",
          requiredCapability: "agent:communicate",
        },
      ]),
  },
  verificationForExecution: (executionId) =>
    Effect.succeed(
      String(executionId).endsWith("a2")
        ? Option.some({} as import("@arbor/domain").Verification)
        : Option.none(),
    ),
});

describe("TurnProfileResolver", () => {
  it.effect(
    "gives Root Conversation a pure Planner surface (no raw executable tools) and placement, authorization, work-initiation, and child-only escalate controls (V3-D1 / BE-P1-10)",
    () =>
      Effect.gen(function* () {
        const rootProfile = yield* resolver.resolve({
          conversation: true,
          isRootWorkspace: true,
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              focus: { _tag: "Coordination" },
            },
          },
        });
        expect(rootProfile).toMatchObject({
          purpose: "RootConversation",
          outputContractRef: "tool-invocation-v1",
          fingerprint: expect.stringMatching(/^tpf_/),
        });
        expect(rootProfile.executableTools).toEqual([]);
        expect(rootProfile.controlTools.map((tool) => tool.name)).toEqual([
          "assign_work",
          "list_workspaces",
          "read_workspace",
          "allocate_workspace_sandbox",
          "propose_workspace",
          "guide_child",
          "review_delivery",
          "cancel_child_work",
        ]);

        const childProfile = yield* resolver.resolve({
          conversation: true,
          isRootWorkspace: false,
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              focus: { _tag: "Coordination" },
            },
          },
        });
        expect(childProfile.controlTools.map((tool) => tool.name)).toEqual([
          "assign_work",
          "list_workspaces",
          "read_workspace",
          "allocate_workspace_sandbox",
          "propose_workspace",
          "guide_child",
          "review_delivery",
          "cancel_child_work",
          "escalate",
        ]);
      }),
  );

  it.effect(
    "materializes Work tools and applicable controls deterministically",
    () =>
      Effect.gen(function* () {
        const execution: Execution = {
          ...base,
          binding: {
            _tag: "WorkspaceExecution",
            workspaceId,
            episode: {
              _tag: "WorkEpisode",
              workId: parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1"),
              targetWorkRevision: 0 as never,
            },
          },
        };
        const first = yield* resolver.resolve({
          execution,
          conversation: false,
        });
        const second = yield* resolver.resolve({
          execution,
          conversation: false,
        });
        expect(first).toEqual(second);
        expect(first.executableTools).toEqual([]);
        expect(first.controlTools.map((tool) => tool.name)).toEqual([
          "claim_completion",
          "assign_work",
          "list_workspaces",
          "read_workspace",
          "allocate_workspace_sandbox",
          "update_plan",
          "propose_workspace",
          "guide_child",
          "review_delivery",
          "cancel_child_work",
          "escalate",
        ]);
      }),
  );

  it.effect(
    "gives Decision and Inbox episodes disjoint minimal control surfaces",
    () =>
      Effect.gen(function* () {
        const decision = yield* resolver.resolve({
          conversation: false,
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              episode: {
                _tag: "DecisionEpisode",
                decisionId: "dec_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
                decisionKind: "SelectCurrentWork",
                requestRevision: 0,
              },
            },
          },
        });
        expect(decision.executableTools).toEqual([]);
        expect(decision.controlTools.map((tool) => tool.name)).toEqual([
          "select_current_work",
        ]);

        const inbox = yield* resolver.resolve({
          conversation: false,
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              episode: {
                _tag: "InboxEpisode",
                entryKey: "msg:test",
                inputKind: "Message",
              },
            },
          },
        });
        expect(inbox.controlTools.map((tool) => tool.name)).toEqual([
          "assign_work",
          "list_workspaces",
          "read_workspace",
          "allocate_workspace_sandbox",
          "guide_child",
          "review_delivery",
          "cancel_child_work",
          "escalate",
        ]);
      }),
  );

  it.effect(
    "gives ReadOnlySubagent strictly read-only tools and no Work/spawn control tools",
    () =>
      Effect.gen(function* () {
        const profile = yield* resolver.resolve({
          conversation: false,
          execution: {
            ...base,
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: base.executionId,
              mission: "bounded review",
            },
          },
        });
        expect(profile.contextPolicyRef).toBe("readonly-subagent-context-v1");
        expect(profile.executableTools.map((tool) => tool.name)).toEqual([
          "read",
        ]);
        expect(profile.controlTools).toEqual([]);
      }),
  );

  it.effect(
    "recognizes a durably bound verifier and exposes only verification tools",
    () =>
      Effect.gen(function* () {
        const profile = yield* resolver.resolve({
          conversation: false,
          execution: {
            ...base,
            executionId: parse(ExecutionId)(
              "exe_018f2b3c-4d5e-7abc-8def-0123456789a2",
            ),
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: base.executionId,
              mission: "verify the bound work",
            },
          },
        });
        expect(profile.purpose).toBe("Verifier");
        expect(profile.executableTools.map((tool) => tool.name)).toEqual([
          "read",
        ]);
        expect(profile.controlTools.map((tool) => tool.name)).toEqual([
          "record_verification_evidence",
          "conclude_verification",
        ]);
      }),
  );

  it.effect(
    "strictly locks Verifier to read-only tools plus shell@3 and strips all source-write tools (BE-P0-13)",
    () =>
      Effect.gen(function* () {
        const allTools = [
          {
            name: "read",
            version: "2",
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "list",
            version: "2",
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "glob",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "grep",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "fetch",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "websearch",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "shell",
            version: "3",
            sideEffectSemantics: "Reconcilable" as const,
          },
          {
            name: "write",
            version: "1",
            sideEffectSemantics: "Idempotent" as const,
          },
          {
            name: "edit",
            version: "1",
            sideEffectSemantics: "Idempotent" as const,
          },
          {
            name: "multi_edit",
            version: "1",
            sideEffectSemantics: "Idempotent" as const,
          },
          {
            name: "patch",
            version: "2",
            sideEffectSemantics: "Idempotent" as const,
          },
          {
            name: "delete",
            version: "1",
            sideEffectSemantics: "Idempotent" as const,
          },
          {
            name: "move",
            version: "1",
            sideEffectSemantics: "Idempotent" as const,
          },
        ];
        const fullResolver = makeTurnProfileResolver({
          toolCatalog: {
            visibleRefs: () =>
              Effect.succeed(
                allTools.map((t) => ({
                  name: t.name,
                  version: t.version,
                  hash: `${t.name}-hash`,
                })),
              ),
            resolveForModel: (ref) => {
              const found = allTools.find((t) => t.name === ref.name);
              return Effect.succeed({
                name: ref.name,
                description: ref.name,
                schemaJson: "{}",
                version: ref.version,
                hash: ref.hash,
                capabilityMetadata: [],
                sideEffectSemantics:
                  found?.sideEffectSemantics ?? "Reconcilable",
              });
            },
          },
          verificationForExecution: () =>
            Effect.succeed(
              Option.some({} as import("@arbor/domain").Verification),
            ),
        });
        const profile = yield* fullResolver.resolve({
          conversation: false,
          networkEnabled: false,
          execution: {
            ...base,
            executionId: parse(ExecutionId)(
              "exe_018f2b3c-4d5e-7abc-8def-0123456789a2",
            ),
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: base.executionId,
              mission: "verify the bound work",
            },
          },
        });
        expect(profile.purpose).toBe("Verifier");
        expect(profile.executableTools.map((t) => t.name)).toEqual([
          "read",
          "list",
          "glob",
          "grep",
          "shell",
        ]);
        const onlineProfile = yield* fullResolver.resolve({
          conversation: false,
          networkEnabled: true,
          execution: {
            ...base,
            executionId: parse(ExecutionId)(
              "exe_018f2b3c-4d5e-7abc-8def-0123456789a2",
            ),
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: base.executionId,
              mission: "verify the bound work",
            },
          },
        });
        expect(onlineProfile.executableTools.map((t) => t.name)).toEqual([
          "read",
          "list",
          "glob",
          "grep",
          "fetch",
          "websearch",
          "shell",
        ]);
        for (const forbidden of [
          "write",
          "edit",
          "multi_edit",
          "patch",
          "delete",
          "move",
        ]) {
          expect(profile.executableTools.map((t) => t.name)).not.toContain(
            forbidden,
          );
          expect(
            onlineProfile.executableTools.map((t) => t.name),
          ).not.toContain(forbidden);
        }
      }),
  );

  it.effect(
    "keeps RootConversation strictly Planner-only (zero raw executable tools across Ask/Bypass/Plan) and keeps WorkspaceInput read/list only",
    () =>
      Effect.gen(function* () {
        const allTools = [
          {
            name: "read",
            version: "2",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"] as const,
          },
          {
            name: "list",
            version: "2",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"] as const,
          },
          {
            name: "glob",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"] as const,
          },
          {
            name: "grep",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"] as const,
          },
          {
            name: "fetch",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["net:read"] as const,
          },
          {
            name: "websearch",
            version: "1",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["net:read"] as const,
          },
          {
            name: "shell",
            version: "3",
            sideEffectSemantics: "Reconcilable" as const,
            capabilityMetadata: ["shell:exec"] as const,
          },
          {
            name: "write",
            version: "1",
            sideEffectSemantics: "Idempotent" as const,
            capabilityMetadata: ["fs:write"] as const,
          },
        ];
        const fullResolver = makeTurnProfileResolver({
          toolCatalog: {
            visibleRefs: () =>
              Effect.succeed(
                allTools.map((t) => ({
                  name: t.name,
                  version: t.version,
                  hash: `${t.name}-hash`,
                })),
              ),
            resolveForModel: (ref) => {
              const found = allTools.find((t) => t.name === ref.name);
              return Effect.succeed({
                name: ref.name,
                description: ref.name,
                schemaJson: "{}",
                version: ref.version,
                hash: ref.hash,
                capabilityMetadata: [...(found?.capabilityMetadata ?? [])],
                sideEffectSemantics:
                  found?.sideEffectSemantics ?? "Reconcilable",
              });
            },
          },
        });
        const convOffline = yield* fullResolver.resolve({
          conversation: true,
          networkEnabled: false,
          permissionMode: "Ask",
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              focus: { _tag: "Coordination" },
            },
          },
        });
        expect(convOffline.executableTools).toEqual([]);
        const convOnline = yield* fullResolver.resolve({
          conversation: true,
          networkEnabled: true,
          permissionMode: "Bypass",
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              focus: { _tag: "Coordination" },
            },
          },
        });
        expect(convOnline.executableTools).toEqual([]);
        const convPlan = yield* fullResolver.resolve({
          conversation: true,
          networkEnabled: false,
          permissionMode: "Plan",
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              focus: { _tag: "Coordination" },
            },
          },
        });
        expect(convPlan.executableTools).toEqual([]);
        const inbox = yield* fullResolver.resolve({
          conversation: false,
          networkEnabled: true,
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              episode: {
                _tag: "InboxEpisode",
                entryKey: "msg:test",
                inputKind: "Message",
              },
            },
          },
        });
        expect(inbox.executableTools.map((t) => t.name)).toEqual([
          "read",
          "list",
        ]);
      }),
  );

  it.effect(
    "hides propose_workspace at max workspace depth and exposes it below max depth",
    () =>
      Effect.gen(function* () {
        const workExecution: Execution = {
          ...base,
          binding: {
            _tag: "WorkspaceExecution",
            workspaceId,
            episode: {
              _tag: "WorkEpisode",
              workId: parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a9"),
              targetWorkRevision: 0 as never,
            },
          },
        };
        const belowMax = yield* resolver.resolve({
          execution: workExecution,
          conversation: false,
          isRootWorkspace: false,
          workspaceDepth: 3,
          maxWorkspaceDepth: 4,
        });
        expect(belowMax.controlTools.map((tool) => tool.name)).toContain(
          "propose_workspace",
        );

        const atMaxWork = yield* resolver.resolve({
          execution: workExecution,
          conversation: false,
          isRootWorkspace: false,
          workspaceDepth: 4,
          maxWorkspaceDepth: 4,
        });
        expect(atMaxWork.controlTools.map((tool) => tool.name)).not.toContain(
          "propose_workspace",
        );
        expect(atMaxWork.fingerprint).not.toBe(belowMax.fingerprint);

        const atMaxConv = yield* resolver.resolve({
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              focus: { _tag: "Coordination" },
            },
          },
          conversation: true,
          isRootWorkspace: false,
          workspaceDepth: 4,
          maxWorkspaceDepth: 4,
        });
        expect(atMaxConv.controlTools.map((tool) => tool.name)).not.toContain(
          "propose_workspace",
        );
      }),
  );
});
