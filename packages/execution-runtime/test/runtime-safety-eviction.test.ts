import { ExecutionId, parse } from "@arbor/domain";
import { RuntimeSafetyGate } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUNTIME_SAFETY_POLICY,
  evictExecutionSafetyState,
  RuntimeSafetyGateLive,
  trackedExecutionSafetyStateCount,
} from "../src/runtime-safety.js";

const makeExecutionId = (suffix: number): ExecutionId =>
  parse(ExecutionId)(
    `exe_018f2b3c-4d5e-7abc-8def-${String(suffix).padStart(12, "0")}`,
  );

describe("RuntimeSafetyGateLive bounded lifecycle & eviction (R2.4b)", () => {
  it("evicts settled/finished executions via evictExecutionSafetyState", async () => {
    const exe1 = makeExecutionId(1);
    const exe2 = makeExecutionId(2);
    await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* RuntimeSafetyGate;
        expect(trackedExecutionSafetyStateCount(gate)).toBe(0);

        yield* gate.admitActivity(exe1, {
          _tag: "ToolInvocation",
          fingerprint: "read:a",
        });
        yield* gate.admitActivity(exe2, {
          _tag: "ToolInvocation",
          fingerprint: "read:b",
        });
        expect(trackedExecutionSafetyStateCount(gate)).toBe(2);

        evictExecutionSafetyState(gate, exe1);
        expect(trackedExecutionSafetyStateCount(gate)).toBe(1);

        // Evicted execution starts with clean counters if re-admitted.
        const decision = yield* gate.admitActivity(exe1, {
          _tag: "ToolInvocation",
          fingerprint: "read:a",
        });
        expect(decision).toBe("Continue");
        expect(trackedExecutionSafetyStateCount(gate)).toBe(2);

        evictExecutionSafetyState(gate, exe1);
        evictExecutionSafetyState(gate, exe2);
        expect(trackedExecutionSafetyStateCount(gate)).toBe(0);
      }).pipe(Effect.provide(RuntimeSafetyGateLive())),
    );
  });

  it("bounds tracked executions with LRU eviction when maxTrackedExecutions is reached", async () => {
    const exe1 = makeExecutionId(11);
    const exe2 = makeExecutionId(12);
    const exe3 = makeExecutionId(13);

    await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* RuntimeSafetyGate;

        // Touch exe1 twice so its repeat count reaches 2 (maxRepeatedFingerprints = 2)
        expect(
          yield* gate.admitActivity(exe1, {
            _tag: "ToolInvocation",
            fingerprint: "dup",
          }),
        ).toBe("Continue");
        expect(
          yield* gate.admitActivity(exe1, {
            _tag: "ToolInvocation",
            fingerprint: "dup",
          }),
        ).toBe("Continue");

        // Touch exe2 and exe3 -> exe1 is LRU and must be evicted when cap=2.
        yield* gate.admitActivity(exe2, {
          _tag: "ToolInvocation",
          fingerprint: "other",
        });
        yield* gate.admitActivity(exe3, {
          _tag: "ToolInvocation",
          fingerprint: "other",
        });
        expect(trackedExecutionSafetyStateCount(gate)).toBe(2);

        // Re-admitting exe1 starts fresh (count=1 <= 2 => Continue, not Stop).
        expect(
          yield* gate.admitActivity(exe1, {
            _tag: "ToolInvocation",
            fingerprint: "dup",
          }),
        ).toBe("Continue");
        expect(trackedExecutionSafetyStateCount(gate)).toBe(2);
      }).pipe(
        Effect.provide(
          RuntimeSafetyGateLive(
            {
              ...DEFAULT_RUNTIME_SAFETY_POLICY,
              maxRepeatedFingerprints: 2,
            },
            { maxTrackedExecutions: 2 },
          ),
        ),
      ),
    );
  });

  it("prunes stale execution entries once stateTtlMs elapses", async () => {
    let clockMs = 1_000;
    const exe1 = makeExecutionId(21);
    const exe2 = makeExecutionId(22);

    await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* RuntimeSafetyGate;
        yield* gate.admitActivity(exe1, {
          _tag: "ToolInvocation",
          fingerprint: "read:1",
        });
        expect(trackedExecutionSafetyStateCount(gate)).toBe(1);

        clockMs += 5_000;
        yield* gate.admitActivity(exe2, {
          _tag: "ToolInvocation",
          fingerprint: "read:2",
        });
        // exe1 expired before exe2 was inserted, so only exe2 remains.
        expect(trackedExecutionSafetyStateCount(gate)).toBe(1);
      }).pipe(
        Effect.provide(
          RuntimeSafetyGateLive(DEFAULT_RUNTIME_SAFETY_POLICY, {
            stateTtlMs: 1_000,
            nowMs: () => clockMs,
          }),
        ),
      ),
    );
  });
});
