import type { ParentUserGovernanceFacts } from "@arbor/application";
import {
  AuthorityResolverPort,
  type CommandGateway,
  type CommandHandlerRegistry,
} from "@arbor/application";
import {
  type Clock,
  type CommandStore,
  type ExecutionRepository,
  type ExecutionScheduler,
  type IdGenerator,
  type OwnershipWriteService,
  type PermissionGrantRepository,
  type ProjectEnvironmentPort,
  ProjectionQueryPort,
  type ProjectRepository,
  type ResourceOwnershipRepository,
  RetryVerificationOriginRepository,
  TransactionPort,
  type VerificationRepository,
  type WorkRepository,
  type WorkspaceRepository,
  type WorkspaceResourceActivationStore,
} from "@arbor/ports";
import { Context, Effect, Layer, Option } from "effect";
import {
  SandboxAuthoritySnapshot,
  sandboxIssuerSnapshotOf,
} from "../sandbox/sandbox-authority-bundle.js";
import type { AuthenticatorService } from "../transport/auth.js";
import {
  type CliShell,
  type CreateProjectPostCommitBeforeActivationQualificationProbe,
  type ExternalSubmissionPort,
  type HttpShell,
  makeCliShell,
  makeExternalSubmissionFromServices,
  makeHttpShell,
  makeRepositoryInputsLoader,
  makeTransportCore,
  makeWebShell,
  makeWebSocketShell,
  type TransportCore,
  viewQueryFaceWithRetryAvailability,
  type WebShell,
  type WebSocketShell,
} from "../transport/index.js";

export interface TransportBoundaryService {
  readonly submission: ExternalSubmissionPort;
  readonly core: TransportCore;
  readonly http: HttpShell;
  readonly webSocket: WebSocketShell;
  readonly cli: CliShell;
  readonly web: WebShell;
  /** Explicit composition fact. The AuthenticatorService itself may be the
   * local fallback even when no remote authenticator was configured. */
  readonly authenticatorConfigured: boolean;
  /** The transport-boundary authenticator — exposed for app-level transport
   * surfaces (conversation-progress SSE ownership). */
  readonly authenticator: AuthenticatorService;
}

export class TransportBoundary extends Context.Service<
  TransportBoundary,
  TransportBoundaryService
>()("arbor/TransportBoundary") {}

export type TransportBoundaryServices =
  | ProjectionQueryPort
  | AuthorityResolverPort
  | CommandGateway
  | CommandStore
  | CommandHandlerRegistry
  | TransactionPort
  | ProjectRepository
  | WorkspaceRepository
  | WorkspaceResourceActivationStore
  | ExecutionRepository
  | WorkRepository
  | VerificationRepository
  | PermissionGrantRepository
  | Clock
  | IdGenerator
  | ExecutionScheduler
  | ProjectEnvironmentPort
  | OwnershipWriteService
  | ResourceOwnershipRepository
  | SandboxAuthoritySnapshot;

/** The production transport boundary: the composition-root submission face
 * (resolver + canonicalFacts/grants loading) plus the shells bound to the
 * frozen `ProjectionQueryPort` read face. */
export const TransportBoundaryLive = (
  authenticator: AuthenticatorService,
  governance: ParentUserGovernanceFacts,
  authenticatorConfigured: boolean,
  postCommitBeforeActivationProbe?: CreateProjectPostCommitBeforeActivationQualificationProbe,
): Layer.Layer<TransportBoundary, never, TransportBoundaryServices> =>
  Layer.effect(
    TransportBoundary,
    Effect.gen(function* () {
      const queryPort = yield* ProjectionQueryPort;
      const resolver = yield* AuthorityResolverPort;
      const transaction = yield* TransactionPort;
      const authoritySnapshot = yield* SandboxAuthoritySnapshot;
      const sandboxPolicyGrantIssuerConfigSnapshot =
        sandboxIssuerSnapshotOf(authoritySnapshot);
      const retryVerificationOrigins = yield* Effect.serviceOption(
        RetryVerificationOriginRepository,
      );
      const loadInputs = yield* makeRepositoryInputsLoader(
        governance,
        sandboxPolicyGrantIssuerConfigSnapshot,
      );
      const submission = yield* makeExternalSubmissionFromServices(
        governance,
        postCommitBeforeActivationProbe,
        sandboxPolicyGrantIssuerConfigSnapshot,
      );
      const core = makeTransportCore({
        views: viewQueryFaceWithRetryAvailability(
          queryPort,
          resolver,
          loadInputs,
          (workspaceId) =>
            Option.isSome(retryVerificationOrigins)
              ? transaction
                  .transact(
                    retryVerificationOrigins.value.listCurrentUnboundLegacyInbox(
                      workspaceId,
                    ),
                  )
                  .pipe(Effect.orDie)
              : Effect.succeed([]),
        ),
        authenticator,
        submission,
      });
      return TransportBoundary.of({
        submission,
        core,
        http: makeHttpShell(core),
        webSocket: makeWebSocketShell(core),
        cli: makeCliShell(core),
        authenticator,
        authenticatorConfigured,
        web: makeWebShell(core),
      });
    }),
  );
