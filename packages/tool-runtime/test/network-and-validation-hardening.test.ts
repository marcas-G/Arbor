import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  FETCH_DEFINITION,
  READ_DEFINITION,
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

    const nestedUnknown = validateToolInput(
      READ_DEFINITION.inputSchemaJson,
      JSON.stringify({
        target: {
          mount: "workspace",
          path: "lib/ansible/vars/manager.py",
          startLine: 730,
          endLine: 800,
        },
      }),
    );
    expect(nestedUnknown._tag).toBe("Invalid");
    if (nestedUnknown._tag === "Invalid") {
      expect(nestedUnknown.reason).toContain("startLine");
      expect(nestedUnknown.reason).toContain("target");
    }

    const topLevelUnknown = validateToolInput(
      READ_DEFINITION.inputSchemaJson,
      JSON.stringify({
        target: { mount: "workspace", path: "README.md" },
        start_line: 10,
      }),
    );
    expect(topLevelUnknown._tag).toBe("Invalid");
    if (topLevelUnknown._tag === "Invalid") {
      expect(topLevelUnknown.reason).toContain("start_line");
    }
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
