import type { ViewRequestMap, ViewResponseMap } from "@arbor/api-contracts";
import type { Principal, QueryResult } from "@arbor/domain";
import { VIEW_IDS, type ViewId } from "@arbor/domain";
import { Effect } from "effect";
import {
  type AuthenticatorService,
  externalContext,
  LOCAL_PRINCIPAL,
  type TransportCredential,
} from "./auth.js";
import type {
  CommandReceiptView,
  ExternalSubmissionPort,
  TransportResponse,
  ViewQueryFace,
} from "./contracts.js";
import {
  failureResponse,
  makeProblem,
  problemFromProjectionError,
  unauthenticatedProblem,
} from "./errors.js";

/**
 * P12 `10` §1–§2: the transport-neutral shell core. HTTP / WebSocket / CLI /
 * web-shell all render the same `api-contracts` DTOs and forward the same raw
 * commands; only the wire encoding differs. No shell reinterprets view
 * semantics, and no shell constructs an authority fact.
 */

export interface TransportCoreDeps {
  readonly views: ViewQueryFace;
  readonly authenticator: AuthenticatorService;
  readonly submission: ExternalSubmissionPort;
}

export interface TransportCore {
  readonly authorizeSensitiveRead: (
    credential: TransportCredential | null,
  ) => Effect.Effect<TransportResponse<never> | null>;
  readonly authorizeSensitiveReadPrincipal?: (
    credential: TransportCredential | null,
  ) => Effect.Effect<
    | {
        readonly failure: TransportResponse<never>;
        readonly principal?: undefined;
      }
    | { readonly failure: null; readonly principal: Principal }
  >;
  readonly queryView: <V extends ViewId>(
    view: V,
    request: ViewRequestMap[V],
    principal?: Principal,
  ) => Effect.Effect<TransportResponse<QueryResult<ViewResponseMap[V]>>>;
  /** HTTP-only continuation: authenticate credentials again and pass the
   * resulting principal to the composition-owned view decorator. */
  readonly queryViewAuthenticated: <V extends ViewId>(
    view: V,
    request: ViewRequestMap[V],
    credential: TransportCredential | null,
  ) => Effect.Effect<TransportResponse<QueryResult<ViewResponseMap[V]>>>;
  readonly submitCommand: (
    credential: TransportCredential | null,
    rawEnvelope: unknown,
  ) => Effect.Effect<TransportResponse<CommandReceiptView>>;
}

export const isViewId = (value: string): value is ViewId =>
  (VIEW_IDS as ReadonlyArray<string>).includes(value);

export const makeTransportCore = (deps: TransportCoreDeps): TransportCore => {
  const authorizeSensitiveReadPrincipal = (
    credential: TransportCredential | null,
  ) =>
    Effect.match(deps.authenticator.authenticate(credential), {
      onFailure: () => ({
        failure: failureResponse(unauthenticatedProblem()),
      }),
      onSuccess: (principal) =>
        String(principal) === LOCAL_PRINCIPAL
          ? ({ failure: null, principal } as const)
          : {
              failure: failureResponse(
                makeProblem(
                  "auth/unsupported-principal",
                  "forbidden",
                  "non-retryable",
                ),
              ),
            },
    });
  return {
    authorizeSensitiveRead: (credential) =>
      Effect.map(
        authorizeSensitiveReadPrincipal(credential),
        (res) => res.failure,
      ),
    authorizeSensitiveReadPrincipal,
    queryView: (<V extends ViewId>(
      view: V,
      request: ViewRequestMap[V],
      principal?: Principal,
    ) =>
      Effect.match(deps.views.query(view, request, undefined, principal), {
        onFailure: (error) =>
          failureResponse(problemFromProjectionError(error)),
        onSuccess: (body) => ({ ok: true as const, status: 200, body }),
      })) as TransportCore["queryView"],
    queryViewAuthenticated: (<V extends ViewId>(
      view: V,
      request: ViewRequestMap[V],
      credential: TransportCredential | null,
    ) =>
      Effect.matchEffect(deps.authenticator.authenticate(credential), {
        onFailure: () =>
          Effect.succeed(failureResponse(unauthenticatedProblem())),
        onSuccess: (principal) =>
          String(principal) !== LOCAL_PRINCIPAL
            ? Effect.succeed(
                failureResponse(
                  makeProblem(
                    "auth/unsupported-principal",
                    "forbidden",
                    "non-retryable",
                  ),
                ),
              )
            : Effect.match(
                deps.views.query(view, request, undefined, principal),
                {
                  onFailure: (error) =>
                    failureResponse(problemFromProjectionError(error)),
                  onSuccess: (body) => ({
                    ok: true as const,
                    status: 200,
                    body,
                  }),
                },
              ),
      })) as TransportCore["queryViewAuthenticated"],
    submitCommand: (credential, rawEnvelope) =>
      Effect.matchEffect(deps.authenticator.authenticate(credential), {
        onFailure: () =>
          Effect.succeed(failureResponse(unauthenticatedProblem())),
        onSuccess: (principal) =>
          deps.submission.submit(
            principal,
            externalContext(principal),
            rawEnvelope,
          ),
      }),
  };
};
