import type { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeInMemoryClarificationStore } from "../src/runtime/clarification-store.js";
import { askQuestionHandler } from "../src/runtime/control-actions/ask-question.js";
import { handleClarificationsRoute } from "../src/transport/v1-workspace-session-clarification-handlers.js";

const projectId = parse(ProjectId)("prj_00000000-0000-7000-8000-000000000010");
const workspaceId = parse(WorkspaceId)(
  "ws_00000000-0000-7000-8000-000000000020",
);
const sessionId = parse(SessionId)("ses_00000000-0000-7000-8000-000000000030");
const executionId = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000040",
);
const workId = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000050");
const providerTurnId = parse(ProviderTurnId)(
  "ptn_00000000-0000-7000-8000-000000000060",
);

const SAMPLE_QUESTIONS = [
  {
    id: "auth_mode",
    question: "Which auth flow should we wire?",
    multiSelect: false,
    options: [
      { label: "Bearer token", recommended: true },
      { label: "Session cookie" },
    ],
  },
] as const;

describe("Wave 1A — ask_question handler & answer wakeup forwarding", () => {
  it("creates clarification and yields WorkEpisode waiting on InboxAdvanced", async () => {
    const store = makeInMemoryClarificationStore();
    const handler = askQuestionHandler({
      tx: {
        transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
      } as never,
      inbox: {
        currentSequence: () => Effect.succeed(7),
      },
      clarificationStore: store,
    });

    const outcome = await Effect.runPromise(
      handler.handle({
        action: { _tag: "AskQuestion", questions: [...SAMPLE_QUESTIONS] },
        invocation: {
          providerTurnId,
          outputPosition: 0,
          callRef: "call_work_ask",
          toolName: "ask_question",
          argumentsJson: "{}",
        },
        execution: {
          executionId,
          projectId,
          workspaceId,
          sessionId,
          binding: workspaceEpisodeExecution(workspaceId, {
            _tag: "WorkEpisode",
            workId,
            targetWorkRevision: 1 as never,
          }),
          admittedAt: "2026-12-09T00:00:00.000Z",
          stopRequestedAt: null,
          state: { status: "Active", settlement: null },
        } as never,
        context: {} as never,
      }),
    );

    expect(store.listForWorkspace(workspaceId)).toHaveLength(1);
    expect(outcome._tag).toBe("Settle");
    if (outcome._tag !== "Settle") return;
    expect(outcome.settlement._tag).toBe("Completed");
    if (outcome.settlement._tag !== "Completed") return;
    expect(outcome.settlement.result._tag).toBe("Yielded");
    if (outcome.settlement.result._tag !== "Yielded") return;
    expect(outcome.settlement.result.waitSpec.conditions[0]).toEqual({
      _tag: "InboxAdvanced",
      workspaceId,
      observedSequence: 7,
    });
  });

  it("forwards SubmitHumanMessage or SteerWork when answering a clarification card", async () => {
    const os = await import("node:os");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbor-clr-"));
    try {
      const { makeClarificationStore } = await import(
        "../src/runtime/clarification-store.js"
      );
      const store = makeClarificationStore(dataDir);
      const created1 = store.create({
        workspaceId,
        questions: [...SAMPLE_QUESTIONS],
      });
      const created2 = store.create({
        workspaceId,
        questions: [...SAMPLE_QUESTIONS],
      });

      const forwardedBodies: Array<Record<string, unknown>> = [];
      let activeWorkRow: {
        project_id: string;
        current_work_id: string | null;
        work_revision: number | null;
      } = {
        project_id: projectId,
        current_work_id: null,
        work_revision: null,
      };

      const fakeSql = {
        unsafe: vi.fn(() => Effect.succeed([activeWorkRow])),
      };
      const fakeHttp = {
        handle: vi.fn((req: { readonly body?: unknown }) => {
          forwardedBodies.push(req.body as Record<string, unknown>);
          return Effect.succeed({ status: 200, ok: true });
        }),
      };

      const invokeAnswer = async (requestId: string) => {
        const req = new PassThrough() as unknown as EventEmitter & {
          headers: Record<string, string>;
        };
        req.headers = {};
        let statusCode = 0;
        const chunks: Buffer[] = [];
        let finish!: () => void;
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const res = {
          writeHead(code: number) {
            statusCode = code;
            return res;
          },
          end(data?: Buffer | string) {
            if (data !== undefined) {
              chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
            }
            finish();
          },
        };
        const p = handleClarificationsRoute(
          req as never,
          res as never,
          `clarifications/${requestId}/answer`,
          "POST",
          workspaceId,
          dataDir,
          {
            authenticatorConfigured: false,
            sql: fakeSql as never,
            http: fakeHttp as never,
          },
        );
        (req as unknown as PassThrough).end(
          JSON.stringify({ answers: { auth_mode: ["Bearer token"] } }),
        );
        await p;
        await done;
        return statusCode;
      };

      expect(await invokeAnswer(created1.requestId)).toBe(200);
      expect(forwardedBodies[0]?.commandType).toBe("SubmitHumanMessage");
      expect(
        (forwardedBodies[0]?.payload as { bodyRef?: string } | undefined)
          ?.bodyRef,
      ).toContain("Bearer token");

      activeWorkRow = {
        project_id: projectId,
        current_work_id: workId,
        work_revision: 3,
      };
      expect(await invokeAnswer(created2.requestId)).toBe(200);
      expect(forwardedBodies[1]?.commandType).toBe("SteerWork");
      expect(
        (
          forwardedBodies[1]?.payload as
            | {
                expectedWorkRevision?: number;
                steer?: { operation: { guidance: string } };
              }
            | undefined
        )?.expectedWorkRevision,
      ).toBe(3);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
