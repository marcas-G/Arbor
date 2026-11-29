import { describe, expect, it } from "vitest";
import { bearerToken } from "../src/transport/v1-routes.js";

describe("authorization header parsing", () => {
  it.each([
    ["Bearer token", "token"],
    ["Bearer \t token", "token"],
    ["Basic dXNlcjpwYXNz", "Basic dXNlcjpwYXNz"],
    ["Basic\t dXNlcjpwYXNz", "Basic\t dXNlcjpwYXNz"],
    [undefined, null],
    ["", null],
    ["Digest token", null],
    ["BearerX token", null],
    ["BasicX token", null],
    ["Bearer", null],
    ["Basic", null],
    ["Bearer  ", null],
    ["Basic \t ", null],
    ["Bearer \r\ntoken", null],
    ["Basic \r\ndXNlcjpwYXNz", null],
    ["Bearer token\n", null],
    ["Basic dXNlcjpwYXNz\n", null],
  ])(
    "parses %j without accepting empty or multiline credentials",
    (header, expected) => {
      expect(bearerToken(header)).toBe(expected);
    },
  );

  it("rejects long whitespace-only headers without backtracking", () => {
    for (const scheme of ["Basic", "Bearer"]) {
      expect(bearerToken(`${scheme}${" ".repeat(100_000)}`)).toBeNull();
    }
  });
});
