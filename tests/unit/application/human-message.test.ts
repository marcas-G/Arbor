import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { beforeEach, describe, expect } from "vitest";
import { makeSubmitHumanMessageHandler } from "../../../packages/application/src/commands/submit-human-message.js";
import {
  AuthorityResolverPort,
  AuthorityResolverPortLive,
} from "../../../packages/application/src/index.js";
import {
  Actor,
  type CommandId,
  type CommandSubmissionContext,
  type InboxEntry,
  Principal,
  ProjectId,
  parse,
  WorkspaceId,
} from "../../../packages/domain/src/index.js";
import {
  type ConversationResponseJob,
  type ConversationResponseJobStoreService,
  type HumanMessageRecord,
  type HumanMessageStoreService,
  type InboxProjectionStoreService,
  TransactionScope,
} from "../../../packages/ports/src/index.js";

/**
 * P14-001 (contract `01`) — SubmitHumanMessage: durable/idempotent command,
 * root-only exact binding, HumanConversation inbox admission (≠HumanInput),
 * independent HumanMessageSubmitted event (no fabricated senderWorkspaceId).
 *
 * Seams: S1 durability/idempotency, S2 root-only, S3 ≠Steer/≠HumanInput.
 */

const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789ab");
const ROOT = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789ab");
const CHILD = parse(WorkspaceId)("ws_118f2b3c-4d5e-7abc-8def-0123456789ab");
const HUMAN = parse(Principal)("user:lgao");
const AGENT = parse(Principal)("agent:worker");

const scopeLayer = Layer.succeed(TransactionScope, {
  session: { id: "test-tx" },
}) as unknown as Layer.Layer<TransactionScope>;

/** Run one handler execution with the TransactionScope stub provided. */
const run = <A>(
  effect: Effect.Effect<A, unknown, TransactionScope>,
): Effect.Effect<A> => Effect.provide(effect, scopeLayer) as Effect.Effect<A>;

const envelope = (args: {
  readonly messageId: string;
  readonly targetWorkspaceId: string;
  readonly bodyRef: string;
  readonly commandId?: string;
}) =>
  ({
    commandType: "SubmitHumanMessage",
    commandId: (args.commandId ?? "cmd_p14_0001") as CommandId,
    projectId: PROJECT,
    actor: parse(Actor)("user:lgao"),
    issuedAt: "2026-09-23T05:00:00.000Z",
    payload: {
      messageId: args.messageId,
      targetWorkspaceId: args.targetWorkspaceId,
      bodyRef: args.bodyRef,
    },
  }) as never;

const externalContext = (principal: Principal): CommandSubmissionContext => ({
  _tag: "External",
  principal,
});

interface Harness {
  readonly handler: ReturnType<typeof makeSubmitHumanMessageHandler>;
  readonly rows: Map<string, HumanMessageRecord>;
  readonly jobs: Map<string, ConversationResponseJob>;
  readonly inbox: Array<InboxEntry>;
}

const makeHarness = (): Harness => {
  const rows = new Map<string, HumanMessageRecord>();
  const jobs = new Map<string, ConversationResponseJob>();
  const inbox: Array<InboxEntry> = [];
  const messages: Pick<HumanMessageStoreService, "insertPending" | "findById"> =
    {
      insertPending: (record) => {
        const existing = rows.get(record.messageId);
        if (existing !== undefined) {
          return Effect.fail({
            _tag: "HumanMessageConflict" as const,
            existing,
          });
        }
        rows.set(record.messageId, record);
        return Effect.void;
      },
      findById: (messageId) =>
        Effect.succeed(
          rows.has(messageId)
            ? Option.some(rows.get(messageId) as HumanMessageRecord)
            : Option.none(),
        ),
    };
  const inboxStore: Pick<InboxProjectionStoreService, "admitUpsert"> = {
    admitUpsert: (entry) => {
      inbox.push(entry);
      return Effect.void;
    },
  };
  const responseJobs: Pick<ConversationResponseJobStoreService, "insert"> = {
    insert: (job) => {
      jobs.set(job.messageId, job);
      return Effect.void;
    },
  };
  const handler = makeSubmitHumanMessageHandler({
    messages,
    responseJobs,
    inbox: inboxStore,
    rootWorkspaceOf: () => Effect.succeed(ROOT),
    isProjectActiveWorkspace: (_projectId, workspaceId) =>
      Effect.succeed(workspaceId === ROOT || workspaceId === CHILD),
    isDirectChildOf: (_projectId, parentWorkspaceId, targetWorkspaceId) =>
      Effect.succeed(parentWorkspaceId === ROOT && targetWorkspaceId === CHILD),
  });
  return { handler, rows, jobs, inbox };
};

let harness: Harness;

beforeEach(() => {
  harness = makeHarness();
});

const submit = (
  target: Harness,
  args: Parameters<typeof envelope>[0],
  principal: Principal = HUMAN,
) =>
  run(
    target.handler.execute(envelope(args), externalContext(principal)) as never,
  );

describe("SubmitHumanMessage", () => {
  it.effect(
    "S2: accepts an authenticated human targeting the root workspace",
    () =>
      Effect.gen(function* () {
        const outcome = (yield* submit(harness, {
          messageId: "msg_0001",
          targetWorkspaceId: ROOT,
          bodyRef: "请帮我规划下一阶段",
        })) as never as {
          ok: boolean;
          value: {
            result: { state: string };
            events: ReadonlyArray<{ eventType: string }>;
          };
        };
        expect(outcome.ok).toBe(true);
        expect(outcome.value.result.state).toBe("Pending");
        expect(outcome.value.events).toHaveLength(1);
        expect(outcome.value.events[0]?.eventType).toBe(
          "HumanMessageSubmitted",
        );
        expect(harness.jobs.get("msg_0001")?.state).toEqual({ _tag: "Queued" });
      }),
  );

  it.effect(
    "S2: accepts an authenticated human targeting an active child workspace and rejects foreign/retired workspaces",
    () =>
      Effect.gen(function* () {
        const childOk = (yield* submit(harness, {
          messageId: "msg_0002_child",
          targetWorkspaceId: CHILD,
          bodyRef: "请检查 backend 子模块接口",
        })) as never as {
          ok: boolean;
          value: { result: { state: string } };
        };
        expect(childOk.ok).toBe(true);
        expect(harness.rows.get("msg_0002_child")?.rootWorkspaceId).toBe(CHILD);
        expect(harness.jobs.get("msg_0002_child")?.rootWorkspaceId).toBe(CHILD);
        expect(harness.inbox[0]?.recipientWorkspaceId).toBe(CHILD);

        const foreign = parse(WorkspaceId)(
          "ws_998f2b3c-4d5e-7abc-8def-0123456789ab",
        );
        const rejected = (yield* submit(harness, {
          messageId: "msg_0002_foreign",
          targetWorkspaceId: foreign,
          bodyRef: "foreign?",
        })) as never as { ok: boolean; error: { _tag: string } };
        expect(rejected.ok).toBe(false);
        expect(rejected.error._tag).toBe("AuthorityDenied");
      }),
  );

  it("S2: human-ness is the resolver's job — the handler trusts the authenticated context", () => {
    // The handler deliberately does NOT re-decide human-ness (governance
    // facts may list principals without a `user:` prefix); the resolver's
    // isAuthenticatedHuman is the single authority. The agent-negative case
    // is asserted at the resolver level below.
    expect(harness.handler.stopAdmission).toEqual({ _tag: "Unclassified" });
  });

  it.effect(
    "S1+S3: durable Pending row + HumanConversation inbox admission (≠HumanInput)",
    () =>
      Effect.gen(function* () {
        yield* submit(harness, {
          messageId: "msg_0004",
          targetWorkspaceId: ROOT,
          bodyRef: "正文",
        });
        const row = harness.rows.get("msg_0004");
        expect(row?.state).toBe("Pending");
        expect(row?.humanPrincipal).toBe(HUMAN);
        expect(row?.bodyRef).toBe("正文");
        const entry = harness.inbox[0];
        expect(entry?.kind).toBe("HumanConversation");
        expect(entry?.kind).not.toBe("HumanInput");
        expect(entry?.entryKey).toBe("humanmsg:msg_0004");
        expect(entry?.recipientWorkspaceId).toBe(ROOT);
      }),
  );

  it.effect(
    "S1: same messageId + same fingerprint converges (idempotent, one row, no extra event)",
    () =>
      Effect.gen(function* () {
        const args = {
          messageId: "msg_0005",
          targetWorkspaceId: ROOT,
          bodyRef: "同一条消息",
        };
        yield* submit(harness, args);
        const second = (yield* submit(harness, {
          ...args,
          commandId: "cmd_p14_0002",
        })) as never as {
          ok: boolean;
          value: { events: ReadonlyArray<unknown> };
        };
        expect(second.ok).toBe(true);
        expect(second.value.events).toHaveLength(0);
        expect(harness.rows.size).toBe(1);
      }),
  );

  it.effect(
    "S1: same messageId + different body rejects with IdempotencyConflict",
    () =>
      Effect.gen(function* () {
        yield* submit(harness, {
          messageId: "msg_0006",
          targetWorkspaceId: ROOT,
          bodyRef: "原消息",
        });
        const conflict = (yield* submit(harness, {
          messageId: "msg_0006",
          targetWorkspaceId: ROOT,
          bodyRef: "改了内容",
          commandId: "cmd_p14_0003",
        })) as never as { ok: boolean; error: { _tag: string } };
        expect(conflict.ok).toBe(false);
        expect(conflict.error._tag).toBe("IdempotencyConflict");
        expect(harness.rows.size).toBe(1);
      }),
  );

  it.effect(
    "S3: event carries humanPrincipal and never a senderWorkspaceId",
    () =>
      Effect.gen(function* () {
        const outcome = (yield* submit(harness, {
          messageId: "msg_0007",
          targetWorkspaceId: ROOT,
          bodyRef: "事件形状",
        })) as never as {
          ok: boolean;
          value: {
            events: ReadonlyArray<{ payload: Record<string, unknown> }>;
          };
        };
        expect(outcome.ok).toBe(true);
        const payload = outcome.value.events[0]?.payload ?? {};
        expect(payload.humanPrincipal).toBe(HUMAN);
        expect("senderWorkspaceId" in payload).toBe(false);
        expect(payload.rootWorkspaceId).toBe(ROOT);
      }),
  );

  it.effect(
    "S3: no Work/Steer artifacts (single HumanMessageSubmitted event)",
    () =>
      Effect.gen(function* () {
        const outcome = (yield* submit(harness, {
          messageId: "msg_0008",
          targetWorkspaceId: ROOT,
          bodyRef: "无 steer 语义",
        })) as never as {
          ok: boolean;
          value: { events: ReadonlyArray<{ eventType: string }> };
        };
        expect(outcome.ok).toBe(true);
        const eventTypes = outcome.value.events.map((event) => event.eventType);
        expect(eventTypes).toEqual(["HumanMessageSubmitted"]);
        expect(eventTypes).not.toContain("WorkSteered");
        expect(eventTypes).not.toContain("HumanInterventionApplied");
      }),
  );

  it.effect("rejects an empty bodyRef with ResourceExhausted", () =>
    Effect.gen(function* () {
      const outcome = (yield* submit(harness, {
        messageId: "msg_0009",
        targetWorkspaceId: ROOT,
        bodyRef: "",
      })) as never as { ok: boolean; error: { _tag: string } };
      expect(outcome.ok).toBe(false);
      expect(outcome.error._tag).toBe("ResourceExhausted");
    }),
  );

  it.effect(
    "accepts long human prompts exceeding 8,192 characters without truncating",
    () =>
      Effect.gen(function* () {
        const longBody = `${"A".repeat(25_000)}\nFINAL_MARKER`;
        const outcome = (yield* submit(harness, {
          messageId: "msg_0010_long",
          targetWorkspaceId: ROOT,
          bodyRef: longBody,
        })) as never as {
          ok: boolean;
          value: { result: { state: string } };
        };
        expect(outcome.ok).toBe(true);
        expect(outcome.value.result.state).toBe("Pending");
        expect(harness.rows.get("msg_0010_long")?.bodyRef).toBe(longBody);
      }),
  );

  it.effect(
    "parent-to-child unified delegation: allows System & ExecutionOrigin with workspace:<parentId> targeting direct child, and rejects External spoofing or non-parent",
    () =>
      Effect.gen(function* () {
        const parentPrincipal = parse(Principal)(`workspace:${ROOT}`);
        const childPrincipal = parse(Principal)(`workspace:${CHILD}`);

        const systemEnv = {
          ...(envelope({
            messageId: "msg_parent_sys_1",
            targetWorkspaceId: CHILD,
            bodyRef: "implement auth endpoint",
            commandId: "cmd_parent_sys_1",
          }) as unknown as Record<string, unknown>),
          resolvedAuthority: {
            _tag: "SubmitHumanMessageAuthority",
            principal: parentPrincipal,
            commandId: "cmd_parent_sys_1",
            semanticRequestFingerprint: "fp-1",
            projectId: PROJECT,
            targetWorkspaceId: CHILD,
            messageId: "msg_parent_sys_1",
            submissionOrigin: "System",
            senderWorkspaceId: ROOT,
          },
        };
        const sysOutcome = (yield* run(
          harness.handler.execute(systemEnv as never, {
            _tag: "System",
            principal: parentPrincipal,
            causationRef: "formation:initial-prompt",
          }) as never,
        )) as never as {
          ok: boolean;
          value: { result: { state: string } };
        };
        expect(sysOutcome.ok).toBe(true);
        expect(harness.rows.get("msg_parent_sys_1")?.humanPrincipal).toBe(
          parentPrincipal,
        );
        expect(harness.jobs.get("msg_parent_sys_1")?.rootWorkspaceId).toBe(
          CHILD,
        );

        const execEnv = {
          ...(envelope({
            messageId: "msg_parent_exec_1",
            targetWorkspaceId: CHILD,
            bodyRef: "switch to strict schema validation",
            commandId: "cmd_parent_exec_1",
          }) as unknown as Record<string, unknown>),
          resolvedAuthority: {
            _tag: "SubmitHumanMessageAuthority",
            principal: parentPrincipal,
            commandId: "cmd_parent_exec_1",
            semanticRequestFingerprint: "fp-2",
            projectId: PROJECT,
            targetWorkspaceId: CHILD,
            messageId: "msg_parent_exec_1",
            submissionOrigin: "ExecutionOrigin",
            senderWorkspaceId: ROOT,
          },
        };
        const execOutcome = (yield* run(
          harness.handler.execute(
            execEnv as never,
            {
              _tag: "ExecutionOrigin",
              principal: parentPrincipal,
              executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789ab",
              workspaceId: ROOT,
            } as never,
          ) as never,
        )) as never as { ok: boolean };
        expect(execOutcome.ok).toBe(true);
        expect(harness.rows.get("msg_parent_exec_1")?.humanPrincipal).toBe(
          parentPrincipal,
        );

        // External transport must never spoof workspace:<id> principal
        const spoofedExternal = (yield* submit(
          harness,
          {
            messageId: "msg_spoof_ext",
            targetWorkspaceId: CHILD,
            bodyRef: "spoofed",
          },
          parentPrincipal,
        )) as never as { ok: boolean; error: { _tag: string } };
        expect(spoofedExternal.ok).toBe(false);
        expect(spoofedExternal.error._tag).toBe("AuthorityDenied");

        // Non-parent (child targeting root) must be denied under System origin
        const nonParent = (yield* run(
          harness.handler.execute(
            envelope({
              messageId: "msg_non_parent",
              targetWorkspaceId: ROOT,
              bodyRef: "reverse direction",
            }),
            {
              _tag: "System",
              principal: childPrincipal,
              causationRef: "test",
            },
          ) as never,
        )) as never as { ok: boolean; error: { _tag: string } };
        expect(nonParent.ok).toBe(false);
        expect(nonParent.error._tag).toBe("AuthorityDenied");

        // Mismatched authority senderWorkspaceId must be denied
        const mismatchedAuth = (yield* run(
          harness.handler.execute(
            {
              ...(envelope({
                messageId: "msg_mismatch_sender",
                targetWorkspaceId: CHILD,
                bodyRef: "mismatch",
              }) as unknown as Record<string, unknown>),
              resolvedAuthority: {
                _tag: "SubmitHumanMessageAuthority",
                principal: parentPrincipal,
                commandId: "cmd_mismatch",
                semanticRequestFingerprint: "fp-3",
                projectId: PROJECT,
                targetWorkspaceId: CHILD,
                messageId: "msg_mismatch_sender",
                submissionOrigin: "System",
                senderWorkspaceId: CHILD,
              },
            } as never,
            {
              _tag: "System",
              principal: parentPrincipal,
              causationRef: "test",
            },
          ) as never,
        )) as never as { ok: boolean; error: { _tag: string } };
        expect(mismatchedAuth.ok).toBe(false);
        expect(mismatchedAuth.error._tag).toBe("AuthorityDenied");
      }),
  );
});

/**
 * P14 `01` §1 — resolver-level root-only + human enforcement (the authority
 * layer; mirrors the P12 authority-resolver harness). Seam S2.
 */
const decisionInput = (
  principal: Principal,
  payload: Record<string, unknown>,
  workspaceFact?: {
    readonly workspaceId: WorkspaceId;
    readonly projectId: ProjectId;
    readonly parentWorkspaceId: WorkspaceId | null;
    readonly lifecycle?: "Active" | "Retired";
  },
): never =>
  ({
    principal,
    submissionContext: { _tag: "External", principal },
    envelope: {
      commandType: "SubmitHumanMessage",
      commandId: "cmd_p14_resolve_1",
      projectId: PROJECT,
      actor: parse(Actor)("user:lgao"),
      issuedAt: "2026-09-23T05:00:00.000Z",
      payload,
    },
    semanticRequestFingerprint: "fingerprint-p14",
    canonicalFacts: {
      projectId: PROJECT,
      project: { rootWorkspaceId: ROOT },
      workspace: workspaceFact ?? {
        workspaceId: ROOT,
        projectId: PROJECT,
        parentWorkspaceId: null,
        lifecycle: "Active",
      },
    },
    grants: [],
    governance: { authenticatedHumans: [], directParentOf: [] },
    policy: {},
  }) as never;

const resolveError = (input: never): Effect.Effect<{ _tag: string }> =>
  Effect.gen(function* () {
    const resolver = yield* AuthorityResolverPort;
    return yield* Effect.flip(resolver.resolve(input));
  }).pipe(
    Effect.provide(AuthorityResolverPortLive),
  ) as unknown as Effect.Effect<{ _tag: string }>;

describe("resolver active-workspace exact binding (seam S2)", () => {
  it.effect(
    "user: principal + root or active child target resolves to SubmitHumanMessageAuthority",
    () =>
      Effect.gen(function* () {
        const rootFact = yield* Effect.provide(
          Effect.gen(function* () {
            const resolver = yield* AuthorityResolverPort;
            return yield* resolver.resolve(
              decisionInput(HUMAN, {
                messageId: "msg_resolve_1",
                targetWorkspaceId: ROOT,
                bodyRef: "hi",
              }),
            );
          }) as unknown as Effect.Effect<
            { readonly _tag: string; readonly targetWorkspaceId: string },
            never,
            AuthorityResolverPort
          >,
          AuthorityResolverPortLive,
        );
        expect(rootFact._tag).toBe("SubmitHumanMessageAuthority");
        expect(rootFact.targetWorkspaceId).toBe(ROOT);

        const childFact = yield* Effect.provide(
          Effect.gen(function* () {
            const resolver = yield* AuthorityResolverPort;
            return yield* resolver.resolve(
              decisionInput(
                HUMAN,
                {
                  messageId: "msg_resolve_child",
                  targetWorkspaceId: CHILD,
                  bodyRef: "hi child",
                },
                {
                  workspaceId: CHILD,
                  projectId: PROJECT,
                  parentWorkspaceId: ROOT,
                  lifecycle: "Active",
                },
              ),
            );
          }) as unknown as Effect.Effect<
            { readonly _tag: string; readonly targetWorkspaceId: string },
            never,
            AuthorityResolverPort
          >,
          AuthorityResolverPortLive,
        );
        expect(childFact._tag).toBe("SubmitHumanMessageAuthority");
        expect(childFact.targetWorkspaceId).toBe(CHILD);
      }),
  );

  it.effect(
    "retired or foreign workspace target is denied (active-workspace override rule)",
    () =>
      Effect.gen(function* () {
        const error = yield* resolveError(
          decisionInput(
            HUMAN,
            {
              messageId: "msg_resolve_2",
              targetWorkspaceId: CHILD,
              bodyRef: "hi retired child",
            },
            {
              workspaceId: CHILD,
              projectId: PROJECT,
              parentWorkspaceId: ROOT,
              lifecycle: "Retired",
            },
          ),
        );
        expect(error._tag).toBe("GovernanceOverrideDenied");
      }),
  );

  it.effect("agent principal is denied (existing governance denial path)", () =>
    Effect.gen(function* () {
      const error = yield* resolveError(
        decisionInput(AGENT, {
          messageId: "msg_resolve_3",
          targetWorkspaceId: ROOT,
          bodyRef: "agent",
        }),
      );
      expect(error._tag).toBe("NoApplicableGrant");
    }),
  );
});
