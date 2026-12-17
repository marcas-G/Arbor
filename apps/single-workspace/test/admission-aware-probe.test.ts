import { makeAdaptiveProviderAdmission } from "@arbor/provider-runtime";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeAdmissionAwareDeploymentProbe } from "../src/settings/admission-aware-probe.js";
import type { V1ProbeDeploymentResult } from "../src/settings/provider-adapters-v1.js";

const okBaseResult: V1ProbeDeploymentResult = {
  ok: true,
  qualificationBadge: "Experimental",
  bindingFingerprint: `p16fp_${"a".repeat(64)}`,
  checkedAt: "2026-12-17T00:00:00.000Z",
};

describe("makeAdmissionAwareDeploymentProbe", () => {
  it("returns ok via lightweight /v1/models without contending when deployment is actively streaming healthy tokens", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
    });
    const holder = await Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-qwen-local-18011",
        isLocalEndpoint: true,
        lane: "delegated",
        fairKey: "ws-child",
      }),
    );
    holder.noteHealthyActivity();

    const baseProbe = vi.fn(async () => okBaseResult);
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("http://127.0.0.1:18011/v1/models");
      return new Response(
        JSON.stringify({ data: [{ id: "qwen3.8-flash-next" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const probe = makeAdmissionAwareDeploymentProbe(admission, { baseProbe });
    const result = await probe({
      deploymentId: "dep-qwen-local-18011",
      protocolFamily: "openai-responses",
      modelRef: "qwen3.8-flash-next",
      endpoint: "http://127.0.0.1:18011/v1",
      apiKey: "sk-local-test",
      fetch: mockFetch as typeof globalThis.fetch,
    });

    expect(result.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(baseProbe).not.toHaveBeenCalled();

    holder.release({ _tag: "Healthy", ttftMs: 120 });
  });

  it("fails closed with auth/unauthenticated on 401 even when deployment is actively streaming", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
    });
    const holder = await Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-qwen-local-18011",
        isLocalEndpoint: true,
        lane: "interactive",
        fairKey: "ws-root",
      }),
    );
    holder.noteHealthyActivity();

    const baseProbe = vi.fn(async () => okBaseResult);
    const mockFetch = vi.fn(async () => new Response("nope", { status: 401 }));

    const probe = makeAdmissionAwareDeploymentProbe(admission, { baseProbe });
    const result = await probe({
      deploymentId: "dep-qwen-local-18011",
      protocolFamily: "openai-responses",
      modelRef: "qwen3.8-flash-next",
      endpoint: "http://127.0.0.1:18011/v1",
      apiKey: "sk-wrong-key",
      fetch: mockFetch as typeof globalThis.fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.problemCode).toBe("auth/unauthenticated");
    expect(baseProbe).not.toHaveBeenCalled();

    holder.release({ _tag: "Healthy", ttftMs: 100 });
  });

  it("jumps ahead of queued P2 delegated turns via the P0 probe lane when a full probe is required", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
    });
    const holder = await Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-qwen-local-18011",
        isLocalEndpoint: true,
        lane: "delegated",
        fairKey: "ws-1",
      }),
    );
    // Note: no healthy activity recorded yet -> must run full probe through P0 lane

    const order: string[] = [];
    const delegatedWaiter = Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-qwen-local-18011",
        isLocalEndpoint: true,
        lane: "delegated",
        fairKey: "ws-2",
      }),
    ).then((permit) => {
      order.push("delegated");
      permit.release({ _tag: "Healthy", ttftMs: 80 });
    });

    const probe = makeAdmissionAwareDeploymentProbe(admission, {
      baseProbe: async () => {
        order.push("probe");
        return okBaseResult;
      },
    });
    const probePromise = probe({
      deploymentId: "dep-qwen-local-18011",
      protocolFamily: "openai-responses",
      modelRef: "qwen3.8-flash-next",
      endpoint: "http://127.0.0.1:18011/v1",
      apiKey: "sk-local-test",
    });

    // Give microtasks a tick so both waiters are enqueued
    await new Promise((r) => setTimeout(r, 10));
    expect(admission.inspect("dep-qwen-local-18011").queueDepth).toBe(2);

    holder.release({ _tag: "Healthy", ttftMs: 150 });
    const [probeRes] = await Promise.all([probePromise, delegatedWaiter]);
    expect(probeRes.ok).toBe(true);
    expect(order).toEqual(["probe", "delegated"]);
    expect(admission.inspect("dep-qwen-local-18011").inFlight).toBe(0);
  });
});
