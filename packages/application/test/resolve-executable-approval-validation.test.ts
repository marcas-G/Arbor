import type {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  WorkspaceId,
} from "@arbor/domain";
import type {
  ExecutableApprovalRecord,
  ExecutableApprovalStoreService,
  ExecutionRepositoryService,
} from "@arbor/ports";
import { TransactionScope } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { makeResolveExecutableApprovalHandler } from "../src/commands/resolve-executable-approval.js";

const projectId = "prj_00000000-0000-7000-8000-000000000001" as ProjectId;
const workspaceId = "ws_00000000-0000-7000-8000-000000000001" as WorkspaceId;
const executionId = "exe_00000000-0000-7000-8000-000000000001" as ExecutionId;
const commandId = "cmd_00000000-0000-7000-8000-000000000001" as CommandId;
const actor = "user:local" as Principal;

const makeApproval = (argumentsJson: string): ExecutableApprovalRecord => ({
  approvalId: "eap_test_1",
  routeKind: "Executable",
  revision: 0,
  state: "Pending",
  projectId,
  workspaceId,
  executionId,
  logicalStepNo: 1,
  repairAttempt: 0,
  actionIndex: 0,
  logicalActionId: "lac_1" as never,
  subject: actor,
  callRef: "call-1",
  toolInvocationId: "tin_1" as never,
  toolName: "shell",
  toolVersion: "2",
  sideEffectSemantics: "Reconcilable",
  argumentsJson,
  actionDigest: "digest-1",
  targetResourceSpaceIds: ["rsp_1"],
  controlBasisDigest: "basis-1",
  requestedAt: "2026-11-29T00:00:00.000Z",
  expiresAt: "2026-11-29T01:00:00.000Z",
  decidedAt: null,
  decidedBy: null,
  decisionReason: null,
  cancelledAt: null,
  cancelledBy: null,
  cancellationReason: null,
  consumedAt: null,
  consumedBy: null,
});

const makeHandler = (argumentsJson: string) => {
  const approval = makeApproval(argumentsJson);
  const approvals: Pick<ExecutableApprovalStoreService, "findById" | "decide"> =
    {
      findById: (id) =>
        Effect.succeed(
          id === approval.approvalId ? Option.some(approval) : Option.none(),
        ),
      decide: (input) =>
        Effect.succeed(
          Option.some({
            ...approval,
            state: input.decision === "Approve" ? "Approved" : "Rejected",
            revision: approval.revision + 1,
          }),
        ),
    };
  const executions: Pick<ExecutionRepositoryService, "findById"> = {
    findById: () =>
      Effect.succeed(
        Option.some({
          executionId,
          projectId,
          workspaceId,
          focusWorkId: null,
          episode: { _tag: "Idle" },
          state: { status: "Active" },
          startedAt: "2026-11-29T00:00:00.000Z",
          stopRequestedAt: null,
          settledAt: null,
          revision: 1,
        } as never),
      ),
  };
  return makeResolveExecutableApprovalHandler({
    approvals,
    executions,
    now: () => Effect.succeed("2026-11-29T00:10:00.000Z"),
  });
};

const runDecision = (
  argumentsJson: string,
  decision: "Approve" | "Reject",
  reason: string | null,
) => {
  const handler = makeHandler(argumentsJson);
  return handler
    .execute(
      {
        commandId,
        projectId,
        actor,
        issuedAt: "2026-11-29T00:10:00.000Z",
        payload: {
          approvalId: "eap_test_1",
          expectedRevision: 0,
          decision,
          reason,
        },
      } as never,
      { _tag: "External", principal: actor } as never,
    )
    .pipe(Effect.provideService(TransactionScope, {} as never));
};

describe("ResolveExecutableApproval blind-approval prevention", () => {
  it.effect(
    "rejects Approve when executable approval argumentsJson is malformed JSON",
    () =>
      Effect.gen(function* () {
        const result = yield* runDecision(
          "{malformed",
          "Approve",
          "blind approval attempt",
        );
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error._tag).toBe("AuthorityDenied");
        }
      }),
  );

  it.effect(
    "rejects Approve when executable approval argumentsJson is a non-object JSON literal",
    () =>
      Effect.gen(function* () {
        const result = yield* runDecision('"just-a-string"', "Approve", null);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error._tag).toBe("AuthorityDenied");
        }
      }),
  );

  it.effect("still allows Reject when argumentsJson is malformed JSON", () =>
    Effect.gen(function* () {
      const result = yield* runDecision(
        "{malformed",
        "Reject",
        "reject malformed payload",
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.result.state).toBe("Rejected");
      }
    }),
  );

  it.effect("allows Approve when argumentsJson is a valid JSON object", () =>
    Effect.gen(function* () {
      const result = yield* runDecision(
        '{"command":"pnpm test"}',
        "Approve",
        "verified command",
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.result.state).toBe("Approved");
      }
    }),
  );
});
