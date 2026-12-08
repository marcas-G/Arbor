import type { ViewRequestMap } from "@arbor/api-contracts";
import type { Principal, ViewId } from "@arbor/domain";
import { Effect } from "effect";
import type { TransportCredential } from "./auth.js";
import type { TransportResponse } from "./contracts.js";
import { isViewId, type TransportCore } from "./core.js";
import { failureResponse, unknownViewProblem } from "./errors.js";

/**
 * P12 `10` §2: the WebSocket shell. One frame in, one rendered
 * `api-contracts` DTO / `Problem` out. Frames carry the same raw command
 * envelope as HTTP; the transport still constructs no authority fact.
 */

export interface WebSocketFrame {
  readonly kind: "view" | "command";
  readonly token?: string;
  readonly view?: string;
  readonly request?: unknown;
  readonly envelope?: unknown;
}

export type WebSocketViewAuthResult =
  | {
      readonly failure: TransportResponse<never>;
      readonly principal?: undefined;
    }
  | { readonly failure: null; readonly principal?: Principal };

export interface WebSocketShell {
  readonly authorizeViewFrame: (
    frame: WebSocketFrame,
  ) => Effect.Effect<TransportResponse<never> | null>;
  readonly authorizeViewFrameWithPrincipal?: (
    frame: WebSocketFrame,
  ) => Effect.Effect<WebSocketViewAuthResult>;
  /** Internal continuation after the first view-frame proof succeeded. */
  readonly handleAuthorizedViewFrame: (
    frame: WebSocketFrame,
    principal?: Principal,
  ) => Effect.Effect<TransportResponse<unknown>>;
  readonly handleFrame: (
    frame: WebSocketFrame,
  ) => Effect.Effect<TransportResponse<unknown>>;
}

const credentialOf = (token: string | undefined): TransportCredential | null =>
  token === undefined ? null : { token };

export const makeWebSocketShell = (core: TransportCore): WebSocketShell => {
  const handleAuthorizedViewFrame = (
    frame: WebSocketFrame,
    principal?: Principal,
  ): Effect.Effect<TransportResponse<unknown>> => {
    if (frame.kind !== "view") {
      return Effect.succeed(
        failureResponse(
          unknownViewProblem("unsupported websocket request frame"),
        ),
      );
    }
    const view = frame.view ?? "";
    if (!isViewId(view)) {
      return Effect.succeed(failureResponse(unknownViewProblem(view)));
    }
    return core.queryView(
      view,
      (frame.request ?? {}) as ViewRequestMap[ViewId],
      principal,
    ) as Effect.Effect<TransportResponse<unknown>>;
  };

  const authorizeViewFrameWithPrincipal = (
    frame: WebSocketFrame,
  ): Effect.Effect<WebSocketViewAuthResult> => {
    if (frame.kind !== "view") {
      return Effect.succeed({
        failure: failureResponse(
          unknownViewProblem("unsupported websocket request frame"),
        ),
      });
    }
    if (core.authorizeSensitiveReadPrincipal !== undefined) {
      return Effect.flatMap(
        core.authorizeSensitiveReadPrincipal(credentialOf(frame.token)),
        (result): Effect.Effect<WebSocketViewAuthResult> =>
          result.failure !== null
            ? Effect.succeed({ failure: result.failure })
            : isViewId(frame.view ?? "")
              ? Effect.succeed({ failure: null, principal: result.principal })
              : Effect.succeed({
                  failure: failureResponse(
                    unknownViewProblem(frame.view ?? ""),
                  ),
                }),
      );
    }
    return Effect.flatMap(
      core.authorizeSensitiveRead(credentialOf(frame.token)),
      (authorizationFailure): Effect.Effect<WebSocketViewAuthResult> =>
        authorizationFailure !== null
          ? Effect.succeed({ failure: authorizationFailure })
          : isViewId(frame.view ?? "")
            ? Effect.succeed({ failure: null })
            : Effect.succeed({
                failure: failureResponse(unknownViewProblem(frame.view ?? "")),
              }),
    );
  };

  const authorizeViewFrame = (frame: WebSocketFrame) =>
    Effect.map(authorizeViewFrameWithPrincipal(frame), (res) => res.failure);

  return {
    authorizeViewFrame,
    authorizeViewFrameWithPrincipal,
    handleAuthorizedViewFrame,
    handleFrame: (frame) => {
      if (frame.kind === "command") {
        return core.submitCommand(credentialOf(frame.token), frame.envelope);
      }
      return Effect.flatMap(authorizeViewFrameWithPrincipal(frame), (auth) =>
        auth.failure === null
          ? handleAuthorizedViewFrame(frame, auth.principal)
          : Effect.succeed(auth.failure),
      );
    },
  };
};
