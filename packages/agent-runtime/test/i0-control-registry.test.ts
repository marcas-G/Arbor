import type { WaitSpec } from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AgentActionHandler,
  classifyToolRoute,
  makeControlToolRegistry,
} from "../src/control.js";

const invocation = (toolName: string, value: unknown): ToolInvocation => ({
  providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
  outputPosition: 0,
  callRef: "call-1",
  toolName,
  argumentsJson: JSON.stringify(value),
});

const sendHandler: AgentActionHandler = {
  action: "SendMessage",
  handle: () =>
    Effect.succeed({
      _tag: "Observation",
      source: "Runtime",
      observation: { text: "accepted", truncated: false },
    }),
};

describe("I0 ControlToolRegistry", () => {
  it("keeps WorkBlocker resolution hidden until its durable handler is registered", () => {
    const unavailable = makeControlToolRegistry();
    expect(
      unavailable
        .definitions()
        .some((tool) => tool.name === "resolve_work_blocker"),
    ).toBe(false);
    const registered = makeControlToolRegistry([
      {
        action: "ResolveWorkBlocker",
        handle: () =>
          Effect.succeed({
            _tag: "Observation",
            source: "Runtime",
            observation: { text: "resolved", truncated: false },
          }),
      },
    ]);
    expect(
      registered
        .definitions()
        .some((tool) => tool.name === "resolve_work_blocker"),
    ).toBe(true);
  });

  it("fails closed on Blocked wait unless the WorkBlocker recovery handler is active", async () => {
    const action = {
      _tag: "Wait" as const,
      disposition: "Blocked" as const,
      request: "need the resource boundary updated",
    };
    const execution = {
      executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
      binding: {
        _tag: "WorkspaceExecution",
        workspaceId: "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
        episode: {
          _tag: "WorkEpisode",
          workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1",
          targetWorkRevision: 0,
        },
      },
    } as never;
    const invocationValue = invocation("wait", {});
    const unavailable = makeControlToolRegistry();
    await expect(
      Effect.runPromise(
        unavailable.handle({
          action,
          invocation: invocationValue,
          execution,
          context: {} as never,
        }),
      ),
    ).rejects.toMatchObject({ _tag: "AgentActionRejected" });

    const available = makeControlToolRegistry([
      {
        action: "ResolveWorkBlocker",
        handle: () =>
          Effect.succeed({
            _tag: "Observation",
            source: "Runtime",
            observation: { text: "resolved", truncated: false },
          }),
      },
    ]);
    await expect(
      Effect.runPromise(
        available.handle({
          action,
          invocation: invocationValue,
          execution,
          context: {} as never,
        }),
      ),
    ).resolves.toMatchObject({
      _tag: "BlockedWorkEpisodeRequest",
      request: action.request,
    });
  });

  it("exposes only registered control identities and classifies by registry identity", () => {
    const registry = makeControlToolRegistry([sendHandler]);
    expect(registry.definitions().map((tool) => tool.name)).toEqual([
      "wait",
      "send_message",
      "escalate",
    ]);
    expect(registry.classify("wait")).toBe("Control");
    expect(registry.classify("arbor_wait")).toBe("Control");
    expect(registry.classify("read")).toBe("NotControl");
    expect(registry.classify("arbor_unregistered")).toBe("NotControl");
    expect(
      classifyToolRoute(
        [
          { name: "read", route: "Executable" },
          { name: "wait", route: "Control", stableId: "core.control.wait" },
        ],
        registry,
        "read",
      ),
    ).toEqual({ _tag: "Executable" });
    expect(
      classifyToolRoute(
        [{ name: "wait", route: "Control", stableId: "core.control.wait" }],
        registry,
        "wait",
      ),
    ).toEqual({ _tag: "Control", stableId: "core.control.wait" });
    expect(
      classifyToolRoute(
        [
          {
            name: "arbor_wait",
            route: "Control",
            version: "1",
            hash: "3c84373e",
          },
        ],
        registry,
        "arbor_wait",
      ),
    ).toEqual({ _tag: "Control", stableId: "core.control.wait" });
    expect(
      classifyToolRoute(
        [
          {
            name: "wait",
            route: "Control",
            stableId: "core.control.wait",
            version: "1",
            hash: "stale-hash",
          },
        ],
        registry,
        "wait",
      ),
    ).toEqual({
      _tag: "Stale",
      route: "Control",
      stableId: "core.control.wait",
    });
    expect(
      classifyToolRoute(
        [{ name: "arbor_missing", route: "Control" }],
        registry,
        "arbor_missing",
      ),
    ).toEqual({ _tag: "Invalid", reason: "RouteRegistryMismatch" });
    expect(classifyToolRoute([], registry, "shell")).toEqual({
      _tag: "Invalid",
      reason: "UnknownTool",
    });
  });

  it("decodes a bounded Wait action and rejects malformed or extra fields", () => {
    const registry = makeControlToolRegistry();
    const valid = Effect.runSync(
      registry.decode(
        invocation("wait", {
          disposition: "Yielded",
          reason: "await response",
          waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
        }),
      ),
    );
    expect(valid.action).toEqual({
      _tag: "Wait",
      disposition: "Yielded",
      reason: "await response",
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    });

    expect(() =>
      Effect.runSync(
        registry.decode(
          invocation("wait", {
            reason: "wait",
            waitSpec: { mode: "Any", conditions: [] },
          }),
        ),
      ),
    ).toThrow();
    expect(() =>
      Effect.runSync(
        registry.decode(
          invocation("wait", {
            reason: "wait",
            waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
            authority: "invented",
          }),
        ),
      ),
    ).toThrow();
  });

  it("registers a durable wait before yielding when a wait registrar is provided", async () => {
    let registered = 0;
    const registry = makeControlToolRegistry([
      {
        action: "Wait",
        handle: ({ action }) => {
          registered += 1;
          expect(action._tag).toBe("Wait");
          if (action._tag !== "Wait" || action.disposition !== "Yielded") {
            return Effect.die("unexpected action");
          }
          expect(action.waitSpec.conditions).toHaveLength(1);
          return Effect.succeed({
            _tag: "Settle",
            settlement: {
              _tag: "Completed",
              result: {
                _tag: "Yielded",
                reason: action.reason,
                waitSpec: action.waitSpec as WaitSpec,
              },
            },
          });
        },
      },
    ]);
    const decoded = Effect.runSync(
      registry.decode(
        invocation("wait", {
          reason: "await verification",
          waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
        }),
      ),
    );
    const outcome = await Effect.runPromise(
      registry.handle({
        action: decoded.action,
        invocation: invocation("wait", {
          reason: "await verification",
          waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
        }),
        execution: {
          executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
          projectId: "prj_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
          workspaceId: "ws_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
          binding: {
            _tag: "WorkspaceExecution",
            workspaceId: "ws_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
            episode: {
              _tag: "WorkEpisode",
              workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
              targetWorkRevision: 0,
            },
          },
        } as never,
        context: { _tag: "System", principal: "runtime:system" } as never,
      }),
    );
    expect(registered).toBe(1);
    expect(outcome).toMatchObject({
      _tag: "Settle",
      settlement: { _tag: "Completed" },
    });
  });

  it("decodes SendMessage semantic fields without requiring Runtime bindings", () => {
    const registry = makeControlToolRegistry([sendHandler]);
    const query = Effect.runSync(
      registry.decode(
        invocation("send_message", {
          kind: "Query",
          body: "What is the current status?",
          recipientWorkspaceId: "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
        }),
      ),
    );
    expect(query.action._tag).toBe("SendMessage");
    if (query.action._tag === "SendMessage") {
      expect(query.action.kind).toBe("Query");
      expect(query.action.recipientWorkspaceId).toBe(
        "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
      );
      expect(query.action).not.toHaveProperty("bodyRef");
    }

    const reply = Effect.runSync(
      registry.decode(
        invocation("send_message", {
          kind: "Reply",
          body: "The status is ready.",
        }),
      ),
    );
    expect(reply.action._tag).toBe("SendMessage");
  });

  it("fails closed for unknown tools, malformed JSON, and invalid SendMessage arguments", () => {
    const registry = makeControlToolRegistry([sendHandler]);
    expect(() =>
      Effect.runSync(registry.decode(invocation("arbor_unknown", {}))),
    ).toThrow();
    expect(() =>
      Effect.runSync(
        registry.decode({
          ...invocation("wait", {}),
          argumentsJson: "{",
        }),
      ),
    ).toThrow();
    expect(() =>
      Effect.runSync(
        registry.decode(
          invocation("send_message", {
            kind: "Deliver",
            body: "not in SendMessage",
          }),
        ),
      ),
    ).toThrow();
  });
});
