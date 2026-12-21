import type { AuthorizeWorkspaceSandboxPayload } from "@arbor/application";
import { effectiveWorkspaceSshAgentForwarding } from "@arbor/domain";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  childId,
  EXPIRES,
  humanPrincipal,
  LATER,
  MUCH_LATER,
  makeAuthorizePayload,
  NOW,
  parentContext,
  projectId,
  rootId,
  runWithV4LedgerApp,
  type V4LedgerAppHelpers,
} from "./sandbox-authorization-v4-ledger-support.js";

let factory: CurrentSchemaTestDatabaseFactory;
const withApp = <A>(
  fn: (helpers: V4LedgerAppHelpers) => Effect.Effect<A, unknown, never>,
): Promise<A> => runWithV4LedgerApp(factory, fn);

describe("V4-S1 #427 WorkspaceSandboxAuthorization ledger, human partial-tightening lock, and revocation cleanup", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory();
  }, 120_000);

  afterAll(() => {
    factory?.cleanup();
  });

  it("enforces sshAgentForwarding ceiling on Parent allocation and persists sshAgentForwarding cleanly", async () => {
    await withApp(({ authorize, resolveCurrent, allocateChild }) =>
      Effect.gen(function* () {
        // Human grants Root with sshAgentForwarding = false (default)
        const rootRev1 = yield* authorize(
          1,
          makeAuthorizePayload({ workspaceId: rootId }),
        );
        expect(rootRev1.resolution._tag).toBe("Committed");
        if (rootRev1.resolution._tag === "Committed") {
          expect(
            effectiveWorkspaceSshAgentForwarding(
              rootRev1.resolution.result.authorization as never,
            ),
          ).toBe(false);
        }

        // Parent tries to delegate sshAgentForwarding = true when Parent lacks it -> rejected
        const deniedNoSsh = yield* authorize(
          2,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 0,
            sshAgentForwarding: true,
            source: { kind: "Parent", expectedParentAuthorizationRevision: 1 },
          }),
          parentContext,
        );
        expect(deniedNoSsh.resolution._tag).toBe("TerminalRejected");

        // Human grants Root sshAgentForwarding = true (rev 2)
        const rootRev2 = yield* authorize(
          3,
          makeAuthorizePayload({
            workspaceId: rootId,
            expectedAuthorizationRevision: 1,
            sshAgentForwarding: true,
          }),
        );
        expect(rootRev2.resolution._tag).toBe("Committed");

        // Parent can now delegate sshAgentForwarding = true to Child via allocate_workspace_sandbox
        const allocObs = yield* allocateChild({
          position: 0,
          profile: "WorkspaceWrite",
          networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
          sshAgentForwarding: true,
          expiresAt: null,
        });
        expect(allocObs).toMatchObject({ _tag: "Observation" });

        const resolvedChild = yield* resolveCurrent(childId);
        expect(resolvedChild._tag).toBe("Authorized");
        if (resolvedChild._tag === "Authorized") {
          expect(
            effectiveWorkspaceSshAgentForwarding(resolvedChild.authorization),
          ).toBe(true);
        }

        // Exact replay of the same allocate_workspace_sandbox call succeeds idempotently
        const replayObs = yield* allocateChild({
          position: 0,
          profile: "WorkspaceWrite",
          networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
          sshAgentForwarding: true,
          expiresAt: null,
        });
        expect(replayObs).toMatchObject({ _tag: "Observation" });
      }),
    );
  });

  it("blocks Parent re-widening across every dimension after Human partial tightening, including 2-step narrow-then-widen bypass", async () => {
    await withApp(({ authorize, resolveCurrent, allocateChild }) =>
      Effect.gen(function* () {
        // Human grants Root full ceiling: WorkspaceWrite x Enabled x sshAgentForwarding=true x persistent
        expect(
          (yield* authorize(
            10,
            makeAuthorizePayload({
              workspaceId: rootId,
              sshAgentForwarding: true,
            }),
          )).resolution._tag,
        ).toBe("Committed");

        // Parent initially grants Child full ceiling (rev 1)
        expect(
          (yield* authorize(
            11,
            makeAuthorizePayload({
              workspaceId: childId,
              expectedAuthorizationRevision: 0,
              sshAgentForwarding: true,
              source: {
                kind: "Parent",
                expectedParentAuthorizationRevision: 1,
              },
            }),
            parentContext,
          )).resolution._tag,
        ).toBe("Committed");

        // Human partially tightens Child (rev 2):
        //   profile: ReadOnly (was WorkspaceWrite)
        //   networkPolicy: Restricted(["https://api.example.com"]) (was Enabled)
        //   sshAgentForwarding: false (was true)
        //   expiresAt: LATER (was null)
        const humanTighten = yield* authorize(
          12,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 1,
            profile: "ReadOnly",
            networkPolicy: {
              version: 1,
              mode: "Restricted",
              destinations: ["https://api.example.com"],
            },
            sshAgentForwarding: false,
            expiresAt: LATER,
            source: { kind: "Human" },
          }),
        );
        expect(humanTighten.resolution._tag).toBe("Committed");

        const baseWithinHuman: Partial<AuthorizeWorkspaceSandboxPayload> = {
          workspaceId: childId,
          expectedAuthorizationRevision: 2,
          profile: "ReadOnly",
          networkPolicy: {
            version: 1,
            mode: "Restricted",
            destinations: ["https://api.example.com"],
          },
          sshAgentForwarding: false,
          expiresAt: LATER,
          source: { kind: "Parent", expectedParentAuthorizationRevision: 1 },
        };

        // Parent attempts to widen each individual dimension -> ALL deterministically rejected!
        const wideningAttempts: ReadonlyArray<
          Partial<AuthorizeWorkspaceSandboxPayload>
        > = [
          { profile: "WorkspaceWrite" },
          { networkPolicy: { version: 1, mode: "Enabled", destinations: [] } },
          {
            networkPolicy: {
              version: 1,
              mode: "Restricted",
              destinations: [
                "https://api.example.com",
                "https://extra.example.com",
              ],
            },
          },
          { sshAgentForwarding: true },
          { expiresAt: null },
          { expiresAt: MUCH_LATER },
        ];

        for (const [idx, patch] of wideningAttempts.entries()) {
          const receipt = yield* authorize(
            20 + idx,
            makeAuthorizePayload({ ...baseWithinHuman, ...patch }),
            parentContext,
          );
          expect(receipt.resolution).toMatchObject({
            _tag: "TerminalRejected",
            error: {
              _tag: "AuthorityDenied",
              reason:
                "Parent allocation cannot widen a Human Workspace authorization ceiling",
            },
          });
        }

        // Parent narrows further within Human ceiling (Restricted -> Disabled, rev 3) -> ALLOWED
        const parentNarrow = yield* authorize(
          30,
          makeAuthorizePayload({
            ...baseWithinHuman,
            networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
          }),
          parentContext,
        );
        expect(parentNarrow.resolution._tag).toBe("Committed");

        // 2-step bypass attempt: now head (rev 3) has origin=Parent; Parent tries to widen back past rev 2 Human ceiling -> STILL REJECTED!
        const twoStepBypass = yield* authorize(
          31,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 3,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            sshAgentForwarding: true,
            expiresAt: null,
            source: { kind: "Parent", expectedParentAuthorizationRevision: 1 },
          }),
          parentContext,
        );
        expect(twoStepBypass.resolution).toMatchObject({
          _tag: "TerminalRejected",
          error: {
            _tag: "AuthorityDenied",
            reason:
              "Parent allocation cannot widen a Human Workspace authorization ceiling",
          },
        });

        // Model-facing allocate_workspace_sandbox control action is also rejected against the Human ceiling
        const allocRejected = yield* Effect.flip(
          allocateChild({
            position: 7,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            sshAgentForwarding: true,
            expiresAt: null,
          }),
        );
        expect(allocRejected).toMatchObject({
          _tag: "AgentActionRejected",
          code: "action/canonical-rejected",
        });

        // Only Human can widen Child back (rev 4)
        const humanRestore = yield* authorize(
          32,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 3,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            sshAgentForwarding: true,
            expiresAt: null,
            source: { kind: "Human" },
          }),
        );
        expect(humanRestore.resolution._tag).toBe("Committed");

        const finalChild = yield* resolveCurrent(childId);
        expect(finalChild._tag).toBe("Authorized");
        if (finalChild._tag === "Authorized") {
          expect(finalChild.authorization.profile).toBe("WorkspaceWrite");
          expect(finalChild.authorization.networkPolicy.mode).toBe("Enabled");
          expect(
            effectiveWorkspaceSshAgentForwarding(finalChild.authorization),
          ).toBe(true);
        }
      }),
    );
  });

  it("preserves remembered Domain rules on partial tightening and clears them (plus pending Domain approvals) on full revocation", async () => {
    await withApp(({ authorize, revoke, perms, actionApprovals, tx }) =>
      Effect.gen(function* () {
        // Human authorizes Child with Enabled (rev 1)
        expect(
          (yield* authorize(
            50,
            makeAuthorizePayload({
              workspaceId: childId,
              expectedAuthorizationRevision: 0,
            }),
          )).resolution._tag,
        ).toBe("Committed");

        // Seed remembered Domain, Command, and Tool rules + a pending Domain approval for Child
        yield* tx.transact(
          Effect.gen(function* () {
            yield* perms.putRule({
              ruleId: "rule_domain_1",
              projectId,
              workspaceId: childId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "api.example.com",
              toolName: "network",
              commandPattern: "api.example.com",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: null,
              revokedAt: null,
              revokedBy: null,
            });
            yield* perms.putRule({
              ruleId: "rule_domain_2",
              projectId,
              workspaceId: childId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "docs.example.com",
              toolName: "network",
              commandPattern: "docs.example.com",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: EXPIRES,
              revokedAt: null,
              revokedBy: null,
            });
            yield* perms.putRule({
              ruleId: "rule_cmd_1",
              projectId,
              workspaceId: childId,
              ruleKind: "Command",
              matchMode: "Prefix",
              targetPattern: "pnpm test",
              toolName: "shell",
              commandPattern: "pnpm test",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: null,
              revokedAt: null,
              revokedBy: null,
            });
            yield* perms.putRule({
              ruleId: "rule_tool_1",
              projectId,
              workspaceId: childId,
              ruleKind: "Tool",
              matchMode: "Exact",
              targetPattern: "mcp__github__list_issues",
              toolName: "mcp__github__list_issues",
              commandPattern: "mcp__github__list_issues",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: null,
              revokedAt: null,
              revokedBy: null,
            });
            yield* actionApprovals.putPendingDomain({
              approvalId: "dap_pending_1",
              projectId,
              workspaceId: childId,
              executionId: null,
              targetDomain: "pending.example.com",
              argumentsJson: JSON.stringify({
                host: "pending.example.com",
                port: 443,
              }),
              requestedAt: NOW,
              expiresAt: EXPIRES,
            });
          }),
        );

        // Step 1: Human partially tightens Child from Enabled -> Restricted (rev 2)
        // Remembered Domain rules MUST be preserved!
        expect(
          (yield* authorize(
            51,
            makeAuthorizePayload({
              workspaceId: childId,
              expectedAuthorizationRevision: 1,
              networkPolicy: {
                version: 1,
                mode: "Restricted",
                destinations: ["https://api.example.com"],
              },
            }),
          )).resolution._tag,
        ).toBe("Committed");

        const afterTighten = yield* tx.transact(
          Effect.all({
            domains: perms.listRules(childId, { ruleKind: "Domain" }),
            commands: perms.listRules(childId, { ruleKind: "Command" }),
            tools: perms.listRules(childId, { ruleKind: "Tool" }),
            pendingApproval: actionApprovals.findById("dap_pending_1"),
          }),
        );
        expect(afterTighten.domains).toHaveLength(2);
        expect(afterTighten.commands).toHaveLength(1);
        expect(afterTighten.tools).toHaveLength(1);
        expect(Option.getOrThrow(afterTighten.pendingApproval).state).toBe(
          "Pending",
        );

        // Step 2: Human executes full revocation (RevokeWorkspaceSandboxAuthorization, rev 3)
        // All active Domain rules MUST be revoked AND pending Domain approvals cancelled;
        // Command and Tool rules MUST remain active!
        expect(
          (yield* revoke(52, {
            workspaceId: childId,
            expectedAuthorizationRevision: 2,
          })).resolution._tag,
        ).toBe("Committed");

        const afterRevoke = yield* tx.transact(
          Effect.all({
            activeDomains: perms.listRules(childId, { ruleKind: "Domain" }),
            allDomains: perms.listRules(childId, {
              ruleKind: "Domain",
              includeRevoked: true,
            }),
            commands: perms.listRules(childId, { ruleKind: "Command" }),
            tools: perms.listRules(childId, { ruleKind: "Tool" }),
            pendingApproval: actionApprovals.findById("dap_pending_1"),
          }),
        );
        expect(afterRevoke.activeDomains).toHaveLength(0);
        expect(afterRevoke.allDomains).toHaveLength(2);
        for (const rule of afterRevoke.allDomains) {
          expect(rule.revokedAt).not.toBeNull();
          expect(rule.revokedBy).toBe(humanPrincipal);
        }
        expect(afterRevoke.commands).toHaveLength(1);
        expect(afterRevoke.tools).toHaveLength(1);
        expect(Option.getOrThrow(afterRevoke.pendingApproval).state).toBe(
          "Cancelled",
        );
      }),
    );
  });
});
