import {
  type CommandSubmissionContext,
  ProjectId,
  parse,
  WorkRevision,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  CommandGateway,
  type CommandHandler,
  makeCriticalSteerCommandHandler,
  makeRecordVerificationEvidenceHandler,
  makeResolveControlApprovalHandler,
  makeSetWorkspacePermissionModeHandler,
  makeSteerWorkHandler,
  makeSubmitHumanMessageHandler,
  semanticRequestFingerprint,
} from "../src/index.js";
import {
  childWsId,
  commandId,
  executionId,
  humanActor,
  humanPrincipal,
  makeGatewayHarness,
  messageId,
  parentAgentActor,
  parentAgentPrincipal,
  projectId,
  rootWsId,
  sqliteBusyError,
  verificationId,
  workId,
} from "./m2a-audit.support.js";

describe("M2A Audit Remediation — transient errors & approval checks", () => {
  describe("R6.3: SQLITE_BUSY / transient storage errors stay retryable", () => {
    it("preserves PersistenceUnavailable in SubmitHumanMessage instead of AuthorityDenied", async () => {
      const submitHandler = makeSubmitHumanMessageHandler({
        messages: {
          insertPending: () => Effect.void,
          findById: () => Effect.succeed(Option.none()),
        },
        responseJobs: { insert: () => Effect.void },
        inbox: { admitUpsert: () => Effect.void },
        rootWorkspaceOf: () =>
          Effect.fail(sqliteBusyError("ProjectRepository")),
      });
      const { app } = makeGatewayHarness([
        submitHandler as CommandHandler<unknown, unknown>,
      ]);
      const payload = {
        messageId,
        targetWorkspaceId: rootWsId,
        bodyRef: "hi",
      };
      const failure = await Effect.runPromise(
        Effect.flip(
          Effect.provide(
            Effect.gen(function* () {
              const gw = yield* CommandGateway;
              return yield* gw.execute(
                {
                  commandType: "SubmitHumanMessage",
                  commandId,
                  projectId,
                  actor: humanActor,
                  issuedAt: "2026-12-06T00:00:00.000Z",
                  payload,
                },
                { _tag: "External", principal: humanPrincipal },
                {
                  _tag: "SubmitHumanMessageAuthority",
                  principal: humanPrincipal,
                  commandId,
                  semanticRequestFingerprint: semanticRequestFingerprint({
                    commandType: "SubmitHumanMessage",
                    projectId,
                    actor: humanActor,
                    schemaVersion: "1",
                    payload,
                  }),
                  projectId,
                  targetWorkspaceId: rootWsId,
                  messageId: messageId as never,
                },
              );
            }),
            app,
          ),
        ),
      );
      expect(failure).toMatchObject({
        _tag: "PersistenceUnavailable",
        repository: "ProjectRepository",
        retryDisposition: "retryable",
      });
    });

    it("preserves PersistenceUnavailable in RecordVerificationEvidence instead of Effect.die", async () => {
      const evidenceHandler = makeRecordVerificationEvidenceHandler({
        verifications: {
          findById: () =>
            Effect.succeed(
              Option.some({
                verificationId,
                projectId,
                workId,
                targetWorkRevision: parse(WorkRevision)(1),
                verificationExecutionIds: [executionId],
                evidenceRefs: [],
                state: { status: "Open" },
              } as never),
            ),
        },
        evidence: {
          append: () => Effect.fail(sqliteBusyError("EvidenceRepository")),
          listByVerification: () => Effect.succeed([]),
        },
      });
      const failure = await Effect.runPromise(
        Effect.flip(
          evidenceHandler
            .execute(
              {
                commandType: "RecordVerificationEvidence",
                commandId,
                projectId,
                actor: humanActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload: {
                  verificationId,
                  evidence: {
                    evidenceId:
                      "evd_01950000-0000-7000-8000-000000000201" as never,
                    criterionId: "c1",
                    kind: "ReasoningTrace",
                    recordedAt: "2026-12-06T00:00:00.000Z",
                  },
                },
              },
              {
                _tag: "ExecutionOrigin",
                principal: humanPrincipal,
                executionId,
                fencingGeneration: 1 as never,
              },
            )
            .pipe(Effect.provideService(TransactionScope, {} as never)),
        ),
      );
      expect(failure).toMatchObject({
        _tag: "PersistenceUnavailable",
        repository: "EvidenceRepository",
        retryDisposition: "retryable",
      });
    });

    it("preserves PersistenceUnavailable and SteerWork rejections in CriticalSteer instead of Effect.die", async () => {
      const steerHandler = makeSteerWorkHandler({
        works: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workId,
                projectId,
                workspaceId: childWsId,
                lifecycle: "Open",
                revision: parse(WorkRevision)(5),
              } as never),
            ),
          refineIfRevision: () => Effect.void,
          replaceContractIfRevision: () => Effect.void,
        },
        inbox: { admitUpsert: () => Effect.void },
      });
      const criticalHandler = makeCriticalSteerCommandHandler({
        steerHandler,
        stopHandler: {
          commandType: "StopExecution",
          schemaVersion: "1",
          authority: {
            tag: "StopExecutionAuthority",
            targetMatches: () => true,
          },
          stopAdmission: { _tag: "StopControl" },
          execute: () => Effect.void as never,
        },
        executions: {
          findActiveMainByWorkspace: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: childWsId,
              } as never),
            ),
        },
      });

      const payload = {
        workId,
        workspaceId: childWsId,
        expectedWorkRevision: parse(WorkRevision)(1),
        provenance: { source: "HumanInput" as const },
        steer: {
          severity: "Critical" as const,
          operation: { kind: "DirectionGuidance" as const, guidance: "stop" },
        },
      };
      const unavailableErr = await Effect.runPromise(
        Effect.flip(
          criticalHandler
            .execute(
              {
                commandType: "SteerWork",
                commandId,
                projectId,
                actor: humanActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload,
                prepareCriticalSteerStop: () =>
                  Effect.succeed({ _tag: "Unavailable" }),
              },
              { _tag: "External", principal: humanPrincipal },
              undefined,
            )
            .pipe(Effect.provideService(TransactionScope, {} as never)),
        ),
      );
      expect(unavailableErr).toMatchObject({
        _tag: "PersistenceUnavailable",
        repository: "ExecutionRepository",
        retryDisposition: "retryable",
      });

      const steerFingerprint = semanticRequestFingerprint({
        commandType: "SteerWork",
        projectId,
        actor: humanActor,
        schemaVersion: "2",
        payload,
      });
      const stopFingerprint = semanticRequestFingerprint({
        commandType: "StopExecution",
        projectId,
        actor: humanActor,
        schemaVersion: "1",
        payload: { executionId },
      });
      const revisionRejected = await Effect.runPromise(
        criticalHandler
          .execute(
            {
              commandType: "SteerWork",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload,
              resolvedAuthority: {
                _tag: "SteerWorkAuthority",
                principal: humanPrincipal,
                commandId,
                semanticRequestFingerprint: steerFingerprint,
                projectId,
                targetWorkspaceId: childWsId,
                workId,
              },
              prepareCriticalSteerStop: () =>
                Effect.succeed({
                  _tag: "Ready",
                  executionId,
                  authority: {
                    _tag: "StopExecutionAuthority",
                    submissionOrigin: "External",
                    principal: humanPrincipal,
                    commandId,
                    semanticRequestFingerprint: stopFingerprint,
                    projectId,
                    executionId,
                  } as never,
                }),
            },
            { _tag: "External", principal: humanPrincipal },
            undefined,
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(revisionRejected).toMatchObject({
        ok: false,
        error: { _tag: "RevisionConflict", expected: 1, actual: 5 },
      });
    });
  });

  describe("R6.5: Control approval & workspace permission mode checks", () => {
    it("enforces projectId and active unstopped execution in ResolveControlApproval", async () => {
      const otherProjectId = parse(ProjectId)(
        "prj_01950000-0000-7000-8000-000000000999",
      );
      const approvalRecord = {
        approvalId: "cap_1",
        projectId: otherProjectId,
        workspaceId: rootWsId,
        executionId,
        state: "Pending" as const,
        revision: 0,
      };
      const handler = makeResolveControlApprovalHandler({
        approvals: {
          findById: () => Effect.succeed(Option.some(approvalRecord as never)),
          decide: () => Effect.die(new Error("must not decide")),
        },
        inbox: { markConsumed: () => Effect.void },
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: rootWsId,
                state: { status: "Settled" },
                stopRequestedAt: null,
              } as never),
            ),
        },
      });
      const wrongProject = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "ResolveControlApproval",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                approvalId: "cap_1",
                expectedRevision: 0,
                decision: "Approve",
                reason: null,
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(wrongProject).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });

      const stoppingExecHandler = makeResolveControlApprovalHandler({
        approvals: {
          findById: () =>
            Effect.succeed(
              Option.some({ ...approvalRecord, projectId } as never),
            ),
          decide: () => Effect.die(new Error("must not decide")),
        },
        inbox: { markConsumed: () => Effect.void },
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: rootWsId,
                state: { status: "Active" },
                stopRequestedAt: "2026-12-06T00:00:00.000Z",
              } as never),
            ),
        },
      });
      const stoppingRes = await Effect.runPromise(
        stoppingExecHandler
          .execute(
            {
              commandType: "ResolveControlApproval",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                approvalId: "cap_1",
                expectedRevision: 0,
                decision: "Approve",
                reason: null,
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(stoppingRes).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });
    });

    it("checks ancestor chain sandboxRevoked and populates effectiveResolution in SetWorkspacePermissionMode", async () => {
      const modes = new Map<string, never>();
      const handler = makeSetWorkspacePermissionModeHandler({
        workspaces: {
          findById: (id) =>
            Effect.succeed(
              id === rootWsId
                ? Option.some({
                    workspaceId: rootWsId,
                    projectId,
                    parentWorkspaceId: null,
                    lifecycle: "Active",
                  } as never)
                : id === childWsId
                  ? Option.some({
                      workspaceId: childWsId,
                      projectId,
                      parentWorkspaceId: rootWsId,
                      lifecycle: "Active",
                    } as never)
                  : Option.none(),
            ),
        },
        workspacePermissions: {
          getMode: () => Effect.succeed(Option.none()),
          listModesByProject: () => Effect.succeed([...modes.values()]),
          setMode: ({ record, expectedRevision }) =>
            Effect.succeed(
              Option.some({ ...record, revision: expectedRevision + 1 }),
            ),
        },
        authorizations: {
          findCurrent: (_prjId, wsId) =>
            Effect.succeed(
              wsId === rootWsId
                ? Option.some({ state: "Revoked" } as never)
                : Option.some({ state: "Granted" } as never),
            ),
        },
        clock: { now: () => Effect.succeed("2026-12-06T00:00:00.000Z") },
      });

      const agentDenied = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "SetWorkspacePermissionMode",
              commandId,
              projectId,
              actor: parentAgentActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workspaceId: childWsId,
                permissionMode: "Ask",
                expectedRevision: 0,
              },
            },
            {
              _tag: "ExecutionOrigin",
              principal: parentAgentPrincipal,
              executionId,
              fencingGeneration: 1 as never,
            } as CommandSubmissionContext,
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(agentDenied).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });

      const humanSet = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "SetWorkspacePermissionMode",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workspaceId: childWsId,
                permissionMode: "Ask",
                expectedRevision: 0,
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(humanSet.ok).toBe(true);
      if (humanSet.ok) {
        expect(humanSet.value.result.effectiveMode).toBe("Plan");
      }
    });
  });
});
