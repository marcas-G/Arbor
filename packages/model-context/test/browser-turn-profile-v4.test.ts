import type { Execution, Verification } from "@arbor/domain";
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
  "ws_018f2b3c-4d5e-7abc-8def-012345678445",
);
const workExecutionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345678445",
);
const verifierExecutionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345678446",
);
const base: Omit<Execution, "binding" | "executionId"> = {
  projectId: parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678445"),
  workspaceId,
  sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678445"),
  admittedAt: "2026-12-22T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
};

describe("TurnProfile — browser@1 Plan & Verifier visibility (#445)", () => {
  it.effect(
    "hides browser@1 (shell:exec + net:read, NonIdempotent) in Plan mode and Verifier turns",
    () =>
      Effect.gen(function* () {
        const tools = [
          {
            name: "read",
            version: "2",
            hash: "read-h",
            capabilityMetadata: ["fs:read"] as const,
            sideEffectSemantics: "ReadOnly" as const,
          },
          {
            name: "shell",
            version: "3",
            hash: "shell-h",
            capabilityMetadata: ["shell:exec"] as const,
            sideEffectSemantics: "NonIdempotent" as const,
          },
          {
            name: "browser",
            version: "1",
            hash: "browser-h",
            capabilityMetadata: ["shell:exec", "net:read"] as const,
            sideEffectSemantics: "NonIdempotent" as const,
          },
        ];
        const browserResolver = makeTurnProfileResolver({
          toolCatalog: {
            visibleRefs: () =>
              Effect.succeed(
                tools.map(({ name, version, hash }) => ({
                  name,
                  version,
                  hash,
                })),
              ),
            resolveForModel: (ref) => {
              const found = tools.find((t) => t.name === ref.name);
              if (found === undefined) {
                throw new Error(`unexpected tool ref ${ref.name}`);
              }
              return Effect.succeed({
                name: found.name,
                description: found.name,
                schemaJson: "{}",
                version: found.version,
                hash: found.hash,
                capabilityMetadata: [...found.capabilityMetadata],
                sideEffectSemantics: found.sideEffectSemantics,
              });
            },
          },
          verificationForExecution: (id) =>
            Effect.succeed(
              id === verifierExecutionId
                ? Option.some({} as Verification)
                : Option.none(),
            ),
        });
        const workExecution: Execution = {
          ...base,
          executionId: workExecutionId,
          binding: {
            _tag: "WorkspaceExecution",
            workspaceId,
            episode: {
              _tag: "WorkEpisode",
              workId: parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-012345678445"),
              targetWorkRevision: 0 as never,
            },
          },
        };
        const planTurn = yield* browserResolver.resolve({
          execution: workExecution,
          conversation: false,
          permissionMode: "Plan",
          networkEnabled: true,
        });
        expect(planTurn.executableTools.map((t) => t.name)).not.toContain(
          "browser",
        );

        const verifierTurn = yield* browserResolver.resolve({
          execution: {
            ...base,
            executionId: verifierExecutionId,
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: workExecutionId,
              role: "IndependentVerifier",
            } as never,
          },
          conversation: false,
          permissionMode: "Ask",
          networkEnabled: false,
        });
        expect(verifierTurn.purpose).toBe("Verifier");
        expect(verifierTurn.executableTools.map((t) => t.name)).toContain(
          "shell",
        );
        expect(verifierTurn.executableTools.map((t) => t.name)).not.toContain(
          "browser",
        );

        const specialistTurn = yield* browserResolver.resolve({
          execution: {
            ...base,
            executionId: workExecutionId,
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: workExecutionId,
              role: "ReadOnlySpecialist",
            } as never,
          },
          conversation: false,
          permissionMode: "Plan",
          networkEnabled: true,
        });
        expect(specialistTurn.executableTools.map((t) => t.name)).toEqual([
          "read",
        ]);
      }),
  );
});
