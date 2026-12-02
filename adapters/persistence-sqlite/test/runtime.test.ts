import { Clock, IdGenerator } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { ClockLive, IdGeneratorLive } from "../src/index.js";

describe("clock / id-generator adapters", () => {
  it.effect("provides ISO timestamps from ClockLive", () =>
    Effect.gen(function* () {
      const clock = yield* Clock;
      const now = yield* clock.now();
      expect(Number.isNaN(Date.parse(now))).toBe(false);
    }).pipe(Effect.provide(ClockLive)),
  );

  it.effect("generates unique ids from IdGeneratorLive", () =>
    Effect.gen(function* () {
      const generator = yield* IdGenerator;
      const a = yield* generator.generate<string>("Event");
      const b = yield* generator.generate<string>("Event");
      expect(a.length).toBeGreaterThan(0);
      expect(a).not.toBe(b);
    }).pipe(Effect.provide(IdGeneratorLive)),
  );
});
