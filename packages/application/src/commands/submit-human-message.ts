/**
 * P14 `01` — SubmitHumanMessage: the human-facing chat-turn command
 * (Authenticated Human → Root Workspace). Frozen semantics:
 *  - payload {messageId, targetWorkspaceId, bodyRef}; the human principal
 *    comes from the authority fact (authenticated External context), NEVER
 *    from the payload (no self-declared sender);
 *  - root-only is enforced at the authority layer (resolver); this handler
 *    binds the fact to the exact target;
 *  - durable Pending write + `HumanMessageSubmitted` event + root Inbox
 *    admission (kind=HumanConversation) in ONE transaction;
 *  - no Work mutation, no steer semantics (S3: ≠ WorkSteered/≠HumanInput).
 */
import type { Principal, ProjectId, WorkspaceId } from "@arbor/domain";
import type {
  ConversationResponseJobStoreService,
  HumanMessageRecord,
  HumanMessageStoreService,
  InboxProjectionStoreService,
  PendingDomainEvent,
  ProjectRepositoryError,
  ReasoningEffortLevel,
  TransactionScope,
  WorkspaceRepositoryError,
} from "@arbor/ports";
import { Effect } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { semanticRequestFingerprint } from "../fingerprint.js";
import type { CommandHandler } from "../gateway.js";

export const MAX_HUMAN_BODY_REF_LENGTH = 8192;

const VALID_REASONING_EFFORTS: ReadonlySet<string> =
  new Set<ReasoningEffortLevel>(["none", "low", "medium", "high", "xhigh"]);

export interface SubmitHumanMessagePayload {
  readonly messageId: string;
  readonly targetWorkspaceId: WorkspaceId;
  readonly bodyRef: string;
  readonly reasoningEffort?: ReasoningEffortLevel;
}

export interface SubmitHumanMessageResult {
  readonly messageId: string;
  readonly state: HumanMessageRecord["state"];
}

export interface SubmitHumanMessageDependencies {
  readonly messages: Pick<
    HumanMessageStoreService,
    "insertPending" | "findById"
  >;
  readonly responseJobs: Pick<ConversationResponseJobStoreService, "insert">;
  readonly inbox: Pick<InboxProjectionStoreService, "admitUpsert">;
  /** Composition-provided project root lookup. */
  readonly rootWorkspaceOf: (
    projectId: ProjectId,
  ) => Effect.Effect<WorkspaceId, ProjectRepositoryError, TransactionScope>;
  /** Composition-provided active project workspace membership check (Root or
   * Active Child in the same open Project). When omitted by minimal test
   * harnesses, falls back to `targetWorkspaceId === rootWorkspaceOf(projectId)`. */
  readonly isProjectActiveWorkspace?:
    | ((
        projectId: ProjectId,
        workspaceId: WorkspaceId,
      ) => Effect.Effect<
        boolean,
        ProjectRepositoryError | WorkspaceRepositoryError,
        TransactionScope
      >)
    | undefined;
  /** Composition-provided direct parent-child check for internal
   * `System` / `ExecutionOrigin` parent-to-child submissions. */
  readonly isDirectChildOf?:
    | ((
        projectId: ProjectId,
        parentWorkspaceId: WorkspaceId,
        targetWorkspaceId: WorkspaceId,
      ) => Effect.Effect<
        boolean,
        ProjectRepositoryError | WorkspaceRepositoryError,
        TransactionScope
      >)
    | undefined;
}

const PARENT_WORKSPACE_PRINCIPAL_PREFIX = "workspace:";

export const makeSubmitHumanMessageHandler = (
  dependencies: SubmitHumanMessageDependencies,
): CommandHandler<SubmitHumanMessagePayload, SubmitHumanMessageResult> => ({
  commandType: "SubmitHumanMessage",
  schemaVersion: "1",
  authority: {
    tag: "SubmitHumanMessageAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "SubmitHumanMessageAuthority" &&
      authority.targetWorkspaceId === payload.targetWorkspaceId &&
      authority.messageId === payload.messageId &&
      (authority.senderWorkspaceId === undefined ||
        String(authority.principal) ===
          `${PARENT_WORKSPACE_PRINCIPAL_PREFIX}${String(authority.senderWorkspaceId)}`),
  },
  stopAdmission: { _tag: "Unclassified" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        typeof payload.messageId !== "string" ||
        typeof payload.targetWorkspaceId !== "string" ||
        typeof payload.bodyRef !== "string" ||
        payload.messageId.length === 0 ||
        (payload.reasoningEffort !== undefined &&
          !VALID_REASONING_EFFORTS.has(payload.reasoningEffort))
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "SubmitHumanMessage payload shape invalid",
        });
      }
      if (
        payload.bodyRef.length === 0 ||
        payload.bodyRef.length > MAX_HUMAN_BODY_REF_LENGTH
      ) {
        return commandErr({
          _tag: "ResourceExhausted",
          reason: `bodyRef must be 1..${MAX_HUMAN_BODY_REF_LENGTH} chars (got ${payload.bodyRef.length})`,
        });
      }
      const root = yield* dependencies.rootWorkspaceOf(envelope.projectId);
      const targetWorkspaceId = payload.targetWorkspaceId;
      const isAdmittedWorkspace =
        dependencies.isProjectActiveWorkspace !== undefined
          ? yield* dependencies.isProjectActiveWorkspace(
              envelope.projectId,
              targetWorkspaceId,
            )
          : targetWorkspaceId === root;
      if (!isAdmittedWorkspace) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "SubmitHumanMessage target must be an active workspace in the project",
        });
      }
      let humanPrincipal: Principal | null = null;
      if (context._tag === "External") {
        // External HTTP/WS submissions remain human-only; workspace principals
        // cannot be spoofed from external transport.
        if (
          !String(context.principal).startsWith(
            PARENT_WORKSPACE_PRINCIPAL_PREFIX,
          )
        ) {
          humanPrincipal = context.principal;
        }
      } else if (
        context._tag === "System" ||
        context._tag === "ExecutionOrigin"
      ) {
        const principalStr = String(context.principal);
        if (principalStr.startsWith(PARENT_WORKSPACE_PRINCIPAL_PREFIX)) {
          const senderWorkspaceId = principalStr.slice(
            PARENT_WORKSPACE_PRINCIPAL_PREFIX.length,
          ) as WorkspaceId;
          const authorityMatchesSender =
            envelope.resolvedAuthority === undefined ||
            (envelope.resolvedAuthority._tag ===
              "SubmitHumanMessageAuthority" &&
              envelope.resolvedAuthority.senderWorkspaceId ===
                senderWorkspaceId);
          if (
            senderWorkspaceId.length > 0 &&
            authorityMatchesSender &&
            dependencies.isDirectChildOf !== undefined
          ) {
            const isDirectChild = yield* dependencies.isDirectChildOf(
              envelope.projectId,
              senderWorkspaceId,
              targetWorkspaceId,
            );
            if (isDirectChild) {
              humanPrincipal = context.principal;
            } else if (
              context._tag === "System" &&
              context.causationRef?.startsWith("child-conversation-report:") ===
                true &&
              payload.bodyRef.trimStart().startsWith("[Child Report]") &&
              envelope.resolvedAuthority?._tag ===
                "SubmitHumanMessageAuthority" &&
              envelope.resolvedAuthority.submissionOrigin === "System" &&
              envelope.resolvedAuthority.senderWorkspaceId === senderWorkspaceId
            ) {
              // Internal System delivery of a child workspace's completion
              // report into its direct parent's visible conversation stream.
              const isReportingToDirectParent =
                yield* dependencies.isDirectChildOf(
                  envelope.projectId,
                  targetWorkspaceId,
                  senderWorkspaceId,
                );
              if (isReportingToDirectParent) {
                humanPrincipal = context.principal;
              }
            }
          }
        }
      }
      if (humanPrincipal === null) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "SubmitHumanMessage requires an authenticated human principal or direct parent workspace authority",
        });
      }

      const record: HumanMessageRecord = {
        messageId: payload.messageId,
        projectId: envelope.projectId,
        rootWorkspaceId: targetWorkspaceId,
        humanPrincipal,
        bodyRef: payload.bodyRef,
        commandId: envelope.commandId,
        fingerprint: fingerprintOf(
          envelope.commandType,
          envelope.projectId,
          envelope.actor,
          payload,
        ),
        state: "Pending",
        claimedByExecutionId: null,
        createdAt: envelope.issuedAt,
        settledAt: null,
        responseBody: null,
        // Gate C C3: reasoning attachment arrives at settle, never at insert.
        providerReasoning: null,
        attemptNo: 0,
      };

      // insertPending fails with HumanMessageConflict when the messageId
      // already exists — same fingerprint converges (semantic idempotency),
      // different fingerprint rejects (P14 `01` §2).
      const insertOutcome = yield* dependencies.messages
        .insertPending(record)
        .pipe(
          Effect.map(() => ({ kind: "inserted" as const })),
          Effect.catchTag("HumanMessageConflict", (conflict) =>
            Effect.succeed({
              kind: "existing" as const,
              existing: conflict.existing,
            }),
          ),
        );
      if (insertOutcome.kind === "existing") {
        const existing = insertOutcome.existing;
        return existing.fingerprint === record.fingerprint
          ? commandOk({
              result: {
                messageId:
                  existing.messageId as SubmitHumanMessageResult["messageId"],
                state: existing.state,
              },
              events: [],
            })
          : commandErr({
              _tag: "IdempotencyConflict",
              commandId: envelope.commandId,
            });
      }

      yield* dependencies.responseJobs
        .insert({
          messageId: payload.messageId as never,
          projectId: envelope.projectId,
          rootWorkspaceId: targetWorkspaceId,
          state: { _tag: "Queued" },
          nextAttemptNo: 0,
          policyVersion: "conversation-retry-v1",
          providerReasoning: null,
          lastFailureClass: null,
          revision: 0,
          createdAt: envelope.issuedAt,
          updatedAt: envelope.issuedAt,
        })
        .pipe(
          Effect.catchTag("ConversationJobConflict", () =>
            Effect.fail({
              _tag: "ConversationJobStoreRevisionConflict" as const,
            }),
          ),
        );

      // Target Workspace Inbox admission — kind=HumanConversation (≠ HumanInput steer).
      yield* dependencies.inbox.admitUpsert({
        recipientWorkspaceId: targetWorkspaceId,
        entryKey: `humanmsg:${payload.messageId}`,
        kind: "HumanConversation",
        summary: boundedSummary(payload.bodyRef),
        admittedAt: envelope.issuedAt,
      });

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "HumanMessageSubmitted",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.messageId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            messageId: payload.messageId,
            rootWorkspaceId: targetWorkspaceId,
            humanPrincipal,
            bodyRef: payload.bodyRef,
            ...(payload.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: payload.reasoningEffort }),
          },
        },
      ];

      return commandOk({
        result: {
          messageId: payload.messageId,
          state: "Pending" as const,
        },
        events,
      });
    }),
});

/** Semantic request fingerprint over the frozen payload shape (P1 §8 rule,
 * application's frozen algorithm) — the store's logical-dedup anchor. */
const fingerprintOf = (
  commandType: string,
  projectId: ProjectId,
  actor: string,
  payload: SubmitHumanMessagePayload,
): string =>
  semanticRequestFingerprint({
    commandType,
    projectId,
    actor: actor as never,
    schemaVersion: "1",
    payload: payload as unknown,
  });

const boundedSummary = (bodyRef: string): string =>
  bodyRef.length <= 80 ? bodyRef : `${bodyRef.slice(0, 77)}…`;
