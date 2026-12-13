import type {
  AttentionRes,
  InboxViewRes,
  ViewRequestMap,
  ViewResponseMap,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import {
  type AuthorityResolverPortService,
  type CanonicalAuthorityFacts,
  type DecodedExternalCommandEnvelope,
  type GatewayEnvelope,
  type ParentUserGovernanceFacts,
  semanticRequestFingerprint,
} from "@arbor/application";
import type {
  CommandId,
  PermissionGrant,
  Principal,
  ProjectId,
  ProjectPolicy,
  QueryResult,
  SandboxPolicyAuthoritySnapshotV2,
  SandboxPolicyGrantIssuerProvenanceV1,
  ViewId,
  WorkspaceId,
  WorkspacePolicy,
} from "@arbor/domain";
import type {
  ProjectionQueryError,
  ProjectionQueryPortService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { ViewQueryFace } from "../contracts.js";

export interface AuthorityInputs {
  readonly canonicalFacts: CanonicalAuthorityFacts;
  readonly grants: ReadonlyArray<PermissionGrant>;
  readonly governance: ParentUserGovernanceFacts;
  readonly policy: ProjectPolicy | WorkspacePolicy;
  readonly sandboxPolicyGrantIssuerConfigSnapshot?: SandboxPolicyAuthoritySnapshotV2;
  readonly sandboxPolicyAuthorityNow?: string;
  readonly sandboxPolicyGrantIssuerProvenance?: SandboxPolicyGrantIssuerProvenanceV1;
}

/** The view face is the frozen `ProjectionQueryPort` binding;
 * the transport renders whatever DTO it returns, unchanged. */
export const viewQueryFaceFromPort = (
  port: ProjectionQueryPortService,
): ViewQueryFace => ({
  query: <V extends ViewId>(
    view: V,
    request: ViewRequestMap[V],
    barrier?: import("@arbor/domain").FreshnessRequirement,
    _principal?: Principal,
  ): Effect.Effect<QueryResult<ViewResponseMap[V]>, ProjectionQueryError> =>
    port.query<ViewRequestMap[V], ViewResponseMap[V]>(view, request, barrier),
});

/** Read-only affordance projection. It reuses the exact RetryVerification
 * AuthorityResolver with canonical repository facts, but never invokes the
 * Gateway or persists an authority/approval. */
export const viewQueryFaceWithRetryAvailability = (
  port: ProjectionQueryPortService,
  resolver: AuthorityResolverPortService,
  loadInputs: (
    envelope: DecodedExternalCommandEnvelope,
  ) => Effect.Effect<AuthorityInputs, never>,
  listUnboundLegacyInbox: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    ReadonlyArray<
      import("@arbor/ports").RetryVerificationUnboundLegacyInboxProjection
    >,
    never
  > = () => Effect.succeed([]),
): ViewQueryFace => {
  const base = viewQueryFaceFromPort(port);
  const canReadUnboundLegacy = (
    principal: Principal,
    projection: import("@arbor/ports").RetryVerificationUnboundLegacyInboxProjection,
  ): Effect.Effect<boolean, never> => {
    const envelope = {
      commandType: "RetryVerification",
      commandId: projection.commandId,
      projectId: projection.projectId,
      actor: principal as unknown as import("@arbor/domain").Actor,
      issuedAt: "1970-01-01T00:00:00.000Z",
      payload: {
        workId: projection.sourceWorkId,
        verificationId: projection.sourceVerificationId,
        expectedWorkRevision: 0,
        summaryContent: "read-only Inbox route check",
        successorVerificationId: projection.sourceVerificationId,
        verifierExecutionId: "exe_unbound-inbox-read" as never,
        workspaceId: projection.ownerWorkspaceId,
      },
    } as unknown as DecodedExternalCommandEnvelope;
    return Effect.map(loadInputs(envelope), (inputs) => {
      const facts = inputs.canonicalFacts;
      const work = facts.work;
      const workspace = facts.workspace;
      const human =
        principal.startsWith("user:") ||
        inputs.governance.authenticatedHumans.includes(principal);
      if (
        !human ||
        facts.projectId !== projection.projectId ||
        facts.project?.rootWorkspaceId !== projection.rootWorkspaceId ||
        work === undefined ||
        work.workId !== projection.sourceWorkId ||
        work.projectId !== projection.projectId ||
        work.workspaceId !== projection.ownerWorkspaceId ||
        workspace === undefined ||
        workspace.workspaceId !== projection.ownerWorkspaceId ||
        workspace.projectId !== projection.projectId
      ) {
        return false;
      }
      if (work.workspaceId === facts.project.rootWorkspaceId) {
        return (
          projection.recipientWorkspaceId === facts.project.rootWorkspaceId
        );
      }
      const localSingleUserHuman =
        String(principal) === "user:local" &&
        inputs.governance.authenticatedHumans.includes(principal);
      return (
        workspace.parentWorkspaceId === projection.recipientWorkspaceId &&
        (localSingleUserHuman ||
          inputs.governance.directParentOf.some(
            (edge) =>
              edge.workspaceId === projection.ownerWorkspaceId &&
              edge.parentPrincipal === principal,
          ))
      );
    });
  };
  const filterUnboundLegacy = <
    R extends {
      readonly entryKey: string;
      readonly target?: { readonly kind: string } | undefined;
    },
  >(
    rows: ReadonlyArray<R>,
    principal: Principal | undefined,
    projections: ReadonlyArray<
      import("@arbor/ports").RetryVerificationUnboundLegacyInboxProjection
    >,
  ): Effect.Effect<ReadonlyArray<R>, never> =>
    Effect.map(
      Effect.forEach(rows, (entry) => {
        if (entry.target?.kind !== "RetryVerificationUnboundLegacy") {
          return Effect.succeed(entry);
        }
        if (principal === undefined) return Effect.succeed(undefined);
        const target = entry.target as unknown as {
          readonly commandId: string;
          readonly projectId: string;
          readonly sourceWorkId: string;
          readonly sourceVerificationId: string;
          readonly disposition: string;
          readonly reasonCode: string;
          readonly createdAt: string;
          readonly revision: number;
          readonly updatedAt: string;
        };
        const projection = projections.find(
          (candidate) => candidate.commandId === target.commandId,
        );
        if (
          projection === undefined ||
          target.projectId !== projection.projectId ||
          target.sourceWorkId !== projection.sourceWorkId ||
          target.sourceVerificationId !== projection.sourceVerificationId ||
          target.disposition !== projection.disposition ||
          target.reasonCode !== projection.reasonCode ||
          target.createdAt !== projection.createdAt ||
          target.revision !== projection.revision ||
          target.updatedAt !== projection.updatedAt
        ) {
          return Effect.succeed(undefined);
        }
        return Effect.map(
          canReadUnboundLegacy(principal, projection),
          (allowed) => (allowed ? entry : undefined),
        );
      }),
      (filtered) => filtered.filter((entry): entry is R => entry !== undefined),
    );
  const canRetry = (
    projectId: ProjectId,
    principal: Principal,
    row: AttentionRes["rows"][number],
  ): Effect.Effect<boolean, never> => {
    if (
      row.source !== "VerifierOrphan" ||
      row.workId === undefined ||
      row.verificationId === undefined ||
      row.targetWorkRevision === undefined
    ) {
      return Effect.succeed(false);
    }
    const payload = {
      workId: row.workId,
      verificationId: row.verificationId,
      expectedWorkRevision: row.targetWorkRevision,
    };
    const envelope = {
      commandType: "RetryVerification",
      commandId: "cmd_retry_preview" as CommandId,
      projectId,
      actor: principal as unknown as import("@arbor/domain").Actor,
      issuedAt: "1970-01-01T00:00:00.000Z",
      payload,
    } as DecodedExternalCommandEnvelope;
    const fingerprint = semanticRequestFingerprint({
      commandType: "RetryVerification",
      projectId,
      actor: String(principal),
      schemaVersion: "RetryVerification/availability-v1",
      payload,
    });
    const gatewayEnvelope: GatewayEnvelope<unknown> = envelope;
    return Effect.flatMap(loadInputs(envelope), (inputs) =>
      Effect.match(
        resolver.resolve({
          principal,
          submissionContext: { _tag: "External", principal },
          envelope: gatewayEnvelope,
          semanticRequestFingerprint: fingerprint,
          canonicalFacts: inputs.canonicalFacts,
          grants: inputs.grants,
          governance: inputs.governance,
          policy: inputs.policy,
        }),
        {
          onFailure: () => false,
          onSuccess: (fact) => fact._tag === "RetryVerificationAuthority",
        },
      ),
    );
  };

  return {
    query: <V extends ViewId>(
      view: V,
      request: ViewRequestMap[V],
      barrier?: import("@arbor/domain").FreshnessRequirement,
      principal?: Principal,
    ): Effect.Effect<QueryResult<ViewResponseMap[V]>, ProjectionQueryError> => {
      const rawResult = base.query(view, request, barrier);
      const result =
        view === "workspace-detail"
          ? Effect.flatMap(rawResult, (queryResult) =>
              Effect.flatMap(
                listUnboundLegacyInbox(
                  (request as ViewRequestMap["workspace-detail"]).workspaceId,
                ),
                (projections) =>
                  Effect.map(
                    filterUnboundLegacy(
                      (queryResult.value as WorkspaceDetailRes).inboxUnconsumed,
                      principal,
                      projections,
                    ),
                    (entries) =>
                      ({
                        ...queryResult,
                        value: {
                          ...(queryResult.value as WorkspaceDetailRes),
                          inboxUnconsumed: entries,
                        },
                      }) as unknown as QueryResult<ViewResponseMap[V]>,
                  ),
              ),
            )
          : view === "inbox-view"
            ? Effect.flatMap(rawResult, (queryResult) =>
                Effect.flatMap(
                  listUnboundLegacyInbox(
                    (request as ViewRequestMap["inbox-view"]).workspaceId,
                  ),
                  (projections) =>
                    Effect.map(
                      filterUnboundLegacy(
                        (queryResult.value as InboxViewRes).unconsumed,
                        principal,
                        projections,
                      ),
                      (entries) =>
                        ({
                          ...queryResult,
                          value: { unconsumed: entries },
                        }) as unknown as QueryResult<ViewResponseMap[V]>,
                    ),
                ),
              )
            : rawResult;
      if (view !== "attention" || principal === undefined) return result;
      const projectId = (request as ViewRequestMap["attention"]).projectId;
      return Effect.flatMap(result, (queryResult) => {
        const attention = queryResult.value as AttentionRes;
        return Effect.map(
          Effect.forEach(attention.rows, (row) =>
            Effect.map(canRetry(projectId, principal, row), (allowed) =>
              allowed
                ? { ...row, availableActions: ["RetryVerification"] as const }
                : row,
            ),
          ),
          (rows) =>
            ({
              ...queryResult,
              value: { ...attention, rows },
            }) as unknown as QueryResult<ViewResponseMap[V]>,
        );
      });
    },
  };
};
