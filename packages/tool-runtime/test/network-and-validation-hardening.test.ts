import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  FETCH_DEFINITION,
  SHELL_DEFINITION,
  WEBSEARCH_DEFINITION,
  WRITE_DEFINITION,
} from "../src/catalog.js";
import { shellExecutor } from "../src/tools/shell.js";
import { validateToolInput } from "../src/validation.js";

describe("tool catalog capabilities, idempotency, and malformed LLM input guards (BE-P0-14 / BE-P1-12)", () => {
  it("declares net:read on fetch and websearch and marks write as Idempotent", () => {
    expect(FETCH_DEFINITION.capabilityMetadata).toEqual(["net:read"]);
    expect(WEBSEARCH_DEFINITION.capabilityMetadata).toEqual(["net:read"]);
    expect(WRITE_DEFINITION.sideEffectSemantics).toBe("Idempotent");
  });

  it("rejects malformed LLM tool input types in validateToolInput", () => {
    expect(
      validateToolInput(
        SHELL_DEFINITION.inputSchemaJson,
        JSON.stringify({ command: 42, cwd: { mount: "workspace", path: "." } }),
      )._tag,
    ).toBe("Invalid");
    expect(
      validateToolInput(
        SHELL_DEFINITION.inputSchemaJson,
        JSON.stringify({ command: "echo hi", cwd: null }),
      )._tag,
    ).toBe("Invalid");
    expect(
      validateToolInput(
        SHELL_DEFINITION.inputSchemaJson,
        JSON.stringify({ command: "echo hi", cwd: { mount: "workspace" } }),
      )._tag,
    ).toBe("Invalid");
    expect(
      validateToolInput(
        SHELL_DEFINITION.inputSchemaJson,
        JSON.stringify({
          command: "echo hi",
          cwd: { mount: "workspace", path: "." },
        }),
      )._tag,
    ).toBe("Ok");
  });

  it("handles malformed LLM arguments in shellExecutor without throwing TypeError (Cause.Die)", async () => {
    const malformedInputs = [
      "null",
      "not-json",
      '{"command":123}',
      '{"command":"echo hi","cwd":null}',
    ];
    for (const argumentsJson of malformedInputs) {
      expect(shellExecutor.requiresApproval({ argumentsJson } as never)).toBe(
        true,
      );
      const outcome = await Effect.runPromise(
        shellExecutor.execute({
          intent: {
            invocationId: "tin_malformed" as never,
            argumentsJson,
          } as never,
          sandbox: {
            workspaceRoot: "/tmp",
            mounts: [],
          } as never,
        } as never),
      );
      expect(outcome.settlement._tag).toBe("ExpectedFailure");
    }
  });
});
