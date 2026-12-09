import { ProviderTurnId, parse } from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeControlToolRegistry } from "../src/control.js";
import { decodeControlInvocation } from "../src/control-decoder.js";

const providerTurnId = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-012345678906",
);

describe("Wave 1A — ask_question control registry & decoder", () => {
  it("exposes ask_question in makeControlToolRegistry when handler is provided and validates arguments", async () => {
    const registry = makeControlToolRegistry([
      {
        action: "AskQuestion",
        handle: () =>
          Effect.succeed({
            _tag: "Observation",
            source: "Runtime",
            observation: { text: '{"ok":true}', truncated: false },
          }),
      },
    ]);
    const visible = await Effect.runPromise(registry.visibleDefinitions());
    expect(visible.some((tool) => tool.name === "ask_question")).toBe(true);

    const decoded = await Effect.runPromise(
      decodeControlInvocation({
        providerTurnId,
        outputPosition: 0,
        callRef: "call_ask_1",
        toolName: "ask_question",
        argumentsJson: JSON.stringify({
          questions: [
            {
              id: "db_choice",
              question: "Which database should we target?",
              multiSelect: false,
              options: [
                { label: "SQLite", recommended: true },
                { label: "PostgreSQL", description: "Managed RDS" },
              ],
            },
          ],
        }),
      }),
    );
    expect(decoded.action._tag).toBe("AskQuestion");

    const invalid = await Effect.runPromise(
      Effect.flip(
        decodeControlInvocation({
          providerTurnId,
          outputPosition: 0,
          callRef: "call_ask_bad",
          toolName: "ask_question",
          argumentsJson: JSON.stringify({
            questions: [
              {
                id: "only_one",
                question: "Too few options?",
                options: [{ label: "OnlyOne" }],
              },
            ],
          }),
        }),
      ),
    );
    expect(invalid._tag).toBe("InvalidControlArguments");
  });
});
