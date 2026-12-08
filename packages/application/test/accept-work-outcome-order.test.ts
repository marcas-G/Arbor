import {
  AcceptanceId,
  Actor,
  CommandId,
  Principal,
  ProjectId,
  parse,
  Revision,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { makeAcceptWorkOutcomeHandler } from "../src/commands/accept-complete.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a2",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1");
const verificationId = parse(VerificationId)(
  "ver_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const acceptanceId = parse(AcceptanceId)(
  "acc_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a1");
const actor = parse(Actor)("user:human");

describe("AcceptWorkOutcome changeset merge ordering and fail-closed isolation", () => {
  it.effect(
    "does not merge child changeset onto parent workspace if completeWork invariants fail",
    () =>
      Effect.gen(function* () {
        let mergeCalls = 0;
        const handler = makeAcceptWorkOutcomeHandler({
          works: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  workId,
                  projectId,
                  workspaceId: childWorkspaceId,
                  lifecycle: "Open",
                  revision: parse(WorkRevision)(2),
                  activeExecutionId: null,
                  latestVerificationId: verificationId,
                  sealing: { sealedReadOnly: true },
                } as never),
              ),
          },
          workspaces: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  workspaceId: childWorkspaceId,
                  projectId,
                  parentWorkspaceId,
                } as never),
              ),
            clearCurrentWorkIfRevision: () => Effect.void,
          },
          verifications: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  verificationId,
                  projectId,
                  workId,
                  targetWorkRevision: parse(WorkRevision)(2),
                  state: { status: "Concluded", verdict: "Pass" },
                } as never),
              ),
          },
          acceptances: {
            insert: () => Effect.void,
            findByWorkRevision: () => Effect.succeed(Option.none()),
          },
          changesetMerge: {
            applyChangeset: () =>
              Effect.sync(() => {
                mergeCalls += 1;
                return { _tag: "Merged" as const };
              }),
          },
        });

        const result = yield* Effect.provideService(
          handler.execute(
            {
              commandType: "AcceptWorkOutcome",
              commandId,
              projectId,
              actor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                acceptanceId,
                workId,
                targetWorkRevision: parse(WorkRevision)(2),
                verificationId,
                changeset: {
                  baseSnapshotRef: "a".repeat(64) as never,
                  headSnapshotRef: "b".repeat(64) as never,
                  changedPaths: ["src/a.ts"],
                  diffBlobRef: "blob:diff",
                  withinResponsibilityScope: true,
                  outOfScopePaths: [],
                },
              },
            } as never,
            {
              _tag: "External",
              principal: parse(Principal)("user:human"),
            },
          ),
          TransactionScope,
          { session: { id: "accept-order-test" } },
        );

        expect(result.ok).toBe(false);
        expect(mergeCalls).toBe(0);
      }),
  );

  it.effect(
    "fails closed when an isolated child workspace changeset cannot be resolved",
    () =>
      Effect.gen(function* () {
        const handler = makeAcceptWorkOutcomeHandler({
          works: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  workId,
                  projectId,
                  workspaceId: childWorkspaceId,
                  lifecycle: "Open",
                  revision: parse(Revision)(2),
                  activeExecutionId: null,
                  latestVerificationId: verificationId,
                } as never),
              ),
          },
          workspaces: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  workspaceId: childWorkspaceId,
                  projectId,
                  parentWorkspaceId,
                  isolationRoot: {
                    _tag: "IsolatedSnapshotCopy",
                    copyPath: "/tmp/nonexistent",
                  },
                } as never),
              ),
            clearCurrentWorkIfRevision: () => Effect.void,
          },
          verifications: {
            findById: () =>
              Effect.succeed(
                Option.some({
                  verificationId,
                  projectId,
                  workId,
                  targetWorkRevision: parse(WorkRevision)(2),
                  state: { status: "Concluded", verdict: "Pass" },
                } as never),
              ),
          },
          acceptances: {
            insert: () => Effect.void,
            findByWorkRevision: () => Effect.succeed(Option.none()),
          },
          buildChildChangeset: () => Effect.succeed(undefined),
        });

        const result = yield* Effect.provideService(
          handler.execute(
            {
              commandType: "AcceptWorkOutcome",
              commandId,
              projectId,
              actor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                acceptanceId,
                workId,
                targetWorkRevision: parse(WorkRevision)(2),
                verificationId,
              },
            } as never,
            {
              _tag: "External",
              principal: parse(Principal)("user:human"),
            },
          ),
          TransactionScope,
          { session: { id: "accept-fail-closed-test" } },
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error._tag).toBe("AuthorityDenied");
        }
      }),
  );
});
