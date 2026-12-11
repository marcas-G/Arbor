import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  makeResponseBodyOf,
  RESPONSE_BODY_LIMIT,
} from "../src/runtime/response-body.js";

const mockSql = (
  rows: ReadonlyArray<{
    readonly payload_json: string;
    readonly entry_kind: string;
  }>,
): SqlClient =>
  ({
    unsafe: () => Effect.succeed(rows),
  }) as unknown as SqlClient;

describe("makeResponseBodyOf (P0-3)", () => {
  it("raises RESPONSE_BODY_LIMIT to 32000", () => {
    expect(RESPONSE_BODY_LIMIT).toBe(32000);
  });

  it("preserves Markdown headings, tables, lists, indentation, and normalizes CRLF only", async () => {
    const markdown = [
      "  ",
      "# Summary",
      "",
      "| File | Status |",
      "| --- | --- |",
      "| src/a.ts | OK |",
      "",
      "- First item",
      "  - Nested item",
      "",
      "```ts",
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "```",
      "  ",
    ].join("\r\n");

    const body = await Effect.runPromise(
      makeResponseBodyOf(
        mockSql([
          {
            entry_kind: "ModelOutput",
            payload_json: JSON.stringify({ text: markdown }),
          },
        ]),
      )("msg_1"),
    );

    expect(body).toBe(
      [
        "# Summary",
        "",
        "| File | Status |",
        "| --- | --- |",
        "| src/a.ts | OK |",
        "",
        "- First item",
        "  - Nested item",
        "",
        "```ts",
        "export function add(a: number, b: number) {",
        "  return a + b;",
        "}",
        "```",
      ].join("\n"),
    );
  });

  it("preserves bodies up to 32000 characters and truncates longer bodies cleanly", async () => {
    const medium = "a".repeat(12_000);
    const mediumResult = await Effect.runPromise(
      makeResponseBodyOf(
        mockSql([
          {
            entry_kind: "ModelOutput",
            payload_json: JSON.stringify({ text: medium }),
          },
        ]),
      )("msg_medium"),
    );
    expect(mediumResult).toBe(medium);

    const oversized = "b".repeat(RESPONSE_BODY_LIMIT + 500);
    const truncatedResult = await Effect.runPromise(
      makeResponseBodyOf(
        mockSql([
          {
            entry_kind: "ModelOutput",
            payload_json: JSON.stringify({ text: oversized }),
          },
        ]),
      )("msg_large"),
    );
    expect(truncatedResult?.length).toBe(RESPONSE_BODY_LIMIT);
    expect(truncatedResult?.endsWith("…")).toBe(true);
  });
});
