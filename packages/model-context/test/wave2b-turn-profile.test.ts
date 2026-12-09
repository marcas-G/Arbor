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
import { Effect } from "effect";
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

describe("Wave 2B TurnProfileResolver", () => {
  it.effect(
    "materializes ReadOnlySubagent, spawn_agent, and Plan-mode tool filtering",
    () =>
      Effect.gen(function* () {
        const allTools = [
          {
            name: "read",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "list",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "glob",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "grep",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "load_skill",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "read_artifact",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "code_intelligence",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "memory_read",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["fs:read"],
          },
          {
            name: "memory_write",
            sideEffectSemantics: "Idempotent" as const,
            capabilityMetadata: ["fs:write"],
          },
          {
            name: "fetch",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["net:read"],
          },
          {
            name: "websearch",
            sideEffectSemantics: "ReadOnly" as const,
            capabilityMetadata: ["net:read"],
          },
          {
            name: "write",
            sideEffectSemantics: "Idempotent" as const,
            capabilityMetadata: ["fs:write"],
          },
          {
            name: "shell",
            sideEffectSemantics: "Reconcilable" as const,
            capabilityMetadata: ["shell:exec"],
          },
        ];
        const controls = [
          {
            stableId: "core.control.spawn-agent",
            name: "spawn_agent",
            requiredCapability: "agent:delegate",
          },
          {
            stableId: "core.control.update-plan",
            name: "update_plan",
            requiredCapability: "agent:plan",
          },
          {
            stableId: "core.control.ask-question",
            name: "ask_question",
            requiredCapability: "agent:communicate",
          },
          {
            stableId: "core.control.wait",
            name: "wait",
            requiredCapability: "agent:wait",
          },
          {
            stableId: "core.control.claim-completion",
            name: "claim_completion",
            requiredCapability: "agent:claim-completion",
          },
          {
            stableId: "core.control.assign-work",
            name: "assign_work",
            requiredCapability: "agent:assign-work",
          },
          {
            stableId: "core.control.propose-workspace",
            name: "propose_workspace",
            requiredCapability: "agent:formation",
          },
        ];
        const wave2bResolver = makeTurnProfileResolver({
          toolCatalog: {
            visibleRefs: () =>
              Effect.succeed(
                allTools.map((t) => ({
                  name: t.name,
                  version: "1",
                  hash: `${t.name}-h`,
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
                capabilityMetadata: found?.capabilityMetadata ?? [],
                sideEffectSemantics: found?.sideEffectSemantics ?? "ReadOnly",
              });
            },
          },
          controlCatalog: {
            visibleDefinitions: () =>
              Effect.succeed(
                controls.map((c) => ({
                  stableId: c.stableId,
                  name: c.name,
                  description: c.name,
                  schemaJson: "{}",
                  version: "1",
                  hash: `${c.name}-h`,
                  requiredCapability: c.requiredCapability,
                })),
              ),
          },
        });
        const subagentProfile = yield* wave2bResolver.resolve({
          conversation: false,
          execution: {
            ...base,
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: base.executionId,
              mission: "inspect codebase",
            },
          },
        });
        expect(subagentProfile.executableTools.map((t) => t.name)).toEqual([
          "read",
          "list",
          "glob",
          "grep",
          "load_skill",
          "read_artifact",
          "code_intelligence",
          "memory_read",
        ]);
        expect(subagentProfile.controlTools).toEqual([]);

        const planWorkProfile = yield* wave2bResolver.resolve({
          conversation: false,
          permissionMode: "Plan",
          networkEnabled: true,
          execution: {
            ...base,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              episode: {
                _tag: "WorkEpisode",
                workId: parse(WorkId)(
                  "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1",
                ),
                targetWorkRevision: 0 as never,
              },
            },
          },
        });
        expect(planWorkProfile.executableTools.map((t) => t.name)).toEqual([
          "read",
          "list",
          "glob",
          "grep",
          "load_skill",
          "read_artifact",
          "code_intelligence",
          "memory_read",
          "fetch",
          "websearch",
        ]);
        expect(planWorkProfile.controlTools.map((t) => t.name)).toEqual([
          "spawn_agent",
          "update_plan",
          "ask_question",
          "wait",
        ]);

        const planRootProfile = yield* wave2bResolver.resolve({
          conversation: true,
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
        expect(planRootProfile.controlTools.map((t) => t.name)).toEqual([
          "spawn_agent",
          "ask_question",
        ]);
      }),
  );
});
