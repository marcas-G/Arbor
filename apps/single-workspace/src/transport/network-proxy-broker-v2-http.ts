import {
  Agent as HttpAgent,
  type IncomingMessage,
  type ServerResponse,
  request as sendHttpRequest,
} from "node:http";
import { Agent as HttpsAgent, request as sendHttpsRequest } from "node:https";
import { createConnection, type Socket } from "node:net";
import { pipeline } from "node:stream";
import type { NetworkPolicyV1 } from "@arbor/domain";
import {
  authorizeEgressHttpV2,
  type EgressAddress,
  forwardedHttpHeaders,
  resolveUpstreamProxyFor,
  type UpstreamProxySettings,
} from "./network-egress.js";

const IDLE_TIMEOUT_MS = 30_000;

export const sendPlainProxyResponse = (
  response: ServerResponse,
  status: number,
  message: string,
): void => {
  if (response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    Connection: "close",
    "Content-Type": "text/plain",
  });
  response.end(message);
};

export interface HttpProxyRequestHandlerContext {
  readonly inputPolicy: NetworkPolicyV1;
  readonly upstreamProxy?: UpstreamProxySettings | null | undefined;
  readonly connect?: (options: {
    readonly host: string;
    readonly port: number;
    readonly family: 4 | 6;
  }) => Socket;
  readonly resolveTargets: (
    hostname: string,
    signal: AbortSignal,
    allowEmptyWithoutCustomResolver: boolean,
  ) => Promise<ReadonlyArray<EgressAddress>>;
  readonly operations: Set<AbortController>;
  readonly track: (socket: Socket) => void;
  readonly isClosing: () => boolean;
}

export const handleV2HttpProxyRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  ctx: HttpProxyRequestHandlerContext,
): Promise<void> => {
  const rawUrl = request.url ?? "";
  if (!rawUrl.startsWith("http://")) {
    sendPlainProxyResponse(response, 405, "sandbox/connect-required");
    return;
  }
  const targetUrl = authorizeEgressHttpV2(
    ctx.inputPolicy,
    rawUrl,
    request.method ?? "",
  );
  if (ctx.isClosing() || targetUrl === null) {
    sendPlainProxyResponse(response, 403, "sandbox/network-denied");
    return;
  }
  const controller = new AbortController();
  ctx.operations.add(controller);
  request.once("aborted", () => controller.abort());
  response.once("close", () => {
    if (!response.writableFinished) controller.abort();
  });
  const upstreamProxy = resolveUpstreamProxyFor(
    ctx.upstreamProxy,
    "http",
    targetUrl.hostname,
    80,
  );
  try {
    const candidates = await ctx.resolveTargets(
      targetUrl.hostname,
      controller.signal,
      upstreamProxy !== undefined,
    );
    if (ctx.isClosing() || request.destroyed || response.destroyed) return;
    const headers = forwardedHttpHeaders(request.headers);
    headers.host = targetUrl.hostname;
    headers.connection = "close";
    if (upstreamProxy?.proxyAuthorization !== undefined) {
      headers["proxy-authorization"] = upstreamProxy.proxyAuthorization;
    }
    await new Promise<void>((resolveReq, rejectReq) => {
      const reqPath =
        upstreamProxy === undefined
          ? `${targetUrl.pathname}${targetUrl.search}`
          : targetUrl.href;
      const oneShotAgent =
        upstreamProxy?.protocol === "https:"
          ? new HttpsAgent({ keepAlive: false })
          : new HttpAgent({ keepAlive: false });
      if (upstreamProxy === undefined && oneShotAgent instanceof HttpAgent) {
        oneShotAgent.createConnection = () => {
          const first = candidates[0] as EgressAddress;
          const sock = (ctx.connect ?? createConnection)({
            host: first.address,
            port: 80,
            family: first.family,
          });
          ctx.track(sock);
          return sock;
        };
      }
      const handleUpstreamReply = (reply: IncomingMessage) => {
        if (reply.statusCode === undefined) {
          reply.destroy();
          oneShotAgent.destroy();
          rejectReq(new Error("sandbox/upstream-connect-failed"));
          return;
        }
        const replyHeaders = forwardedHttpHeaders(reply.headers);
        replyHeaders.connection = "close";
        response.writeHead(reply.statusCode, replyHeaders);
        pipeline(reply, response, (err) => {
          oneShotAgent.destroy();
          if (err) rejectReq(err);
          else resolveReq();
        });
      };
      const upstreamReq =
        upstreamProxy?.protocol === "https:"
          ? sendHttpsRequest(
              {
                host: upstreamProxy.hostname,
                port: upstreamProxy.port,
                path: reqPath,
                method: request.method,
                headers,
                agent: oneShotAgent as HttpsAgent,
                signal: controller.signal,
              },
              handleUpstreamReply,
            )
          : sendHttpRequest(
              {
                host:
                  upstreamProxy === undefined
                    ? targetUrl.hostname
                    : upstreamProxy.hostname,
                port: upstreamProxy === undefined ? 80 : upstreamProxy.port,
                path: reqPath,
                method: request.method,
                headers,
                agent: oneShotAgent,
                signal: controller.signal,
              },
              handleUpstreamReply,
            );
      upstreamReq.setTimeout(IDLE_TIMEOUT_MS, () =>
        upstreamReq.destroy(new Error("sandbox/upstream-connect-timeout")),
      );
      upstreamReq.once("error", (err) => {
        oneShotAgent.destroy();
        rejectReq(err);
      });
      upstreamReq.end();
    });
  } catch (error) {
    const denied =
      error instanceof Error && error.message === "sandbox/network-denied";
    const timeout =
      error instanceof Error &&
      error.message === "sandbox/upstream-connect-timeout";
    sendPlainProxyResponse(
      response,
      denied ? 403 : timeout ? 504 : 502,
      denied
        ? "sandbox/network-denied"
        : timeout
          ? "sandbox/upstream-connect-timeout"
          : "sandbox/upstream-connect-failed",
    );
  } finally {
    controller.abort();
    ctx.operations.delete(controller);
  }
};
