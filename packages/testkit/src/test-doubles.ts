import { FenceStopCheck } from "@arbor/application";
import type { WorkspaceId } from "@arbor/domain";
import {
  Clock,
  IdGenerator,
  ReconciliationSource,
  RunnableWorkSource,
  RuntimeClock,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";

export const RuntimeClockTest = (
  epochMillis: () => number,
  monotonicMillis: () => number = epochMillis,
): Layer.Layer<RuntimeClock> =>
  Layer.succeed(RuntimeClock, { epochMillis, monotonicMillis });

export const ClockTest = (iso: string): Layer.Layer<Clock> =>
  Layer.succeed(Clock, { now: () => Effect.succeed(iso) });

export const IdGeneratorTest = (value: string): Layer.Layer<IdGenerator> =>
  Layer.succeed(IdGenerator, {
    generate: <T>(_kind: string) => Effect.succeed(value as unknown as T),
  });

export const FenceStopCheckInertLive: Layer.Layer<FenceStopCheck> =
  Layer.succeed(FenceStopCheck, {
    check: () => Effect.succeed("Pass"),
  });

export const RunnableWorkSourceStubLive: Layer.Layer<RunnableWorkSource> =
  Layer.succeed(RunnableWorkSource, {
    classify: (_workspaceId: WorkspaceId) =>
      Effect.succeed({ current: Option.none(), runnable: [] }),
  });

export const ReconciliationSourceStubLive: Layer.Layer<ReconciliationSource> =
  Layer.succeed(ReconciliationSource, {
    pending: () => Effect.succeed([]),
  });
