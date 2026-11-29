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
  ToolDefinitionStoreService,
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

const makeHandler = (
  argumentsJson: string,
  toolDefinitions?: Pick<ToolDefinitionStoreService, "definition">,
) => {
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
    ...(toolDefinitions === undefined ? {} : { toolDefinitions }),
  });
};

const runDecision = (
  argumentsJson: string,
  decision: "Approve" | "Reject",
  reason: string | null,
  toolDefinitions?: Pick<ToolDefinitionStoreService, "definition">,
) => {
  const handler = makeHandler(argumentsJson, toolDefinitions);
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

const shellToolDefinitions: Pick<ToolDefinitionStoreService, "definition"> = {
  definition: (name, version) =>
    name === "shell" && version === "2"
      ? Effect.succeed(
          Option.some({
            name: "shell",
            version: "2",
            hash: "shell-v2-hash",
            description: "Run shell",
            inputSchemaJson: JSON.stringify({
              type: "object",
              required: ["command", "cwd"],
              additionalProperties: false,
              properties: {
                command: { type: "string" },
                cwd: {
                  type: "object",
                  required: ["mount", "path"],
                  additionalProperties: false,
                  properties: {
                    mount: { type: "string" },
                    path: { type: "string" },
                  },
                },
              },
            }),
            resultSchemaJson: "{}",
            capabilityMetadata: ["shell:exec"],
            sideEffectSemantics: "Reconcilable",
            source: "Builtin",
          }),
        )
      : Effect.succeed(Option.none()),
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

  it.effect(
    "rejects Approve on __proto__/constructor own keys and empty {} payloads",
    () =>
      Effect.gen(function* () {
        for (const badJson of [
          "{}",
          '{"command":"ls","__proto__":{"x":1}}',
          '{"command":"ls","constructor":{"prototype":{"x":1}}}',
          '{"command":"ls","cwd":{"mount":"workspace","path":".","__proto__":{"x":1}}}',
        ]) {
          const result = yield* runDecision(badJson, "Approve", null);
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error._tag).toBe("AuthorityDenied");
          }
        }
      }),
  );

  it.effect(
    "validates argumentsJson against toolDefinitions schema on Approve while allowing Reject and valid schema Approve",
    () =>
      Effect.gen(function* () {
        for (const mismatchJson of [
          "{}",
          '{"command":"ls"}',
          '{"command":"ls","cwd":{"mount":"workspace","path":"."},"extra":"oops"}',
          '{"command":123,"cwd":{"mount":"workspace","path":"."}}',
        ]) {
          const denied = yield* runDecision(
            mismatchJson,
            "Approve",
            null,
            shellToolDefinitions,
          );
          expect(denied.ok).toBe(false);
          if (!denied.ok) {
            expect(denied.error._tag).toBe("AuthorityDenied");
          }

          const rejected = yield* runDecision(
            mismatchJson,
            "Reject",
            "reject uninspectable mismatch",
            shellToolDefinitions,
          );
          expect(rejected.ok).toBe(true);
        }

        const approved = yield* runDecision(
          '{"command":"pnpm test","cwd":{"mount":"workspace","path":"."}}',
          "Approve",
          "schema-valid command",
          shellToolDefinitions,
        );
        expect(approved.ok).toBe(true);
        if (approved.ok) {
          expect(approved.value.result.state).toBe("Approved");
        }
      }),
  );

  it.effect(
    "fails closed on payloads deeper than 16 levels even without toolDefinitions and honors additionalProperties: true",
    () =>
      Effect.gen(function* () {
        let deepWithProtoJson = '{"__proto__":{"x":1}}';
        let deepCleanJson = '{"leaf":"ok"}';
        for (let i = 0; i < 18; i += 1) {
          deepWithProtoJson = `{"nested":${deepWithProtoJson}}`;
          deepCleanJson = `{"nested":${deepCleanJson}}`;
        }

        for (const payloadJson of [deepWithProtoJson, deepCleanJson]) {
          const denied = yield* runDecision(payloadJson, "Approve", null);
          expect(denied.ok).toBe(false);
          if (!denied.ok) {
            expect(denied.error._tag).toBe("AuthorityDenied");
          }

          const rejected = yield* runDecision(
            payloadJson,
            "Reject",
            "reject overly deep payload",
          );
          expect(rejected.ok).toBe(true);
        }

        const openToolDefinitions: Pick<
          ToolDefinitionStoreService,
          "definition"
        > = {
          definition: () =>
            Effect.succeed(
              Option.some({
                name: "shell",
                version: "2",
                hash: "shell-open-hash",
                description: "Open shell",
                inputSchemaJson: JSON.stringify({
                  type: "object",
                  additionalProperties: true,
                  required: ["command"],
                  properties: {
                    command: { type: "string" },
                  },
                }),
                resultSchemaJson: "{}",
                capabilityMetadata: ["shell:exec"],
                sideEffectSemantics: "Reconcilable",
                source: "Builtin",
              }),
            ),
        };

        const openAllowed = yield* runDecision(
          JSON.stringify({ command: "git status", extra: "allowed" }),
          "Approve",
          "open schema",
          openToolDefinitions,
        );
        expect(openAllowed.ok).toBe(true);

        const openProtoDenied = yield* runDecision(
          '{"command":"git status","__proto__":{"x":1}}',
          "Approve",
          null,
          openToolDefinitions,
        );
        expect(openProtoDenied.ok).toBe(false);
      }),
  );
});
