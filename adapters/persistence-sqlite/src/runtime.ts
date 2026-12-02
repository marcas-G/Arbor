import { Clock, IdGenerator, RuntimeClock } from "@arbor/ports";
import { Effect, Layer } from "effect";

const cryptoGlobal = globalThis as unknown as {
  readonly crypto: { randomUUID(): string };
  readonly performance: { now(): number };
};

export const ClockLive = Layer.succeed(Clock, {
  now: () => Effect.sync(() => new Date().toISOString()),
});

export const RuntimeClockLive = Layer.succeed(RuntimeClock, {
  epochMillis: () => Date.now(),
  monotonicMillis: () => cryptoGlobal.performance.now(),
});

export const IdGeneratorLive = Layer.succeed(IdGenerator, {
  generate: <T>(_kind: string) =>
    Effect.sync(() => cryptoGlobal.crypto.randomUUID() as unknown as T),
});
