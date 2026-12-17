import type {
  ProviderFailure,
  ProviderPortEvent,
  ProviderRunInput,
} from "@arbor/ports";
import {
  Clock,
  IdGenerator,
  ProviderAdmission,
  ProviderPort,
  ProviderRuntime,
  type ProviderRuntimeService,
  ProviderTurnStore,
  RuntimeClock,
  SecretStorePort,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeAdaptiveProviderAdmission,
  ProviderRuntimeLive,
} from "../src/index.js";

type RunInput = Parameters<ProviderRuntimeService["runTurn"]>[0];

const executionId =
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1" as RunInput["executionId"];
const sessionId =
  "ses_018f2b3c-4d5e-7abc-8def-0123456789a2" as RunInput["sessionId"];

const makeTurnId = (n: number): RunInput["providerTurnId"] =>
  `ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a1_${n}` as RunInput["providerTurnId"];

const makeRecordedStore = () => {
  const startedAttempts: Array<{
    readonly providerTurnId: string;
    readonly attemptNo: number;
  }> = [];
  const manifests = new Map<
    string,
    {
      readonly manifestId: string;
      readonly manifestJson: string;
      readonly portableRequestJson: string;
    }
  >();

  const layer = Layer.succeed(ProviderTurnStore, {
    startTurnWithManifest: (record, manifestJson, portableRequestJson) =>
      Effect.sync(() => {
        manifests.set(String(record.providerTurnId), {
          manifestId: record.manifestId,
          manifestJson,
          portableRequestJson,
        });
        return {
          providerTurnId: record.providerTurnId,
          manifestId: record.manifestId,
        };
      }),
    findManifestByTurn: (turnId) =>
      Effect.succeed(manifests.get(String(turnId)) ?? null),
    findNativeCompactionsBySessionEpoch: () => Effect.succeed([]),
    startAttempt: (turnId, attemptNo) =>
      Effect.sync(() => {
        startedAttempts.push({
          providerTurnId: String(turnId),
          attemptNo,
        });
      }),
    updateAttemptObservation: () => Effect.void,
    settleAttempt: () => Effect.void,
    settleSuccessAtomically: () => Effect.void,
    findSettledResult: () => Effect.succeed({ _tag: "NotFound" as const }),
    adoptSettledSuccessEvidence: () => Effect.void,
    startTurn: () => Effect.void,
    recordAttempt: () => Effect.void,
    settleTurn: () => Effect.void,
    findUnsettledByProject: () => Effect.succeed([]),
    findUnsettledByTurn: () => Effect.succeed(null),
    recordRecoveryDecision: () => Effect.void,
    failTurn: () => Effect.void,
    listUsageByProject: () => Effect.succeed([]),
  });

  return { startedAttempts, layer };
};

const makeRealTimeBaseInfra = () => {
  const start = Date.now();
  return Layer.mergeAll(
    Layer.succeed(TransactionPort, {
      transact: (body) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "test" },
        }),
    }),
    Layer.succeed(Clock, {
      now: () => Effect.succeed(new Date().toISOString()),
    }),
    Layer.succeed(RuntimeClock, {
      epochMillis: () => Date.now(),
      monotonicMillis: () => Date.now() - start,
    }),
    Layer.succeed(IdGenerator, {
      generate: (prefix) =>
        Effect.succeed(
          `${prefix}_018f2b3c-4d5e-7abc-8def-${Math.floor(Math.random() * 1e12)
            .toString(16)
            .padStart(12, "0")}` as never,
        ),
    }),
    Layer.succeed(SecretStorePort, {
      resolve: () => Effect.die("unused"),
    }),
  );
};

const makeRunInput = (
  turnNo: number,
  options: {
    readonly lane?: "probe" | "interactive" | "delegated" | "background";
    readonly fairKey?: string;
    readonly cancellationSignal?: AbortSignal;
    readonly turnTimeoutMs?: number;
  } = {},
): ProviderRunInput => {
  const providerTurnId = makeTurnId(turnNo);
  return {
    providerTurnId,
    executionId,
    sessionId,
    contextEpoch: 0 as RunInput["contextEpoch"],
    modelRef: "qwen3.8-flash-next",
    outputContractRef: "tool-invocation-v1",
    manifestJson: JSON.stringify({
      providerTurnId,
      executionId,
      sessionId,
      contextEpoch: 0,
      modelRef: "qwen3.8-flash-next",
      outputContractRef: "tool-invocation-v1",
      compiledRequestHash: `hash-test-${turnNo}`,
    }),
    request: {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "qwen3.8-flash-next",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: `turn ${turnNo}` }],
      toolDefinitions: [],
      outputContractRef: "tool-invocation-v1",
      budget: { maxOutputTokens: 128 },
      cacheHints: [],
    },
    admissionHint: {
      deploymentKey: "dep-local-18011",
      isLocalEndpoint: true,
      lane: options.lane ?? "delegated",
      fairKey: options.fairKey ?? `ws-${turnNo}`,
    },
    ...(options.cancellationSignal === undefined
      ? {}
      : { cancellationSignal: options.cancellationSignal }),
    ...(options.turnTimeoutMs === undefined
      ? {}
      : {
          executionPolicyOverrides: {
            turnTimeoutMs: options.turnTimeoutMs,
            retryBackoffMs: 15,
            maxAttempts: 4,
          },
        }),
  };
};

describe("ProviderRuntimeLive + ProviderAdmission integration", () => {
  it("converges a 1-slot local endpoint under 6 concurrent turns without retry-budget exhaustion", async () => {
    const store = makeRecordedStore();
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 2,
      remoteInitialLimit: 4,
    });
    let activeOnServer = 0;

    const providerLayer = Layer.succeed(ProviderPort, {
      runTurn: ({ context }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            activeOnServer += 1;
            const overload = activeOnServer > 1;
            if (overload) {
              activeOnServer -= 1;
              return Stream.concat(
                Stream.succeed<ProviderPortEvent>({
                  _tag: "Observation",
                  delta: { externalEffectPossible: false },
                }),
                Stream.fail<ProviderFailure>({
                  _tag: "ProviderFailure",
                  kind: "RateLimited",
                  taxonomyVersion: "phase1-v2",
                  safeDiagnostic: "http-429-single-slot-local-server",
                  retryAfterMs: 30,
                }),
              );
            }
            yield* Effect.sleep(25);
            activeOnServer -= 1;
            const events: ReadonlyArray<ProviderPortEvent> = [
              { _tag: "Observation", delta: { responseStarted: true } },
              {
                _tag: "Canonical",
                event: {
                  _tag: "TurnStarted",
                  providerTurnId: context.providerTurnId,
                  attemptNo: context.attemptNo,
                  modelRef: "qwen3.8-flash-next",
                },
              },
              {
                _tag: "Canonical",
                event: { _tag: "TextDelta", text: "ok" },
              },
              {
                _tag: "Canonical",
                event: { _tag: "TurnCompleted", finishReason: "Stop" },
              },
            ];
            return Stream.fromIterable(events);
          }),
        ),
    });

    const runtimeLayer = ProviderRuntimeLive({
      admission: {
        deploymentKey: "dep-local-18011",
        isLocalEndpoint: true,
      },
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          providerLayer,
          store.layer,
          makeRealTimeBaseInfra(),
          Layer.succeed(ProviderAdmission, admission),
        ),
      ),
    );

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ProviderRuntime;
        return yield* Effect.all(
          [0, 1, 2, 3, 4, 5].map((i) =>
            runtime.runTurn(
              makeRunInput(i, {
                fairKey: `ws-${i % 3}`,
                turnTimeoutMs: 5_000,
              }),
            ),
          ),
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(results).toHaveLength(6);
    const snap = admission.inspect("dep-local-18011");
    expect(snap.limit).toBe(1);
    expect(snap.inFlight).toBe(0);
    expect(snap.queueDepth).toBe(0);
    expect(snap.lastHealthyAtMs).not.toBeNull();
  });

  it("commits zero provider_attempts rows when a queued turn is cancelled before acquiring a slot", async () => {
    const store = makeRecordedStore();
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
    });
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });

    const providerLayer = Layer.succeed(ProviderPort, {
      runTurn: ({ context }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Effect.promise(() => firstTurnGate);
            const events: ReadonlyArray<ProviderPortEvent> = [
              { _tag: "Observation", delta: { responseStarted: true } },
              {
                _tag: "Canonical",
                event: {
                  _tag: "TurnStarted",
                  providerTurnId: context.providerTurnId,
                  attemptNo: context.attemptNo,
                  modelRef: "qwen3.8-flash-next",
                },
              },
              {
                _tag: "Canonical",
                event: { _tag: "TextDelta", text: "done" },
              },
              {
                _tag: "Canonical",
                event: { _tag: "TurnCompleted", finishReason: "Stop" },
              },
            ];
            return Stream.fromIterable(events);
          }),
        ),
    });

    const runtimeLayer = ProviderRuntimeLive({
      admission: {
        deploymentKey: "dep-local-18011",
        isLocalEndpoint: true,
      },
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          providerLayer,
          store.layer,
          makeRealTimeBaseInfra(),
          Layer.succeed(ProviderAdmission, admission),
        ),
      ),
    );

    const abortSecond = new AbortController();
    const { exitSecond } = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ProviderRuntime;
        const p1 = Effect.runPromise(runtime.runTurn(makeRunInput(1)));
        yield* Effect.sleep(25);
        const p2 = Effect.runPromiseExit(
          runtime.runTurn(
            makeRunInput(2, { cancellationSignal: abortSecond.signal }),
          ),
        );
        yield* Effect.sleep(25);
        expect(admission.inspect("dep-local-18011").queueDepth).toBe(1);
        abortSecond.abort();
        const secondResult = yield* Effect.promise(() => p2);
        expect(admission.inspect("dep-local-18011").queueDepth).toBe(0);
        releaseFirstTurn();
        yield* Effect.promise(() => p1);
        return { exitSecond: secondResult };
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(exitSecond._tag).toBe("Failure");
    expect(
      store.startedAttempts.filter(
        (a) => a.providerTurnId === String(makeTurnId(2)),
      ),
    ).toHaveLength(0);
    expect(
      store.startedAttempts.filter(
        (a) => a.providerTurnId === String(makeTurnId(1)),
      ),
    ).toHaveLength(1);
    expect(admission.inspect("dep-local-18011").inFlight).toBe(0);
  });

  it("extends turnDeadlineAtMs by healthy queue wait so queued turns do not falsely hit TurnDeadline", async () => {
    const store = makeRecordedStore();
    const admission = makeAdaptiveProviderAdmission({
      localInitialLimit: 1,
    });

    const providerLayer = Layer.succeed(ProviderPort, {
      runTurn: ({ context }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const isFirst = String(context.providerTurnId).endsWith("_10");
            yield* Effect.sleep(isFirst ? 110 : 80);
            const events: ReadonlyArray<ProviderPortEvent> = [
              { _tag: "Observation", delta: { responseStarted: true } },
              {
                _tag: "Canonical",
                event: {
                  _tag: "TurnStarted",
                  providerTurnId: context.providerTurnId,
                  attemptNo: context.attemptNo,
                  modelRef: "qwen3.8-flash-next",
                },
              },
              {
                _tag: "Canonical",
                event: { _tag: "TextDelta", text: "ok" },
              },
              {
                _tag: "Canonical",
                event: { _tag: "TurnCompleted", finishReason: "Stop" },
              },
            ];
            return Stream.fromIterable(events);
          }),
        ),
    });

    const runtimeLayer = ProviderRuntimeLive({
      admission: {
        deploymentKey: "dep-local-18011",
        isLocalEndpoint: true,
      },
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          providerLayer,
          store.layer,
          makeRealTimeBaseInfra(),
          Layer.succeed(ProviderAdmission, admission),
        ),
      ),
    );

    // turnTimeoutMs is 150ms, Turn 10 holds slot ~110ms, Turn 11 waits ~110ms then runs ~80ms
    // Total wall time for Turn 11 is ~190ms > 150ms, yet it MUST succeed because queue wait is decoupled!
    const [r1, r2] = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ProviderRuntime;
        return yield* Effect.all(
          [
            runtime.runTurn(makeRunInput(10, { turnTimeoutMs: 180 })),
            Effect.sleep(10).pipe(
              Effect.flatMap(() =>
                runtime.runTurn(makeRunInput(11, { turnTimeoutMs: 150 })),
              ),
            ),
          ],
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(r1.events.length).toBeGreaterThan(0);
    expect(r2.events.length).toBeGreaterThan(0);
    expect(admission.inspect("dep-local-18011").inFlight).toBe(0);
  });
});
