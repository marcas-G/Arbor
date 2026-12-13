import type { AttentionRes } from "@arbor/api-contracts";
import {
  type AuthorityDecisionInput,
  AuthorityResolverPort,
  AuthorityResolverPortLive,
  type AuthorityResolverPortService,
  type CommandGatewayService,
  makeRetryVerificationHandler,
} from "@arbor/application";
import { TransactionScope } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { resolveCompositionGovernance } from "../src/composition.js";
import { externalContext } from "../src/transport/auth.js";
import {
  makeExternalSubmission,
  viewQueryFaceWithRetryAvailability,
} from "../src/transport/composition.js";

const attention: AttentionRes = {
  rows: [
    {
      source: "VerifierOrphan",
      severity: "Attention",
      targetWorkspaceId: "ws_owner" as never,
      dedupKey: "verifier-orphan:ver_1",
      summaryRef: "orphan",
      occurredAt: "2026-10-12T00:00:00.000Z",
      workId: "wrk_1" as never,
      verificationId: "ver_1" as never,
      targetWorkRevision: 3,
    },
  ],
};

describe("RetryVerification availability projection", () => {
  it.effect(
    "exposes a row action only when the same resolver authorizes the exact server-authenticated principal and target",
    () =>
      Effect.gen(function* () {
        const seen: AuthorityDecisionInput[] = [];
        const port = {
          query: () =>
            Effect.succeed({ value: attention, watermark: 8, lag: 0 }),
        };
        const resolver: AuthorityResolverPortService = {
          resolve: (input) => {
            seen.push(input);
            const row = attention.rows[0];
            if (
              row?.workId === undefined ||
              row.verificationId === undefined ||
              row.targetWorkRevision === undefined
            ) {
              return Effect.never;
            }
            return Effect.succeed({
              _tag: "RetryVerificationAuthority",
              principal: input.principal,
              commandId: input.envelope.commandId,
              semanticRequestFingerprint: input.semanticRequestFingerprint,
              projectId: input.envelope.projectId,
              targetWorkspaceId: row.targetWorkspaceId,
              currentOwnerId: row.targetWorkspaceId,
              workId: row.workId,
              expectedWorkRevision: row.targetWorkRevision,
              verificationId: row.verificationId,
              settledVerifierExecutionIds: [],
            });
          },
          resolveInvocation: () => Effect.never,
          resolveApproval: () => Effect.never,
        };
        const loadInputs = (envelope: unknown) => {
          expect(envelope).toMatchObject({
            commandType: "RetryVerification",
            payload: {
              workId: "wrk_1",
              verificationId: "ver_1",
              expectedWorkRevision: 3,
            },
          });
          return Effect.succeed({
            canonicalFacts: {},
            grants: [],
            governance: { authenticatedHumans: [], directParentOf: [] },
            policy: {},
          } as never);
        };
        const face = viewQueryFaceWithRetryAvailability(
          port as never,
          resolver,
          loadInputs as never,
        );
        const result = yield* face.query(
          "attention",
          { projectId: "prj_1" as never },
          undefined,
          "user:local" as never,
        );

        expect(result.value.rows[0]?.availableActions).toEqual([
          "RetryVerification",
        ]);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.principal).toBe("user:local");
        expect(seen[0]?.submissionContext).toMatchObject({
          _tag: "External",
          principal: "user:local",
        });
      }),
  );

  it.effect(
    "hides the action for denial and does not infer it from stale or absent authority facts",
    () =>
      Effect.gen(function* () {
        const port = {
          query: () =>
            Effect.succeed({ value: attention, watermark: 8, lag: 0 }),
        };
        const resolver = {
          resolve: () => Effect.fail({ _tag: "AuthorityDenied" }),
        } as never;
        const face = viewQueryFaceWithRetryAvailability(
          port as never,
          resolver,
          (() => Effect.succeed({}) as never) as never,
        );
        const result = yield* face.query(
          "attention",
          { projectId: "prj_1" as never },
          undefined,
          "user:local" as never,
        );
        expect(result.value.rows[0]?.availableActions).toBeUndefined();
      }),
  );

  it.effect(
    "shows UnboundLegacy only to the current direct-Parent human and never via row placement alone",
    () =>
      Effect.gen(function* () {
        const projection = {
          commandId: "cmd_018f2b3c-4d5e-7abc-8def-01234567c101" as never,
          projectId: "prj_1" as never,
          sourceWorkId: "wrk_child" as never,
          sourceVerificationId: "ver_source" as never,
          disposition: "UnboundLegacy" as const,
          reasonCode: "OriginEvidenceIncomplete" as const,
          ownerWorkspaceId: "ws_child" as never,
          recipientWorkspaceId: "ws_parent" as never,
          rootWorkspaceId: "ws_root" as never,
          createdAt: "2026-10-17T00:00:00.000Z",
          revision: 2,
          updatedAt: "2026-10-17T00:00:02.000Z",
        };
        const row = {
          entryKey: `retry-verification-unbound:${projection.commandId}`,
          kind: "Governance" as const,
          summary:
            "A historical RetryVerification receipt has incomplete origin evidence.",
          watermark: 12,
          target: {
            kind: "RetryVerificationUnboundLegacy" as const,
            commandId: projection.commandId,
            projectId: projection.projectId,
            sourceWorkId: projection.sourceWorkId,
            sourceVerificationId: projection.sourceVerificationId,
            disposition: projection.disposition,
            reasonCode: projection.reasonCode,
            createdAt: projection.createdAt,
            revision: projection.revision,
            updatedAt: projection.updatedAt,
          },
        };
        const port = {
          query: () =>
            Effect.succeed({
              value: { unconsumed: [row] },
              watermark: 12,
              lag: 0,
            }),
        };
        const loadInputs = () =>
          Effect.succeed({
            canonicalFacts: {
              projectId: projection.projectId,
              project: { rootWorkspaceId: projection.rootWorkspaceId },
              work: {
                workId: projection.sourceWorkId,
                projectId: projection.projectId,
                workspaceId: projection.ownerWorkspaceId,
              },
              workspace: {
                workspaceId: projection.ownerWorkspaceId,
                projectId: projection.projectId,
                parentWorkspaceId: projection.recipientWorkspaceId,
              },
            },
            grants: [],
            governance: {
              authenticatedHumans: [],
              directParentOf: [
                {
                  workspaceId: projection.ownerWorkspaceId,
                  parentPrincipal: "user:parent",
                },
              ],
            },
            policy: {},
          } as never);
        const face = viewQueryFaceWithRetryAvailability(
          port as never,
          {} as never,
          loadInputs as never,
          () => Effect.succeed([projection]),
        );
        const authorized = yield* face.query(
          "inbox-view",
          { workspaceId: projection.recipientWorkspaceId },
          undefined,
          "user:parent" as never,
        );
        expect(authorized.value.unconsumed).toHaveLength(1);
        const repeated = yield* face.query(
          "inbox-view",
          { workspaceId: projection.recipientWorkspaceId },
          undefined,
          "user:parent" as never,
        );
        expect(repeated.value.unconsumed).toHaveLength(1);
        const denied = yield* face.query(
          "inbox-view",
          { workspaceId: projection.recipientWorkspaceId },
          undefined,
          "user:other" as never,
        );
        expect(denied.value.unconsumed).toEqual([]);
        const agentDenied = yield* face.query(
          "inbox-view",
          { workspaceId: projection.recipientWorkspaceId },
          undefined,
          "agent:workspace-parent" as never,
        );
        expect(agentDenied.value.unconsumed).toEqual([]);
      }),
  );

  it.effect(
    "executes child-workspace RetryVerification end-to-end and matches UnboundLegacy visibility for single-user user:local",
    () =>
      Effect.gen(function* () {
        const projectId = "prj_018f2b3c-4d5e-7abc-8def-01234567d101";
        const rootWorkspaceId = "ws_018f2b3c-4d5e-7abc-8def-01234567d102";
        const childWorkspaceId = "ws_018f2b3c-4d5e-7abc-8def-01234567d103";
        const workId = "wrk_018f2b3c-4d5e-7abc-8def-01234567d104";
        const sourceVerificationId = "ver_018f2b3c-4d5e-7abc-8def-01234567d105";
        const successorVerificationId =
          "ver_018f2b3c-4d5e-7abc-8def-01234567d106";
        const oldExecutionId = "exe_018f2b3c-4d5e-7abc-8def-01234567d107";
        const newExecutionId = "exe_018f2b3c-4d5e-7abc-8def-01234567d108";
        const commandId = "cmd_018f2b3c-4d5e-7abc-8def-01234567d109";

        const singleUserGovernance = resolveCompositionGovernance({});
        expect(singleUserGovernance).toEqual({
          authenticatedHumans: ["user:local"],
          directParentOf: [],
        });

        const mission = {
          goal: "independently verify child work",
          criteria: [
            {
              criterionId: "proof",
              requirement: "proof.txt is correct",
              required: true,
            },
          ],
          riskRequirements: [],
        };
        const work = {
          workId,
          projectId,
          workspaceId: childWorkspaceId,
          objective: "verify child deliverable",
          why: "check end-to-end single-user child RetryVerification",
          constraints: [],
          completionExpectation: "proof is verified",
          verificationMission: mission,
          revision: 2,
          lifecycle: "Open",
        };
        const initialVerification = {
          verificationId: sourceVerificationId,
          workId,
          targetWorkRevision: 2,
          ownerWorkspaceId: childWorkspaceId,
          missionSnapshot: mission,
          targetDeliverables: [],
          targetArtifactVersions: [],
          targetEnvironmentRevision: null,
          environmentSnapshotRef: null,
          evidenceRefs: [],
          verificationExecutionIds: [oldExecutionId],
          summaryRef: null,
          state: { status: "Open" },
        };
        const settledVerifierExecution = {
          executionId: oldExecutionId,
          projectId,
          workspaceId: childWorkspaceId,
          binding: {
            _tag: "ExecutionBoundAgentBinding",
            parentExecutionId: null,
            mission: "verify",
          },
          sessionId: "ses_018f2b3c-4d5e-7abc-8def-01234567d10a",
          admittedAt: "2026-10-17T00:00:00.000Z",
          stopRequestedAt: null,
          state: {
            status: "Settled",
            settlement: { _tag: "Completed", result: { _tag: "NoOp" } },
          },
        };

        let storedVerification: typeof initialVerification | undefined =
          initialVerification;
        let storedSummary: Uint8Array | undefined;
        let storedOrigin: unknown;
        const verifications = {
          findById: (id: string) =>
            Effect.succeed(
              storedVerification?.verificationId === id
                ? Option.some(storedVerification as never)
                : Option.none(),
            ),
          findByExecutionId: (id: string) =>
            Effect.succeed(
              storedVerification?.verificationExecutionIds.includes(id as never)
                ? Option.some(storedVerification as never)
                : Option.none(),
            ),
          findOpenByWorkRevision: () =>
            Effect.succeed(
              storedVerification?.state.status === "Open"
                ? Option.some(storedVerification as never)
                : Option.none(),
            ),
          concludeIfOpen: (
            id: string,
            verdict: string,
            summaryRef: string,
            conclusionReason: string,
          ) => {
            if (
              storedVerification?.verificationId !== id ||
              storedVerification.state.status !== "Open"
            ) {
              return Effect.succeed(Option.none());
            }
            storedVerification = {
              ...storedVerification,
              summaryRef,
              state: { status: "Concluded", verdict, conclusionReason },
            } as never;
            return Effect.succeed(Option.some(storedVerification as never));
          },
          insert: (
            verification: unknown,
            _projectId: string,
            ownerWorkspaceId: string,
          ) => {
            storedVerification = {
              ...(verification as typeof initialVerification),
              ownerWorkspaceId,
            };
            return Effect.void;
          },
        };

        const handler = makeRetryVerificationHandler({
          works: {
            findById: () => Effect.succeed(Option.some(work as never)),
          } as never,
          verifications: verifications as never,
          executions: {
            findById: () =>
              Effect.succeed(Option.some(settledVerifierExecution as never)),
          } as never,
          projects: {
            findById: () =>
              Effect.succeed(Option.some({ rootWorkspaceId } as never)),
          } as never,
          workspaces: {
            findById: (id: string) =>
              Effect.succeed(
                id === childWorkspaceId
                  ? Option.some({
                      workspaceId: childWorkspaceId,
                      projectId,
                      parentWorkspaceId: rootWorkspaceId,
                    } as never)
                  : Option.none(),
              ),
          } as never,
          origins: {
            insertOrigin: (origin: unknown) => {
              storedOrigin = origin;
              return Effect.void;
            },
          } as never,
          clock: {
            now: () => Effect.succeed("2026-10-17T00:00:05.000Z"),
          } as never,
          blobs: {
            put: (bytes: Uint8Array) => {
              storedSummary = bytes.slice();
              return Effect.succeed("blob:child-orphan-summary");
            },
            get: () => Effect.succeed(storedSummary ?? new Uint8Array()),
          } as never,
          governance: singleUserGovernance,
          start: {
            works: {
              findById: () => Effect.succeed(Option.some(work as never)),
            },
            verifications,
            environmentRevisions: {
              current: () => Effect.succeed(Option.none()),
            },
            deliverables: {
              findById: () => Effect.succeed(Option.none()),
              listArtifacts: () => Effect.succeed([]),
            },
          } as never,
          conclude: {
            verifications,
            evidence: { listByVerification: () => Effect.succeed([]) },
            works: {
              findById: () => Effect.succeed(Option.some(work as never)),
            },
          } as never,
        });

        const resolver = yield* Effect.provide(
          Effect.gen(function* () {
            return yield* AuthorityResolverPort;
          }),
          AuthorityResolverPortLive,
        );
        const makeLoadInputs =
          (governance: typeof singleUserGovernance) => () =>
            Effect.succeed({
              canonicalFacts: {
                projectId,
                project: { rootWorkspaceId },
                work: {
                  workId,
                  projectId,
                  workspaceId: childWorkspaceId,
                  lifecycle: "Open",
                  revision: 2,
                },
                workspace: {
                  workspaceId: childWorkspaceId,
                  projectId,
                  parentWorkspaceId: rootWorkspaceId,
                },
                retryVerification: {
                  verificationId: sourceVerificationId,
                  workId,
                  ownerWorkspaceId: childWorkspaceId,
                  targetWorkRevision: 2,
                  state: "Open",
                  verifierExecutions: [
                    {
                      executionId: oldExecutionId,
                      projectId,
                      workspaceId: childWorkspaceId,
                      status: "Settled",
                      executionBound: true,
                      boundToVerification: true,
                    },
                  ],
                },
              },
              grants: [],
              governance,
              policy: {},
            } as never);

        const childAttention: AttentionRes = {
          rows: [
            {
              source: "VerifierOrphan",
              severity: "Attention",
              targetWorkspaceId: childWorkspaceId as never,
              dedupKey: `verifier-orphan:${sourceVerificationId}`,
              summaryRef: "orphan",
              occurredAt: "2026-10-17T00:00:00.000Z",
              workId: workId as never,
              verificationId: sourceVerificationId as never,
              targetWorkRevision: 2,
            },
          ],
        };
        const unboundProjection = {
          commandId: "cmd_018f2b3c-4d5e-7abc-8def-01234567d10b" as never,
          projectId: projectId as never,
          sourceWorkId: workId as never,
          sourceVerificationId: sourceVerificationId as never,
          disposition: "UnboundLegacy" as const,
          reasonCode: "OriginEvidenceIncomplete" as const,
          ownerWorkspaceId: childWorkspaceId as never,
          recipientWorkspaceId: rootWorkspaceId as never,
          rootWorkspaceId: rootWorkspaceId as never,
          createdAt: "2026-10-17T00:00:00.000Z",
          revision: 1,
          updatedAt: "2026-10-17T00:00:01.000Z",
        };
        const unboundRow = {
          entryKey: `retry-verification-unbound:${unboundProjection.commandId}`,
          kind: "Governance" as const,
          summary:
            "A historical RetryVerification receipt has incomplete origin evidence.",
          watermark: 12,
          target: {
            kind: "RetryVerificationUnboundLegacy" as const,
            commandId: unboundProjection.commandId,
            projectId: unboundProjection.projectId,
            sourceWorkId: unboundProjection.sourceWorkId,
            sourceVerificationId: unboundProjection.sourceVerificationId,
            disposition: unboundProjection.disposition,
            reasonCode: unboundProjection.reasonCode,
            createdAt: unboundProjection.createdAt,
            revision: unboundProjection.revision,
            updatedAt: unboundProjection.updatedAt,
          },
        };
        const multiViewPort = {
          query: (view: string) =>
            Effect.succeed({
              value:
                view === "attention"
                  ? childAttention
                  : { unconsumed: [unboundRow] },
              watermark: 12,
              lag: 0,
            }),
        };

        const face = viewQueryFaceWithRetryAvailability(
          multiViewPort as never,
          resolver,
          makeLoadInputs(singleUserGovernance) as never,
          () => Effect.succeed([unboundProjection]),
        );
        const attentionRes = yield* face.query(
          "attention",
          { projectId: projectId as never },
          undefined,
          "user:local" as never,
        );
        expect(attentionRes.value.rows[0]?.availableActions).toEqual([
          "RetryVerification",
        ]);
        const localInbox = yield* face.query(
          "inbox-view",
          { workspaceId: rootWorkspaceId as never },
          undefined,
          "user:local" as never,
        );
        expect(localInbox.value.unconsumed).toHaveLength(1);
        const otherHumanInbox = yield* face.query(
          "inbox-view",
          { workspaceId: rootWorkspaceId as never },
          undefined,
          "user:other" as never,
        );
        expect(otherHumanInbox.value.unconsumed).toEqual([]);

        const multiHumanFace = viewQueryFaceWithRetryAvailability(
          multiViewPort as never,
          resolver,
          makeLoadInputs({
            authenticatedHumans: ["user:local" as never, "user:other" as never],
            directParentOf: [],
          }) as never,
          () => Effect.succeed([unboundProjection]),
        );
        const authOtherInbox = yield* multiHumanFace.query(
          "inbox-view",
          { workspaceId: rootWorkspaceId as never },
          undefined,
          "user:other" as never,
        );
        expect(authOtherInbox.value.unconsumed).toEqual([]);
        const authOtherAttention = yield* multiHumanFace.query(
          "attention",
          { projectId: projectId as never },
          undefined,
          "user:other" as never,
        );
        expect(
          authOtherAttention.value.rows[0]?.availableActions,
        ).toBeUndefined();

        const unauthFace = viewQueryFaceWithRetryAvailability(
          multiViewPort as never,
          resolver,
          makeLoadInputs({
            authenticatedHumans: [],
            directParentOf: [],
          }) as never,
          () => Effect.succeed([unboundProjection]),
        );
        const unauthLocalInbox = yield* unauthFace.query(
          "inbox-view",
          { workspaceId: rootWorkspaceId as never },
          undefined,
          "user:local" as never,
        );
        expect(unauthLocalInbox.value.unconsumed).toEqual([]);
        const unauthLocalAttention = yield* unauthFace.query(
          "attention",
          { projectId: projectId as never },
          undefined,
          "user:local" as never,
        );
        expect(
          unauthLocalAttention.value.rows[0]?.availableActions,
        ).toBeUndefined();

        const submission = makeExternalSubmission({
          resolver,
          gateway: {
            execute: (
              ...args: Parameters<CommandGatewayService["execute"]>
            ) => {
              const [envelope, context, authority] = args;
              return Effect.map(
                Effect.provideService(
                  handler.execute(
                    {
                      ...envelope,
                      resolvedAuthority: authority,
                    } as never,
                    context,
                  ),
                  TransactionScope,
                  { session: { id: "single-user-child-retry-e2e" } },
                ),
                (outcome) =>
                  outcome.ok
                    ? ({
                        commandId: envelope.commandId,
                        resolution: {
                          _tag: "Committed",
                          result: outcome.value.result,
                        },
                      } as never)
                    : ({
                        commandId: envelope.commandId,
                        resolution: {
                          _tag: "TerminalRejected",
                          error: outcome.error,
                        },
                      } as never),
              );
            },
          } as never,
          registry: {
            lookup: (commandType: string) =>
              commandType === "RetryVerification"
                ? Option.some(handler as never)
                : Option.none(),
          } as never,
          loadInputs: makeLoadInputs(singleUserGovernance) as never,
        });

        const submitted = yield* submission.submit(
          "user:local" as never,
          externalContext("user:local" as never),
          {
            commandType: "RetryVerification",
            commandId,
            projectId,
            actor: "user:local",
            issuedAt: "2026-10-17T00:00:04.000Z",
            payload: {
              workId,
              verificationId: sourceVerificationId,
              expectedWorkRevision: 2,
              summaryContent: "verifier settled before concluding",
              successorVerificationId,
              verifierExecutionId: newExecutionId,
            },
          },
        );
        expect(submitted).toMatchObject({
          ok: true,
          status: 200,
          body: {
            commandId,
            resolution: "Committed",
            result: {
              workId,
              orphanedVerificationId: sourceVerificationId,
              successorVerificationId,
              verifierExecutionId: newExecutionId,
              state: "OrphanedAndRetried",
            },
          },
        });
        expect(storedVerification).toMatchObject({
          verificationId: successorVerificationId,
          ownerWorkspaceId: childWorkspaceId,
          verificationExecutionIds: [newExecutionId],
          state: { status: "Open" },
        });
        expect(storedOrigin).toMatchObject({
          commandId,
          actor: "user:local",
          sourceVerificationId,
          successorVerificationId,
        });
      }),
  );
});
