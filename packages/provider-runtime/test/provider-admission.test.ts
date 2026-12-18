import { Deferred, Effect, Exit, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeAdaptiveProviderAdmission,
  makeDeploymentAimdController,
  makeFairPriorityQueue,
} from "../src/admission/index.js";

describe("adaptive provider concurrency admission", () => {
  it("starts at 4 for remote and 2 for local loopback, scaling up under healthy capacity", () => {
    let now = 1_000;
    const remote = makeDeploymentAimdController({
      deploymentKey: "dep-cloud",
      isLocalEndpoint: false,
      nowMs: () => now,
    });
    expect(remote.snapshot(0).limit).toBe(4);

    const local = makeDeploymentAimdController({
      deploymentKey: "dep-local",
      isLocalEndpoint: true,
      nowMs: () => now,
    });
    expect(local.snapshot(0).limit).toBe(2);

    // Fill local to capacity (2) and complete 3 healthy turns -> limit grows 2 -> 3
    for (let i = 0; i < 3; i += 1) {
      const a = local.onAcquire(now);
      const b = local.onAcquire(now);
      expect(a.inFlightAtAcquire).toBe(1);
      expect(b.inFlightAtAcquire).toBe(2);
      now += 150;
      local.onRelease(
        { _tag: "Healthy", ttftMs: 120, approxInputTokens: 2000 },
        b.inFlightAtAcquire,
        now,
      );
      local.onRelease(
        { _tag: "Healthy", ttftMs: 130, approxInputTokens: 2000 },
        a.inFlightAtAcquire,
        now,
      );
    }
    expect(local.snapshot(0).limit).toBeGreaterThanOrEqual(3);
  });

  it("halves limit once per burst debounce window on hard congestion and honors Retry-After pause", () => {
    let now = 10_000;
    const ctrl = makeDeploymentAimdController({
      deploymentKey: "dep-cloud",
      isLocalEndpoint: false,
      nowMs: () => now,
    });
    expect(ctrl.snapshot(0).limit).toBe(4);

    // 4 concurrent requests hit 429 within the same 2s burst -> only halve once (4 -> 2), not straight to 1
    const acqs = [
      ctrl.onAcquire(now),
      ctrl.onAcquire(now),
      ctrl.onAcquire(now),
      ctrl.onAcquire(now),
    ];
    now += 100;
    for (const acq of acqs) {
      ctrl.onRelease(
        { _tag: "RateLimited", retryAfterMs: 3_000 },
        acq.inFlightAtAcquire,
        now,
      );
    }
    const snap = ctrl.snapshot(0);
    expect(snap.limit).toBe(2);
    expect(snap.pausedUntilMs).toBe(now + 3_000);
    expect(ctrl.canDispatch(now + 1_000)).toBe(false);
    expect(ctrl.canDispatch(now + 3_000)).toBe(true);

    // Next congestion after debounce window halves 2 -> 1
    now += 3_500;
    const next = ctrl.onAcquire(now);
    const next2 = ctrl.onAcquire(now);
    ctrl.onRelease({ _tag: "Timeout" }, next2.inFlightAtAcquire, now + 500);
    ctrl.onRelease({ _tag: "Cancelled" }, next.inFlightAtAcquire, now + 500);
    expect(ctrl.snapshot(0).limit).toBe(1);
  });

  it("does not falsely throttle on a single large-prompt slow prefill, but steps down on sustained normalized TTFT spikes under contention", () => {
    let now = 20_000;
    const ctrl = makeDeploymentAimdController({
      deploymentKey: "dep-cloud",
      isLocalEndpoint: false,
      nowMs: () => now,
    });

    // Establish healthy baseline: ~500ms per 1k input tokens (2k tokens -> 1000ms)
    for (let i = 0; i < 3; i += 1) {
      const acq = ctrl.onAcquire(now);
      now += 1_000;
      ctrl.onRelease(
        { _tag: "Healthy", ttftMs: 1_000, approxInputTokens: 2_000 },
        acq.inFlightAtAcquire,
        now,
      );
    }
    expect(ctrl.snapshot(0).limit).toBe(4);

    // Single huge 100k-token prompt taking 25s (250ms per 1k tokens -> actually faster per token!)
    const big1 = ctrl.onAcquire(now);
    const big2 = ctrl.onAcquire(now);
    now += 25_000;
    ctrl.onRelease(
      { _tag: "Healthy", ttftMs: 25_000, approxInputTokens: 100_000 },
      big2.inFlightAtAcquire,
      now,
    );
    ctrl.onRelease(
      { _tag: "Healthy", ttftMs: 25_000, approxInputTokens: 100_000 },
      big1.inFlightAtAcquire,
      now,
    );
    expect(ctrl.snapshot(0).limit).toBe(4);

    // Now simulate true server queueing: small 2k prompts taking 20s (10_000ms/1k >> 4x baseline) under inFlight >= 2
    const c1 = ctrl.onAcquire(now);
    const c2 = ctrl.onAcquire(now);
    now += 20_000;
    ctrl.onRelease(
      { _tag: "Healthy", ttftMs: 20_000, approxInputTokens: 2_000 },
      c2.inFlightAtAcquire,
      now,
    );
    ctrl.onRelease(
      { _tag: "Healthy", ttftMs: 20_000, approxInputTokens: 2_000 },
      c1.inFlightAtAcquire,
      now,
    );
    expect(ctrl.snapshot(0).limit).toBe(3);
  });

  it("orders lanes probe > interactive > delegated > background, applies per-workspace fair round-robin in delegated, and ages starved waiters", () => {
    const q = makeFairPriorityQueue<string>();
    const t0 = 1_000;

    q.enqueue({
      id: "bg-1",
      lane: "background",
      fairKey: "ws-bg",
      enqueuedAtMs: t0,
    });
    q.enqueue({
      id: "a-1",
      lane: "delegated",
      fairKey: "ws-a",
      enqueuedAtMs: t0 + 1,
    });
    q.enqueue({
      id: "a-2",
      lane: "delegated",
      fairKey: "ws-a",
      enqueuedAtMs: t0 + 2,
    });
    q.enqueue({
      id: "a-3",
      lane: "delegated",
      fairKey: "ws-a",
      enqueuedAtMs: t0 + 3,
    });
    q.enqueue({
      id: "b-1",
      lane: "delegated",
      fairKey: "ws-b",
      enqueuedAtMs: t0 + 4,
    });
    q.enqueue({
      id: "b-2",
      lane: "delegated",
      fairKey: "ws-b",
      enqueuedAtMs: t0 + 5,
    });
    q.enqueue({
      id: "int-1",
      lane: "interactive",
      fairKey: "ws-root",
      enqueuedAtMs: t0 + 6,
    });
    q.enqueue({
      id: "probe-1",
      lane: "probe",
      fairKey: "probe",
      enqueuedAtMs: t0 + 7,
    });

    const order: string[] = [];
    while (q.size() > 0) {
      const next = q.dequeue(t0 + 10);
      if (next !== undefined) order.push(next.id);
    }

    expect(order).toEqual([
      "probe-1",
      "int-1",
      "a-1",
      "b-1",
      "a-2",
      "b-2",
      "a-3",
      "bg-1",
    ]);

    // Aging test: background waited >= 90s gets promoted ahead of fresh delegated waiters
    const q2 = makeFairPriorityQueue<string>();
    q2.enqueue({
      id: "old-bg",
      lane: "background",
      fairKey: "ws-bg",
      enqueuedAtMs: 0,
    });
    q2.enqueue({
      id: "fresh-del",
      lane: "delegated",
      fairKey: "ws-a",
      enqueuedAtMs: 95_000,
    });
    // Both effective rank 2, old-bg arrived earlier
    expect(q2.dequeue(96_000)?.id).toBe("old-bg");
  });

  it("serializes queued waiters cleanly, supports instant AbortSignal cancellation, isolates deployments, and tracks healthy activity", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
      remoteInitialLimit: 4,
    });

    // Acquire the single local slot
    const p1 = await Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-local-18011",
        isLocalEndpoint: true,
        lane: "delegated",
        fairKey: "ws-a",
      }),
    );
    expect(p1.waitedMs).toBe(0);
    p1.noteHealthyActivity();
    expect(admission.inspect("dep-local-18011").lastHealthyAtMs).not.toBeNull();
    expect(admission.inspect("dep-local-18011").inFlight).toBe(1);

    // Cloud deployment is completely independent and acquires immediately
    const pCloud = await Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-cloud-deepseek",
        isLocalEndpoint: false,
        lane: "interactive",
        fairKey: "ws-root",
      }),
    );
    expect(pCloud.waitedMs).toBe(0);
    pCloud.release({ _tag: "Healthy", ttftMs: 150 });

    // Queue a delegated waiter and a higher-priority probe waiter behind p1, plus an aborted waiter
    const queueUpdates: number[] = [];
    const abortController = new AbortController();
    const cancelledPromise = Effect.runPromise(
      Effect.result(
        admission.acquire({
          deploymentKey: "dep-local-18011",
          isLocalEndpoint: true,
          lane: "delegated",
          fairKey: "ws-cancel",
          cancellationSignal: abortController.signal,
        }),
      ),
    );
    const delegatedPromise = Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-local-18011",
        isLocalEndpoint: true,
        lane: "delegated",
        fairKey: "ws-b",
        onQueueUpdate: (s) => queueUpdates.push(s.position),
      }),
    );
    const probePromise = Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-local-18011",
        isLocalEndpoint: true,
        lane: "probe",
        fairKey: "probe",
      }),
    );

    expect(admission.inspect("dep-local-18011").queueDepth).toBe(3);

    // Abort ws-cancel while queued -> settles immediately without releasing p1
    abortController.abort();
    const cancelResult = await cancelledPromise;
    expect(cancelResult._tag).toBe("Failure");
    if (cancelResult._tag === "Failure") {
      expect(cancelResult.failure._tag).toBe("ProviderAdmissionCancelled");
    }
    expect(admission.inspect("dep-local-18011").queueDepth).toBe(2);

    // Release p1 -> probe jumps ahead of ws-b!
    const acquiredOrder: string[] = [];
    const probeWatched = probePromise.then((permit) => {
      acquiredOrder.push("probe");
      return permit;
    });
    const delegatedWatched = delegatedPromise.then((permit) => {
      acquiredOrder.push("delegated");
      return permit;
    });

    p1.release({ _tag: "Healthy", ttftMs: 200 });
    // Calling release twice is strictly idempotent (must not release slot twice!)
    p1.release({ _tag: "Healthy", ttftMs: 200 });

    const pProbe = await probeWatched;
    expect(acquiredOrder).toEqual(["probe"]);
    expect(admission.inspect("dep-local-18011").inFlight).toBe(1);

    pProbe.release({ _tag: "Healthy", ttftMs: 100 });
    const pDelegated = await delegatedWatched;
    expect(acquiredOrder).toEqual(["probe", "delegated"]);
    expect(queueUpdates.length).toBeGreaterThan(0);

    pDelegated.release({ _tag: "Healthy", ttftMs: 180 });
    expect(admission.inspect("dep-local-18011").inFlight).toBe(0);
    expect(admission.inspect("dep-local-18011").queueDepth).toBe(0);
  });

  it("times out cleanly with ProviderAdmissionQueueTimeout without leaking queue entries", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
    });
    const holder = await Effect.runPromise(
      admission.acquire({
        deploymentKey: "dep-stuck",
        isLocalEndpoint: true,
        lane: "interactive",
        fairKey: "ws-1",
      }),
    );

    const timedOut = await Effect.runPromise(
      Effect.result(
        admission.acquire({
          deploymentKey: "dep-stuck",
          isLocalEndpoint: true,
          lane: "delegated",
          fairKey: "ws-2",
          queueWaitTimeoutMs: 40,
        }),
      ),
    );
    expect(timedOut._tag).toBe("Failure");
    if (timedOut._tag === "Failure") {
      expect(timedOut.failure._tag).toBe("ProviderAdmissionQueueTimeout");
    }
    expect(admission.inspect("dep-stuck").queueDepth).toBe(0);
    holder.release({ _tag: "Healthy" });
    expect(admission.inspect("dep-stuck").inFlight).toBe(0);
  });

  it("never leaks inFlight slots when release()->grant() races with Fiber.interrupt, Effect.raceFirst, or AbortSignal at localInitialLimit=1 (#347)", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
      minLimit: 1,
      maxLimit: 1,
    });
    const deploymentKey = "dep-race-limit-1";

    for (let round = 0; round < 15; round += 1) {
      await Effect.runPromise(
        Effect.gen(function* () {
          const holderEntered = Deferred.makeUnsafe<void>();
          const releaseHolder = Deferred.makeUnsafe<void>();

          const holderFiber = yield* Effect.forkChild(
            admission.withPermit(
              {
                deploymentKey,
                isLocalEndpoint: true,
                lane: "interactive",
                fairKey: `holder-${round}`,
              },
              ({ setOutcome }) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(holderEntered, undefined);
                  yield* Deferred.await(releaseHolder);
                  setOutcome({ _tag: "Healthy", ttftMs: 5 });
                }),
            ),
          );
          yield* Deferred.await(holderEntered);
          expect(admission.inspect(deploymentKey).inFlight).toBe(1);

          // Queue multiple fibers that will be interrupted in the exact same
          // turn as holder release -> drainBucket -> grant().
          const abortCtrl = new AbortController();
          const waiterFibers: Array<Fiber.Fiber<unknown, unknown>> = [];
          for (let i = 0; i < 6; i += 1) {
            const f = yield* Effect.forkChild(
              admission.withPermit(
                {
                  deploymentKey,
                  isLocalEndpoint: true,
                  lane: i === 0 ? "probe" : "delegated",
                  fairKey: `waiter-${round}-${i}`,
                  ...(i === 1 ? { cancellationSignal: abortCtrl.signal } : {}),
                },
                ({ setOutcome }) =>
                  Effect.gen(function* () {
                    yield* Effect.yieldNow;
                    setOutcome({ _tag: "Healthy", ttftMs: 5 });
                  }),
              ),
            );
            waiterFibers.push(f);
          }

          // Also race one queued waiter with an immediate raceFirst loser/winner
          const racedFiber = yield* Effect.forkChild(
            Effect.raceFirst(
              admission.withPermit(
                {
                  deploymentKey,
                  isLocalEndpoint: true,
                  lane: "interactive",
                  fairKey: `raced-${round}`,
                },
                ({ setOutcome }) =>
                  Effect.gen(function* () {
                    yield* Effect.sleep("50 millis");
                    setOutcome({ _tag: "Healthy", ttftMs: 5 });
                    return "acquired";
                  }),
              ),
              Effect.yieldNow.pipe(Effect.as("cancelled-by-race")),
            ),
          );

          yield* Effect.yieldNow;
          // Release holder AND simultaneously trigger abort + fiber interrupts!
          yield* Deferred.succeed(releaseHolder, undefined);
          abortCtrl.abort();
          yield* Effect.all(
            waiterFibers.map((f) => Fiber.interrupt(f)),
            { concurrency: "unbounded" },
          );
          yield* Fiber.await(holderFiber);
          yield* Fiber.await(racedFiber);
        }),
      );

      const snap = admission.inspect(deploymentKey);
      expect(snap.inFlight).toBe(0);
      expect(snap.queueDepth).toBe(0);
    }

    // Subsequent healthy request acquires immediately without deadlock/timeout
    const followUp = await Effect.runPromise(
      admission.withPermit(
        {
          deploymentKey,
          isLocalEndpoint: true,
          lane: "interactive",
          fairKey: "ws-healthy-after-storm",
          queueWaitTimeoutMs: 500,
        },
        ({ permit, setOutcome }) =>
          Effect.sync(() => {
            setOutcome({ _tag: "Healthy", ttftMs: 10 });
            return permit.waitedMs;
          }),
      ),
    );
    expect(followUp).toBe(0);
    expect(admission.inspect(deploymentKey).inFlight).toBe(0);
    expect(admission.inspect(deploymentKey).queueDepth).toBe(0);
  });

  it("releases permits across typed failure, defect, and high-concurrency stress without leaking slots (#347)", async () => {
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
      minLimit: 1,
      maxLimit: 2,
    });
    const deploymentKey = "dep-stress-347";

    // Typed failure releases permit cleanly
    const failedExit = await Effect.runPromiseExit(
      admission.withPermit(
        {
          deploymentKey,
          isLocalEndpoint: true,
          lane: "interactive",
          fairKey: "ws-fail",
        },
        ({ setOutcome }) => {
          setOutcome({ _tag: "OtherFailure" });
          return Effect.fail("boom");
        },
      ),
    );
    expect(Exit.isFailure(failedExit)).toBe(true);
    expect(admission.inspect(deploymentKey).inFlight).toBe(0);

    // Uncaught defect releases permit cleanly
    const defectExit = await Effect.runPromiseExit(
      admission.withPermit(
        {
          deploymentKey,
          isLocalEndpoint: true,
          lane: "interactive",
          fairKey: "ws-defect",
        },
        () => Effect.die(new Error("unexpected defect")),
      ),
    );
    expect(Exit.isFailure(defectExit)).toBe(true);
    expect(admission.inspect(deploymentKey).inFlight).toBe(0);

    // 40-fiber mixed stress across all lanes with intermittent interrupts
    const lanes = ["probe", "interactive", "delegated", "background"] as const;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fibers = yield* Effect.all(
          Array.from({ length: 40 }, (_, i) => {
            const ctrl = new AbortController();
            const work = admission.withPermit(
              {
                deploymentKey,
                isLocalEndpoint: true,
                lane: lanes[i % lanes.length] ?? "interactive",
                fairKey: `ws-${i % 5}`,
                cancellationSignal: ctrl.signal,
                queueWaitTimeoutMs: 2_000,
              },
              ({ permit, setOutcome }) =>
                Effect.gen(function* () {
                  permit.noteHealthyActivity();
                  yield* Effect.yieldNow;
                  if (i % 7 === 0) {
                    setOutcome({ _tag: "OtherFailure" });
                    return yield* Effect.fail("transient");
                  }
                  setOutcome({ _tag: "Healthy", ttftMs: 5 });
                  return i;
                }),
            );
            return Effect.forkChild(work).pipe(
              Effect.map((fiber) => ({ fiber, ctrl, index: i })),
            );
          }),
        );

        for (const item of fibers) {
          if (item.index % 4 === 0) {
            item.ctrl.abort();
          } else if (item.index % 3 === 0) {
            yield* Fiber.interrupt(item.fiber);
          }
        }
        yield* Effect.all(
          fibers.map((item) => Fiber.await(item.fiber)),
          { concurrency: "unbounded" },
        );
      }),
    );

    const finalSnap = admission.inspect(deploymentKey);
    expect(finalSnap.inFlight).toBe(0);
    expect(finalSnap.queueDepth).toBe(0);
  });
});
