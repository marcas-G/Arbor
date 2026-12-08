import {
  type AcceptanceId,
  type Actor,
  type CommandId,
  type ExecutionId,
  Principal,
  ProjectId,
  parse,
  type Work,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import type { SessionId } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  deriveTranscriptPage,
  deriveWorkDetail,
  type TranscriptDeps,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000401");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000402",
);
const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000403");
const sessionId = "ses_01950000-0000-7000-8000-000000000404" as SessionId;

describe("Group 4 projection-runtime regressions", () => {
  it("paginates across conversationTurns truncation into legacy session entries without dropping or duplicating entries", async () => {
    const deps: TranscriptDeps = {
      conversationTurns: () =>
        Effect.succeed([
          {
            kind: "HumanConversationTurn",
            messageId: "msg_1",
            body: "one",
            occurredAt: "2026-12-06T00:00:01.000Z",
          },
          {
            kind: "AssistantConversationTurn",
            executionId: "exe_1",
            body: "two",
            occurredAt: "2026-12-06T00:00:02.000Z",
          },
          {
            kind: "HumanConversationTurn",
            messageId: "msg_2",
            body: "three",
            occurredAt: "2026-12-06T00:00:03.000Z",
          },
        ]),
      listSessionsByWorkspace: () => Effect.succeed([sessionId]),
      listEntries: (_sid, afterSequence, limit) => {
        const all = [
          {
            sessionId,
            sequence: 0,
            entryKind: "Observation" as const,
            payload: { ref: "s0" },
            createdAt: "2026-12-06T00:00:04.000Z",
          },
          {
            sessionId,
            sequence: 1,
            entryKind: "Observation" as const,
            payload: { ref: "s1" },
            createdAt: "2026-12-06T00:00:05.000Z",
          },
        ];
        return Effect.succeed(
          all.filter((r) => r.sequence > afterSequence).slice(0, limit),
        );
      },
      journalLastSequence: () => Effect.succeed(1),
    };

    const page1 = await Effect.runPromise(
      deriveTranscriptPage({ workspaceId, limit: 2 }, deps),
    );
    expect(page1.entries).toHaveLength(2);
    expect(
      page1.entries.map((e) => ("body" in e ? e.body : e.summaryRef)),
    ).toEqual(["one", "two"]);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await Effect.runPromise(
      deriveTranscriptPage(
        { workspaceId, limit: 2, cursor: page1.nextCursor },
        deps,
      ),
    );
    expect(page2.entries).toHaveLength(2);
    expect(
      page2.entries.map((e) => ("body" in e ? e.body : e.summaryRef)),
    ).toEqual(["three", "s0"]);
    expect(page2.nextCursor).toBeDefined();

    const page3 = await Effect.runPromise(
      deriveTranscriptPage(
        { workspaceId, limit: 2, cursor: page2.nextCursor },
        deps,
      ),
    );
    expect(page3.entries).toHaveLength(1);
    expect(page3.entries[0]).toMatchObject({ summaryRef: "s1" });
    expect(page3.nextCursor).toBeUndefined();
  });

  it("projects sealedReadOnly on deriveWorkDetail only when work is sealed", async () => {
    const baseWork: Work = {
      workId,
      projectId,
      workspaceId,
      objective: "Ship fix",
      why: "Critical",
      constraints: [],
      completionExpectation: "Verified",
      verificationMission: {} as Work["verificationMission"],
      provenance: {} as Work["provenance"],
      lifecycle: "Open",
      revision: parse(WorkRevision)(1),
    };

    const unsealed = await Effect.runPromise(
      deriveWorkDetail(
        { projectId, workspaceId, workId },
        {
          findWork: () => Effect.succeed(Option.some(baseWork)),
          findAcceptanceByWorkRevision: () =>
            Effect.succeed(
              Option.none<{
                acceptanceId: AcceptanceId;
                verificationId: never;
                targetWorkRevision: never;
                actor: Actor;
                acceptedAt: string;
              }>() as never,
            ),
          findVerification: () => Effect.succeed(Option.none()),
        },
      ),
    );
    expect(unsealed.sealedReadOnly).toBeUndefined();

    const sealed = await Effect.runPromise(
      deriveWorkDetail(
        { projectId, workspaceId, workId },
        {
          findWork: () =>
            Effect.succeed(
              Option.some({
                ...baseWork,
                sealing: {
                  sealedReadOnly: true,
                  reasonCode: "OriginEvidenceMissing",
                  sealedAt: "2026-12-06T00:00:01.000Z",
                  auditSummary: "Missing origin",
                  sealedByPrincipal: parse(Principal)("runtime:system"),
                  commandId:
                    "cmd_01950000-0000-7000-8000-000000000405" as CommandId,
                },
              }),
            ),
          findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
          findVerification: () => Effect.succeed(Option.none()),
        },
      ),
    );
    expect(sealed.sealedReadOnly).toBe(true);
    void ("" as unknown as ExecutionId);
  });
});
