import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import {
  LOCAL_PRINCIPAL,
  makeBasicAuthenticator,
} from "../src/transport/auth.js";
import { bearerCredential } from "../src/transport/http.js";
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
      expect(bearerCredential(header)).toEqual(
        expected === null ? null : { token: expected },
      );
    },
  );

  it("rejects long whitespace-only headers without backtracking", async () => {
    const basicAuth = makeBasicAuthenticator({
      username: "user",
      password: "pass",
    });
    for (const scheme of ["Basic", "Bearer"]) {
      const longHeader = `${scheme}${" ".repeat(100_000)}`;
      expect(bearerToken(longHeader)).toBeNull();
      expect(bearerCredential(longHeader)).toBeNull();
      const authResult = await Effect.runPromiseExit(
        basicAuth.authenticate({ token: longHeader }),
      );
      expect(Exit.isFailure(authResult)).toBe(true);
    }
    const valid = await Effect.runPromise(
      basicAuth.authenticate({ token: "Basic \t dXNlcjpwYXNz" }),
    );
    expect(valid).toBe(LOCAL_PRINCIPAL);
  });
});
