import type { WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { makeDaemonPreviewAuthorizer } from "../src/main/daemon.js";
import { parseArborHttpPort } from "../src/main.js";

const WORKSPACE_ID = "ws_00000000-0000-7000-8000-0000000000aa" as WorkspaceId;
const UNKNOWN_WORKSPACE_ID =
  "ws_00000000-0000-7000-8000-0000000000bb" as WorkspaceId;

describe("BE-P1-19 daemon lifecycle and preview authorizer hardening", () => {
  it("validates ARBOR_HTTP_PORT strictly", () => {
    expect(parseArborHttpPort(undefined)).toBeUndefined();
    expect(parseArborHttpPort("0")).toBe(0);
    expect(parseArborHttpPort("8787")).toBe(8787);
    expect(parseArborHttpPort("65535")).toBe(65535);
    expect(() => parseArborHttpPort("")).toThrow(/Invalid ARBOR_HTTP_PORT/u);
    expect(() => parseArborHttpPort("abc")).toThrow(/Invalid ARBOR_HTTP_PORT/u);
    expect(() => parseArborHttpPort("-1")).toThrow(/Invalid ARBOR_HTTP_PORT/u);
    expect(() => parseArborHttpPort("65536")).toThrow(
      /Invalid ARBOR_HTTP_PORT/u,
    );
    expect(() => parseArborHttpPort("80.5")).toThrow(
      /Invalid ARBOR_HTTP_PORT/u,
    );
  });

  it("authorizes previews only for existing workspaces and fails closed on SQL error", async () => {
    const sql = {
      unsafe: (_query: string, params?: ReadonlyArray<unknown>) => {
        if (params?.[0] === WORKSPACE_ID) {
          return Effect.succeed([{ workspace_id: WORKSPACE_ID }]);
        }
        return Effect.succeed([]);
      },
    } as unknown as SqlClient;
    const isAuthorized = makeDaemonPreviewAuthorizer(sql);
    expect(await isAuthorized(WORKSPACE_ID)).toBe(true);
    expect(await isAuthorized(UNKNOWN_WORKSPACE_ID)).toBe(false);

    const failingSql = {
      unsafe: () => Effect.fail(new Error("db offline")),
    } as unknown as SqlClient;
    const failingAuthorizer = makeDaemonPreviewAuthorizer(failingSql);
    expect(await failingAuthorizer(WORKSPACE_ID)).toBe(false);
  });
});
