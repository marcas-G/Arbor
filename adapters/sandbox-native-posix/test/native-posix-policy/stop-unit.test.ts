import { describe, expect, it } from "vitest";
import { stopSystemdUnitWithDeps } from "../../src/index.js";
import { NativeProcessCleanupFailure } from "../../src/types.js";

describe("stopSystemdUnitWithDeps (R2.4b)", () => {
  it("stops looping and throws NativeProcessCleanupFailure when unit stays not-found past maxAttempts", async () => {
    let stopCalls = 0;
    let showCalls = 0;
    await expect(
      stopSystemdUnitWithDeps({
        controlUnit: async (operation) => {
          if (operation === "stop") {
            stopCalls += 1;
            return { ok: false, stdout: "" };
          }
          showCalls += 1;
          return {
            ok: true,
            stdout: "LoadState=not-found\nActiveState=inactive\n",
          };
        },
        isClientFinished: () => false,
        sleep: async () => undefined,
        maxAttempts: 4,
        maxWaitMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(NativeProcessCleanupFailure);
    expect(stopCalls).toBe(4);
    expect(showCalls).toBe(4);
  });

  it("stops looping when maxWaitMs deadline is exceeded", async () => {
    let tick = 0;
    await expect(
      stopSystemdUnitWithDeps({
        controlUnit: async (operation) =>
          operation === "stop"
            ? { ok: false, stdout: "" }
            : {
                ok: true,
                stdout: "LoadState=not-found\nActiveState=inactive\n",
              },
        isClientFinished: () => false,
        sleep: async () => undefined,
        now: () => {
          tick += 500;
          return tick;
        },
        maxAttempts: 100,
        maxWaitMs: 1000,
      }),
    ).rejects.toBeInstanceOf(NativeProcessCleanupFailure);
  });

  it("succeeds as soon as stop succeeds or client finishes", async () => {
    let attempts = 0;
    await expect(
      stopSystemdUnitWithDeps({
        controlUnit: async (operation) => {
          if (operation === "stop") {
            attempts += 1;
            return { ok: attempts >= 3, stdout: "" };
          }
          return {
            ok: true,
            stdout: "LoadState=not-found\nActiveState=inactive\n",
          };
        },
        isClientFinished: () => false,
        sleep: async () => undefined,
        maxAttempts: 10,
      }),
    ).resolves.toBeUndefined();
    expect(attempts).toBe(3);
  });
});
