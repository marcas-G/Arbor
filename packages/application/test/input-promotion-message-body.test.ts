import {
  ExecutionId,
  MessageId,
  messageEntryKey,
  ProjectId,
  parse,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  BlobStorePort,
  ExecutionRepository,
  InboxProjectionStore,
  MessageStore,
  SessionRepository,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  InputPromotionService,
  InputPromotionServiceLive,
} from "../src/input-promotion.js";

const PROJECT = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000101");
const PARENT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000102");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000103");
const PARENT_SES = parse(SessionId)("ses_01950000-0000-7000-8000-000000000104");
const EXEC = parse(ExecutionId)("exe_01950000-0000-7000-8000-000000000105");
const MSG = parse(MessageId)("msg_01950000-0000-7000-8000-000000000106");

describe("InputPromotionService message body dereferencing", () => {
  it("dereferences MessageStore + BlobStorePort so Parent receives full Child message body instead of header only", async () => {
    let appendedText = "";
    const bodyText =
      "Interface conflict: AuthTokenV2 requires refreshEpoch, which BillingClient does not supply.";
    const entryKey = messageEntryKey(MSG);

    const deps = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "test" },
          }),
      } as never),
      Layer.succeed(InboxProjectionStore, {
        findByKey: () =>
          Effect.succeed(
            Option.some({
              recipientWorkspaceId: PARENT_WS,
              entryKey,
              kind: "Message" as const,
              summary: `DecisionRequest from ${CHILD_WS}`,
              admittedAt: "2026-12-03T10:00:00.000Z",
            }),
          ),
        markConsumed: () => Effect.void,
      } as never),
      Layer.succeed(SessionRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              sessionId: PARENT_SES,
              binding: { _tag: "WorkspacePrimary", workspaceId: PARENT_WS },
              contextEpoch: 0,
            }),
          ),
        appendItemIdempotent: (
          _sid: unknown,
          input: { item: { text: string } },
        ) =>
          Effect.sync(() => {
            appendedText = input.item.text;
            return { sequence: 1, inserted: true };
          }),
      } as never),
      Layer.succeed(ExecutionRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId: EXEC,
              projectId: PROJECT,
              workspaceId: PARENT_WS,
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId: PARENT_WS,
                episode: {
                  _tag: "InboxEpisode",
                  entryKey,
                  inputKind: "Message",
                },
              },
              sessionId: PARENT_SES,
              admittedAt: "2026-12-03T10:00:00.000Z",
              stopRequestedAt: null,
              state: { status: "Active", settlement: null },
            }),
          ),
      } as never),
      Layer.succeed(MessageStore, {
        findById: (id: MessageId) =>
          id === MSG
            ? Effect.succeed(
                Option.some({
                  messageId: MSG,
                  projectId: PROJECT,
                  senderWorkspaceId: CHILD_WS,
                  createdAt: "2026-12-03T10:00:00.000Z",
                  message: {
                    kind: "DecisionRequest" as const,
                    recipientWorkspaceId: PARENT_WS,
                    bodyRef: "blob:decision-body",
                    urgency: "Normal" as const,
                  },
                }),
              )
            : Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(BlobStorePort, {
        get: (ref: string) =>
          ref === "blob:decision-body"
            ? Effect.succeed(new TextEncoder().encode(bodyText))
            : Effect.die("unexpected blob"),
        put: () => Effect.die("unused"),
        stream: () => Effect.die("unused"),
      } as never),
    );

    const app = Layer.provideMerge(InputPromotionServiceLive, deps);
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* InputPromotionService;
        yield* svc.promoteInbox({
          workspaceId: PARENT_WS,
          entryKey,
          targetSessionId: PARENT_SES,
          delivery: "Queue",
          fence: {
            executionId: EXEC,
            workerId: "w",
            workerIncarnationId: "i",
            fencingGeneration: 0 as never,
          },
        });
      }).pipe(Effect.provide(app)),
    );

    expect(appendedText).toContain(`DecisionRequest from ${CHILD_WS}`);
    expect(appendedText).toContain(bodyText);
  });
});
