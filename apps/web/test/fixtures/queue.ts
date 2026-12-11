import { vi } from "vitest";

export const okBody = (dto: unknown): string =>
  JSON.stringify({ ok: true, status: 200, body: { value: dto, watermark: 1 } });

export const treeDto = {
  nodes: [
    {
      workspaceId: "ws_root",
      parentWorkspaceId: null,
      name: "root",
      status: "idle",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    },
  ],
};

export const inboxDto = (entries: ReadonlyArray<Record<string, unknown>>) => ({
  unconsumed: entries,
});

export interface Recorded {
  readonly urls: string[];
  readonly bodies: unknown[];
}

export const queueSessionValue = {
  token: "tok_1",
  actor: "user:test",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

export const installQueueViews = (
  handlers: Record<string, (request: Record<string, unknown>) => unknown>,
): Recorded => {
  const recorded: Recorded = { urls: [], bodies: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { readonly body?: unknown }) => {
      const url = String(input);
      (recorded.urls as string[]).push(url);
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      (recorded.bodies as unknown[]).push(body);
      const view = url.split("/views/")[1] ?? "";
      const dto = (handlers[view] ?? (() => null))(body);
      return new Response(okBody(dto), { status: 200 });
    }),
  );
  return recorded;
};

export const installProjectQueue = (
  nodes:
    | ReadonlyArray<Record<string, unknown>>
    | ((projectId: string) => ReadonlyArray<Record<string, unknown>>),
  inboxFor: (
    workspaceId: string,
  ) => ReadonlyArray<Record<string, unknown>> | { readonly problem: string },
  verificationFor: (workId: string) => unknown,
  onCommand?: (body: Record<string, unknown>) => unknown,
): Recorded => {
  const recorded: Recorded = { urls: [], bodies: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { readonly body?: unknown }) => {
      const url = String(input);
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      (recorded.urls as string[]).push(url);
      (recorded.bodies as unknown[]).push(body);
      if (url === "/commands") {
        const receipt = onCommand?.(body);
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: receipt ?? {
              commandId: "cmd_queue",
              resolution: "Committed",
            },
          }),
          { status: 200 },
        );
      }
      const view = url.split("/views/")[1] ?? "";
      if (view === "responsibility-tree") {
        const projectId = (body as { readonly projectId: string }).projectId;
        const projectNodes =
          typeof nodes === "function" ? nodes(projectId) : nodes;
        return new Response(okBody({ nodes: projectNodes }), { status: 200 });
      }
      if (view === "inbox-view") {
        const request = body as { readonly workspaceId: string };
        const result = inboxFor(request.workspaceId);
        if (!Array.isArray(result) && "problem" in result) {
          return new Response(
            JSON.stringify({
              ok: false,
              status: 200,
              problem: {
                code: "view/inbox-unavailable",
                category: "unavailable",
                message: result.problem,
                correlationId: null,
                retryDisposition: "retryable",
                safeDetails: {},
              },
            }),
            { status: 200 },
          );
        }
        return new Response(okBody(inboxDto(result)), { status: 200 });
      }
      if (view === "verification") {
        const request = body as { readonly workId: string };
        const result = verificationFor(request.workId);
        if (
          typeof result === "object" &&
          result !== null &&
          "problem" in result
        ) {
          return new Response(
            JSON.stringify({ ok: false, problem: result.problem }),
            { status: 200 },
          );
        }
        return new Response(okBody(result), { status: 200 });
      }
      if (view === "attention") {
        return new Response(okBody({ rows: [] }), { status: 200 });
      }
      if (view === "transcript") {
        return new Response(okBody({ entries: [] }), { status: 200 });
      }
      throw new Error(`unexpected request: ${url}`);
    }),
  );
  return recorded;
};
