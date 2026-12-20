import {
  Actor,
  CommandId,
  ExecutionId,
  makeProjectPolicy,
  Principal,
  ProjectId,
  parse,
  WorkspaceId,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import {
  TransactionScope,
  type UnifiedActionApprovalRecord,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AuthorityDecisionInput,
  AuthorityResolverPort,
  AuthorityResolverPortLive,
  makeResolveApprovalHandler,
  type ResolveApprovalPayload,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000701");
const workspaceId = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000702",
);
const executionId = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000703",
);
const humanPrincipal = parse(Principal)("user:human-reviewer");
const humanActor = parse(Actor)("user:human-reviewer");
const agentPrincipal = parse(Principal)("workspace-agent:child");
const NOW = "2026-12-20T12:00:00.000Z";

const makeEnvelope = (commandId: string, payload: ResolveApprovalPayload) => ({
  commandId: parse(CommandId)(commandId),
  commandType: "ResolveApproval" as const,
  projectId,
  actor: humanActor,
  issuedAt: NOW,
  payload,
});

const runExecute = (
  handler: ReturnType<typeof makeResolveApprovalHandler>,
  commandId: string,
  payload: ResolveApprovalPayload,
) =>
  Effect.runPromise(
    handler
      .execute(makeEnvelope(commandId, payload), {
        _tag: "External",
        principal: humanPrincipal,
      })
      .pipe(Effect.provideService(TransactionScope, {} as never)),
  );

const makeFixture = (records: ReadonlyArray<UnifiedActionApprovalRecord>) => {
  const store = new Map(records.map((r) => [r.approvalId, { ...r }]));
  const savedRules: WorkspacePermissionRule[] = [];
  const handler = makeResolveApprovalHandler({
    approvals: {
      findById: (id) => {
        const found = store.get(id);
        return Effect.succeed(
          found === undefined ? Option.none() : Option.some(found),
        );
      },
      decide: (input) =>
        Effect.sync(() => {
          const cur = store.get(input.approvalId);
          if (
            cur?.state !== "Pending" ||
            cur.revision !== input.expectedRevision
          ) {
            return Option.none();
          }
          const expired = cur.expiresAt <= input.decidedAt;
          const nextState = expired
            ? ("Expired" as const)
            : input.decision === "RejectWithFeedback"
              ? ("Rejected" as const)
              : ("Approved" as const);
          const next: UnifiedActionApprovalRecord = {
            ...cur,
            state: nextState,
            revision: cur.revision + 1,
            decidedAt: expired ? null : input.decidedAt,
            decidedBy: expired ? null : input.decidedBy,
            decisionReason: expired ? null : input.reason,
          };
          store.set(input.approvalId, next);
          return Option.some(next);
        }),
    },
    executions: {
      findById: (id) =>
        Effect.succeed(
          id === executionId
            ? Option.some({
                executionId,
                projectId,
                workspaceId,
                state: { status: "Active" as const },
                stopRequestedAt: null,
              } as never)
            : Option.none(),
        ),
    },
    workspacePermissions: {
      putRule: (rule) =>
        Effect.sync(() => {
          savedRules.push(rule);
          return rule;
        }),
    },
    now: () => Effect.succeed(NOW),
  });
  return { handler, store, savedRules };
};

const baseRecord = (
  overrides: Partial<UnifiedActionApprovalRecord> &
    Pick<
      UnifiedActionApprovalRecord,
      "approvalId" | "routeKind" | "approvalKind" | "stableActionId"
    >,
): UnifiedActionApprovalRecord => ({
  projectId,
  workspaceId,
  executionId,
  actionVersion: "1",
  argumentsJson: "{}",
  targetRef: `ws:${workspaceId}`,
  targetDomain: null,
  targetMetadataJson: null,
  state: "Pending",
  revision: 0,
  requestedAt: "2026-12-20T11:55:00.000Z",
  expiresAt: "2026-12-20T12:05:00.000Z",
  decidedAt: null,
  decidedBy: null,
  decisionReason: null,
  bindingProven: true,
  logicalActionId: "la_1",
  toolInvocationId: "inv_1",
  ...overrides,
});

describe("ResolveApproval unified command handler", () => {
  it("remembers Command (Prefix + timed expiresAt), Domain (Exact), and Tool (Exact) rules while rejecting Prefix on Domain/Tool", async () => {
    const { handler, savedRules } = makeFixture([
      baseRecord({
        approvalId: "eap_cmd",
        routeKind: "Executable",
        approvalKind: "Command",
        stableActionId: "shell",
        actionVersion: "3",
        argumentsJson: JSON.stringify({ command: "pnpm test packages/domain" }),
      }),
      baseRecord({
        approvalId: "dap_dom",
        routeKind: "Domain",
        approvalKind: "Domain",
        stableActionId: "network:domain",
        executionId: null,
        targetDomain: "api.example.com",
        logicalActionId: null,
        toolInvocationId: null,
      }),
      baseRecord({
        approvalId: "eap_tool",
        routeKind: "Executable",
        approvalKind: "Tool",
        stableActionId: "mcp__github__create_issue",
        argumentsJson: JSON.stringify({ title: "fix" }),
      }),
    ]);

    // 1. Command ApproveAndRemember (Prefix + 8h expiresAt)
    const cmdRes = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000711",
      {
        approvalId: "eap_cmd",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
        rememberPatternMode: "Prefix",
        rememberExpiresAt: "2026-12-20T20:00:00.000Z",
      },
    );
    expect(cmdRes.ok).toBe(true);
    if (cmdRes.ok) {
      expect(cmdRes.value.result).toEqual({
        approvalId: "eap_cmd",
        approvalKind: "Command",
        executionId,
        state: "Approved",
        revision: 1,
      });
      expect(cmdRes.value.events.map((e) => e.eventType)).toEqual([
        "ApprovalResolved",
        "ExecutableApprovalResolved",
        "WorkspacePermissionRuleRecorded",
      ]);
    }
    expect(savedRules[0]).toMatchObject({
      ruleKind: "Command",
      matchMode: "Prefix",
      targetPattern: "pnpm test *",
      expiresAt: "2026-12-20T20:00:00.000Z",
    });

    // 2. Domain with Prefix fails closed without mutating state
    const badDomRes = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000712",
      {
        approvalId: "dap_dom",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
        rememberPatternMode: "Prefix",
      },
    );
    expect(badDomRes.ok).toBe(false);
    if (!badDomRes.ok) {
      expect(badDomRes.error._tag).toBe("AuthorityDenied");
    }

    // 3. Domain ApproveAndRemember (Exact) succeeds with null executionId
    const domRes = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000713",
      {
        approvalId: "dap_dom",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
      },
    );
    expect(domRes.ok).toBe(true);
    if (domRes.ok) {
      expect(domRes.value.result).toEqual({
        approvalId: "dap_dom",
        approvalKind: "Domain",
        executionId: null,
        state: "Approved",
        revision: 1,
      });
      expect(domRes.value.events.map((e) => e.eventType)).toEqual([
        "ApprovalResolved",
        "WorkspacePermissionRuleRecorded",
      ]);
    }
    expect(savedRules[1]).toMatchObject({
      ruleKind: "Domain",
      matchMode: "Exact",
      targetPattern: "api.example.com",
      expiresAt: null,
    });

    // 4. Tool ApproveAndRemember (Exact) succeeds
    const toolRes = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000714",
      {
        approvalId: "eap_tool",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
      },
    );
    expect(toolRes.ok).toBe(true);
    if (toolRes.ok) {
      expect(toolRes.value.result.state).toBe("Approved");
    }
    expect(savedRules[2]).toMatchObject({
      ruleKind: "Tool",
      matchMode: "Exact",
      targetPattern: "mcp__github__create_issue",
    });
  });

  it("forbids ApproveAndRemember on Scope and Formation approvals while allowing ApproveOnce and RejectWithFeedback", async () => {
    const { handler, store, savedRules } = makeFixture([
      baseRecord({
        approvalId: "cap_scope",
        routeKind: "Control",
        approvalKind: "Scope",
        stableActionId: "core.control.review-delivery",
        logicalActionId: null,
        toolInvocationId: null,
      }),
      baseRecord({
        approvalId: "cap_form",
        routeKind: "Control",
        approvalKind: "Formation",
        stableActionId: "core.control.propose-workspace",
        logicalActionId: null,
        toolInvocationId: null,
      }),
    ]);

    const scopeRemember = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000721",
      {
        approvalId: "cap_scope",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
      },
    );
    expect(scopeRemember.ok).toBe(false);
    if (!scopeRemember.ok) {
      expect(scopeRemember.error._tag).toBe("AuthorityDenied");
    }
    expect(store.get("cap_scope")?.state).toBe("Pending");

    const formRemember = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000722",
      {
        approvalId: "cap_form",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
      },
    );
    expect(formRemember.ok).toBe(false);
    if (!formRemember.ok) {
      expect(formRemember.error._tag).toBe("AuthorityDenied");
    }
    expect(savedRules).toHaveLength(0);

    const scopeOk = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000723",
      {
        approvalId: "cap_scope",
        expectedRevision: 0,
        decision: "ApproveOnce",
        reason: null,
      },
    );
    expect(scopeOk.ok).toBe(true);
    if (scopeOk.ok) {
      expect(scopeOk.value.result.state).toBe("Approved");
      expect(scopeOk.value.events.map((e) => e.eventType)).toEqual([
        "ApprovalResolved",
        "ControlApprovalResolved",
      ]);
    }

    const formReject = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000724",
      {
        approvalId: "cap_form",
        expectedRevision: 0,
        decision: "RejectWithFeedback",
        reason: "Keep work inside root workspace",
      },
    );
    expect(formReject.ok).toBe(true);
    if (formReject.ok) {
      expect(formReject.value.result.state).toBe("Rejected");
    }
  });

  it("enforces expectedRevision CAS, past rememberExpiresAt denial, uninspectable Executable arguments, and never saves a rule when expired", async () => {
    const { handler, savedRules } = makeFixture([
      baseRecord({
        approvalId: "eap_expired",
        routeKind: "Executable",
        approvalKind: "Command",
        stableActionId: "shell",
        actionVersion: "3",
        argumentsJson: JSON.stringify({ command: "git status" }),
        expiresAt: "2026-12-20T11:59:00.000Z",
      }),
      baseRecord({
        approvalId: "eap_corrupt",
        routeKind: "Executable",
        approvalKind: "Command",
        stableActionId: "shell",
        actionVersion: "3",
        argumentsJson: "{not-json",
      }),
    ]);

    const stale = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000731",
      {
        approvalId: "eap_expired",
        expectedRevision: 5,
        decision: "ApproveOnce",
        reason: null,
      },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error._tag).toBe("RevisionConflict");
    }

    // Past rememberExpiresAt fails closed before decide
    const pastExpires = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000730",
      {
        approvalId: "eap_expired",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
        rememberExpiresAt: "2026-12-20T11:00:00.000Z",
      },
    );
    expect(pastExpires.ok).toBe(false);
    if (!pastExpires.ok) {
      expect(pastExpires.error._tag).toBe("AuthorityDenied");
    }

    const expired = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000732",
      {
        approvalId: "eap_expired",
        expectedRevision: 0,
        decision: "ApproveAndRemember",
        reason: null,
      },
    );
    expect(expired.ok).toBe(true);
    if (expired.ok) {
      expect(expired.value.result.state).toBe("Expired");
    }
    expect(savedRules).toHaveLength(0);

    const uninspectable = await runExecute(
      handler,
      "cmd_01960000-0000-7000-8000-000000000733",
      {
        approvalId: "eap_corrupt",
        expectedRevision: 0,
        decision: "ApproveOnce",
        reason: null,
      },
    );
    expect(uninspectable.ok).toBe(false);
    if (!uninspectable.ok) {
      expect(uninspectable.error._tag).toBe("AuthorityDenied");
    }
  });
});

describe("ResolveApproval authority resolution", () => {
  const resolveInput = (
    overrides: Partial<AuthorityDecisionInput> = {},
  ): AuthorityDecisionInput => ({
    principal: humanPrincipal,
    submissionContext: { _tag: "External", principal: humanPrincipal },
    envelope: {
      commandType: "ResolveApproval",
      commandId: parse(CommandId)("cmd_01960000-0000-7000-8000-000000000741"),
      projectId,
      actor: humanActor,
      issuedAt: NOW,
      payload: {
        approvalId: "dap_1",
        expectedRevision: 0,
        decision: "ApproveOnce",
        reason: null,
      },
    },
    semanticRequestFingerprint: "fp-resolve-approval" as never,
    canonicalFacts: {
      projectId,
      approval: {
        approvalId: "dap_1",
        routeKind: "Domain",
        approvalKind: "Domain",
        projectId,
        workspaceId,
        executionId: null,
        state: "Pending",
        revision: 0,
      },
    },
    grants: [],
    governance: {
      authenticatedHumans: [humanPrincipal],
      directParentOf: [],
    },
    policy: makeProjectPolicy(),
    ...overrides,
  });

  const runResolve = (input: AuthorityDecisionInput) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const resolver = yield* AuthorityResolverPort;
        return yield* Effect.match(resolver.resolve(input), {
          onFailure: (error) => ({ ok: false as const, error }),
          onSuccess: (authority) => ({ ok: true as const, authority }),
        });
      }).pipe(Effect.provide(AuthorityResolverPortLive)),
    );

  it("allows authenticated human (and local user:local) on Domain approval with null executionId", async () => {
    const authRes = await runResolve(resolveInput());
    expect(authRes.ok).toBe(true);
    if (authRes.ok) {
      expect(authRes.authority).toMatchObject({
        _tag: "ApprovalDecisionAuthority",
        approvalId: "dap_1",
        approvalKind: "Domain",
        executionId: null,
        expectedRevision: 0,
      });
    }

    const localPrincipal = parse(Principal)("user:local");
    const localRes = await runResolve(
      resolveInput({
        principal: localPrincipal,
        submissionContext: { _tag: "External", principal: localPrincipal },
        governance: { authenticatedHumans: [], directParentOf: [] },
      }),
    );
    expect(localRes.ok).toBe(true);
  });

  it("denies non-human agents, unauthenticated user:* spellings, and non-External origins", async () => {
    const agentRes = await runResolve(
      resolveInput({
        principal: agentPrincipal,
        submissionContext: { _tag: "External", principal: agentPrincipal },
        governance: {
          authenticatedHumans: [humanPrincipal],
          directParentOf: [{ parentPrincipal: agentPrincipal, workspaceId }],
        },
      }),
    );
    expect(agentRes.ok).toBe(false);

    const spoofed = parse(Principal)("user:spoofed");
    const spoofedRes = await runResolve(
      resolveInput({
        principal: spoofed,
        submissionContext: { _tag: "External", principal: spoofed },
        governance: {
          authenticatedHumans: [humanPrincipal],
          directParentOf: [],
        },
      }),
    );
    expect(spoofedRes.ok).toBe(false);

    const systemRes = await runResolve(
      resolveInput({
        submissionContext: { _tag: "System" } as never,
      }),
    );
    expect(systemRes.ok).toBe(false);
    if (!systemRes.ok) {
      expect(systemRes.error._tag).toBe("UnsupportedOrigin");
    }
  });
});
