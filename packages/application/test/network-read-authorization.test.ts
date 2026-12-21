import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { checkWorkspacePermissionModeInvocation } from "../src/authority-resolver-workspace-modes.js";
import { workspaceSandboxAuthorizationCapabilities } from "../src/workspace-sandbox-authorization.js";

describe("network tool permissions and Plan mode net:read (BE-P0-14)", () => {
  it("grants net:read in workspaceSandboxAuthorizationCapabilities when networkPolicy.mode is Enabled or Restricted (not Disabled)", () => {
    const enabledWrite = workspaceSandboxAuthorizationCapabilities({
      _tag: "Authorized",
      lineage: [],
      authorization: {
        profile: "WorkspaceWrite",
        networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
      } as never,
    });
    expect(enabledWrite).toEqual([
      "fs:read",
      "fs:write",
      "shell:exec",
      "net:read",
    ]);

    const restrictedWrite = workspaceSandboxAuthorizationCapabilities({
      _tag: "Authorized",
      lineage: [],
      authorization: {
        profile: "WorkspaceWrite",
        networkPolicy: { version: 1, mode: "Restricted", destinations: [] },
      } as never,
    });
    expect(restrictedWrite).toEqual([
      "fs:read",
      "fs:write",
      "shell:exec",
      "net:read",
    ]);

    const disabledWrite = workspaceSandboxAuthorizationCapabilities({
      _tag: "Authorized",
      lineage: [],
      authorization: {
        profile: "WorkspaceWrite",
        networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
      } as never,
    });
    expect(disabledWrite).toEqual(["fs:read", "fs:write", "shell:exec"]);

    const enabledReadOnly = workspaceSandboxAuthorizationCapabilities({
      _tag: "Authorized",
      lineage: [],
      authorization: {
        profile: "ReadOnly",
        networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
      } as never,
    });
    expect(enabledReadOnly).toEqual(["fs:read", "net:read"]);

    const restrictedReadOnly = workspaceSandboxAuthorizationCapabilities({
      _tag: "Authorized",
      lineage: [],
      authorization: {
        profile: "ReadOnly",
        networkPolicy: { version: 1, mode: "Restricted", destinations: [] },
      } as never,
    });
    expect(restrictedReadOnly).toEqual(["fs:read", "net:read"]);

    const disabledReadOnly = workspaceSandboxAuthorizationCapabilities({
      _tag: "Authorized",
      lineage: [],
      authorization: {
        profile: "ReadOnly",
        networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
      } as never,
    });
    expect(disabledReadOnly).toEqual(["fs:read"]);
  });

  it("allows fs:read and net:read in Plan mode while denying fs:write and shell:exec", async () => {
    const runPlanCheck = (
      requestedCapabilities: ReadonlyArray<string>,
      sideEffectSemantics:
        | "ReadOnly"
        | "Idempotent"
        | "Reconcilable" = "ReadOnly",
    ) =>
      Effect.runPromise(
        Effect.exit(
          checkWorkspacePermissionModeInvocation({
            workspacePermissionMode: "Plan",
            executionRole: "Workspace",
            intent: {
              requestedCapabilities,
              sideEffectSemantics,
            },
          } as never),
        ),
      );

    expect((await runPlanCheck(["fs:read"]))._tag).toBe("Success");
    expect((await runPlanCheck(["net:read"]))._tag).toBe("Success");
    expect((await runPlanCheck(["fs:read", "net:read"]))._tag).toBe("Success");
    expect((await runPlanCheck(["fs:write"], "Idempotent"))._tag).toBe(
      "Failure",
    );
    expect((await runPlanCheck(["shell:exec"], "Reconcilable"))._tag).toBe(
      "Failure",
    );
  });
});
