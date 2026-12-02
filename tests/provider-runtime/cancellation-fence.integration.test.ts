import { rmSync } from "node:fs";
import { Effect, Exit, Fiber, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import type {
  Execution,
  ExecutionId,
  LeaseGeneration,
} from "../../packages/domain/src/index.js";
import {
  ExecutionRepository,
  type LeaseRecord,
} from "../../packages/ports/src/index.js";
import {
  client,
  deferred,
  initialize,
  makeHarness,
  readAttempt,
  readTurn,
  runtimeEffect,
  waitForSignal,
} from "./support.js";

describe("BE-P1-13 ProviderRuntimeLive persistCancelled ExecutionFence guard", () => {
  it("skips Cancelled persistence when the execution lease fence was stolen by a newer generation", async () => {
    const entered = deferred();
    const controller = new AbortController();
    let currentGen = 1;
    const fakeExecutionRepo = Layer.succeed(
      ExecutionRepository,
      ExecutionRepository.of({
        findById: () => Effect.succeed(Option.none<Execution>()),
        currentLease: (executionId: ExecutionId) =>
          Effect.succeed(
            Option.some<LeaseRecord>({
              executionId,
              workerId: currentGen === 1 ? "worker-old" : "worker-new",
              workerIncarnationId: `inc-${currentGen}`,
              generation: currentGen as LeaseGeneration,
              expiresAt: "2026-12-31T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            }),
          ),
      } as never),
    );
    const harness = makeHarness(
      client({
        externalEffectPossible: false,
        stream: async function* ({ context }) {
          yield { type: "response_started" };
          entered.resolve();
          await waitForSignal(context.cancellationSignal as AbortSignal);
        },
      }),
    );
    try {
      await initialize(harness);
      const fiber = Effect.runFork(
        Effect.provide(
          runtimeEffect(controller.signal),
          Layer.merge(harness.app, fakeExecutionRepo),
        ) as never,
      );
      await entered.promise;
      // Simulate lease takeover by a newer worker generation before abort.
      currentGen = 2;
      controller.abort();
      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit)).toBe(true);
      // Stale worker must NOT overwrite the attempt or turn as Cancelled.
      expect(readAttempt(harness.databaseFile)?.outcome).toBe("InProgress");
      expect(readTurn(harness.databaseFile)?.finish_reason).toBeNull();
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });
});
