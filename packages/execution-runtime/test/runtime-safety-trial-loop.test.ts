import { ExecutionId, parse } from "@arbor/domain";
import { RuntimeSafetyGate } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { RuntimeSafetyGateLive } from "../src/runtime-safety.js";

const EXEC = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345678999");

describe("RuntimeSafetyGate trial stagnation vs read-only inspection", () => {
  it("does NOT clear repeated failing command fingerprints when only non-mutating read inspections intervene", async () => {
    const decisions = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* RuntimeSafetyGate;
        const out: Array<"Continue" | "Stop"> = [];
        for (let i = 0; i < 4; i += 1) {
          out.push(
            yield* gate.admitActivity(
              EXEC,
              { _tag: "ProviderTurn", fingerprint: `turn-${i}` },
              {
                retryCount: 0,
                chainDepth: 0,
                durableProgress: i > 0,
                mutatingProgress: false,
              },
            ),
          );
          out.push(
            yield* gate.admitActivity(
              EXEC,
              { _tag: "ToolInvocation", fingerprint: "shell:pytest" },
              { chainDepth: 1 },
            ),
          );
          out.push(
            yield* gate.admitActivity(
              EXEC,
              { _tag: "ToolInvocation", fingerprint: `read:file-${i}` },
              { chainDepth: 1 },
            ),
          );
        }
        return out;
      }).pipe(Effect.provide(RuntimeSafetyGateLive())),
    );

    // 4th identical "shell:pytest" without any mutating edit must trip maxRepeatedFingerprints (3) -> Stop
    expect(decisions).toContain("Stop");
  });

  it("clears repeated fingerprints once a mutating edit succeeds, and still counts distinct read-only inspections toward D4 turn progress", async () => {
    const decisions = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* RuntimeSafetyGate;
        const out: Array<"Continue" | "Stop"> = [];
        // 15 distinct read-only turns should never trip D4 maxNoProgressTurns (12)
        for (let i = 0; i < 15; i += 1) {
          out.push(
            yield* gate.admitActivity(
              EXEC,
              { _tag: "ProviderTurn", fingerprint: `explore-turn-${i}` },
              {
                retryCount: 0,
                chainDepth: 0,
                durableProgress: i > 0,
                mutatingProgress: false,
              },
            ),
          );
          out.push(
            yield* gate.admitActivity(
              EXEC,
              { _tag: "ToolInvocation", fingerprint: `read:module-${i}` },
              { chainDepth: 1 },
            ),
          );
        }
        // Now run pytest 3 times, then perform a real mutating edit, then run pytest a 4th time -> all Continue
        for (let i = 0; i < 3; i += 1) {
          out.push(
            yield* gate.admitActivity(
              EXEC,
              { _tag: "ToolInvocation", fingerprint: "shell:pytest" },
              { chainDepth: 1 },
            ),
          );
        }
        out.push(
          yield* gate.admitActivity(
            EXEC,
            { _tag: "ProviderTurn", fingerprint: "after-real-edit" },
            {
              retryCount: 0,
              chainDepth: 0,
              durableProgress: true,
              mutatingProgress: true,
            },
          ),
        );
        out.push(
          yield* gate.admitActivity(
            EXEC,
            { _tag: "ToolInvocation", fingerprint: "shell:pytest" },
            { chainDepth: 1 },
          ),
        );
        return out;
      }).pipe(Effect.provide(RuntimeSafetyGateLive())),
    );

    expect(decisions.every((d) => d === "Continue")).toBe(true);
  });
});
