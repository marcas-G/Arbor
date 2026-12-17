import type { ProviderAdmissionLane } from "@arbor/ports";

const DELEGATED_AGING_MS = 45_000;
const BACKGROUND_AGING_MS = 90_000;
const MAX_HIGH_PRIORITY_STREAK = 6;

const BASE_RANK: Record<ProviderAdmissionLane, number> = {
  probe: 0,
  interactive: 1,
  delegated: 2,
  background: 3,
};

export interface FairQueueEntry<T> {
  readonly id: T;
  readonly lane: ProviderAdmissionLane;
  readonly fairKey: string;
  readonly enqueuedAtMs: number;
}

interface InternalEntry<T> {
  readonly entry: FairQueueEntry<T>;
  readonly insertSeq: number;
}

export interface FairPriorityQueue<T> {
  readonly enqueue: (entry: FairQueueEntry<T>) => void;
  readonly dequeue: (nowMs: number) => FairQueueEntry<T> | undefined;
  readonly remove: (
    predicate: (entry: FairQueueEntry<T>) => boolean,
  ) => boolean;
  readonly size: () => number;
  readonly positionOf: (
    predicate: (entry: FairQueueEntry<T>) => boolean,
    nowMs: number,
  ) => number;
  readonly entries: () => ReadonlyArray<FairQueueEntry<T>>;
}

const effectiveRankOf = <T>(
  entry: FairQueueEntry<T>,
  nowMs: number,
): number => {
  const waitedMs = Math.max(0, nowMs - entry.enqueuedAtMs);
  if (entry.lane === "delegated" && waitedMs >= DELEGATED_AGING_MS) {
    return 1;
  }
  if (entry.lane === "background" && waitedMs >= BACKGROUND_AGING_MS) {
    return 2;
  }
  return BASE_RANK[entry.lane];
};

const usesFairRoundRobin = (rank: number): boolean => rank === 1 || rank === 2;

export const makeFairPriorityQueue = <T>(): FairPriorityQueue<T> => {
  const items: Array<InternalEntry<T>> = [];
  const lastServedByRankAndKey = new Map<string, number>();
  let nextInsertSeq = 0;
  let dispatchSeq = 0;
  let consecutiveInteractiveStreak = 0;

  const rankFairMapKey = (rank: number, fairKey: string): string =>
    `${rank}:${fairKey}`;

  const selectIndex = (
    list: ReadonlyArray<InternalEntry<T>>,
    nowMs: number,
    servedMap: ReadonlyMap<string, number>,
    streakCount: number,
  ): { readonly index: number; readonly rank: number } | undefined => {
    if (list.length === 0) return undefined;

    let minRank = Number.POSITIVE_INFINITY;
    let hasProbe = false;
    let minLowerRank = Number.POSITIVE_INFINITY;

    for (const item of list) {
      const rank = effectiveRankOf(item.entry, nowMs);
      if (rank === 0) hasProbe = true;
      if (rank < minRank) minRank = rank;
      if (rank >= 2 && rank < minLowerRank) minLowerRank = rank;
    }

    const chosenRank =
      !hasProbe &&
      minRank === 1 &&
      streakCount >= MAX_HIGH_PRIORITY_STREAK &&
      minLowerRank < Number.POSITIVE_INFINITY
        ? minLowerRank
        : minRank;

    if (!usesFairRoundRobin(chosenRank)) {
      let bestIndex = -1;
      for (let i = 0; i < list.length; i += 1) {
        const candidate = list[i];
        if (candidate === undefined) continue;
        if (effectiveRankOf(candidate.entry, nowMs) !== chosenRank) continue;
        if (bestIndex === -1) {
          bestIndex = i;
          continue;
        }
        const best = list[bestIndex];
        if (
          best !== undefined &&
          (candidate.entry.enqueuedAtMs < best.entry.enqueuedAtMs ||
            (candidate.entry.enqueuedAtMs === best.entry.enqueuedAtMs &&
              candidate.insertSeq < best.insertSeq))
        ) {
          bestIndex = i;
        }
      }
      return bestIndex === -1
        ? undefined
        : { index: bestIndex, rank: chosenRank };
    }

    // Pick earliest FIFO item per fairKey within chosenRank, then choose
    // the fairKey with the lowest lastServedSeq (tie-breaking by earliest enqueuedAtMs).
    const headByFairKey = new Map<string, number>();
    for (let i = 0; i < list.length; i += 1) {
      const candidate = list[i];
      if (candidate === undefined) continue;
      if (effectiveRankOf(candidate.entry, nowMs) !== chosenRank) continue;
      const existingIdx = headByFairKey.get(candidate.entry.fairKey);
      if (existingIdx === undefined) {
        headByFairKey.set(candidate.entry.fairKey, i);
        continue;
      }
      const existing = list[existingIdx];
      if (
        existing !== undefined &&
        (candidate.entry.enqueuedAtMs < existing.entry.enqueuedAtMs ||
          (candidate.entry.enqueuedAtMs === existing.entry.enqueuedAtMs &&
            candidate.insertSeq < existing.insertSeq))
      ) {
        headByFairKey.set(candidate.entry.fairKey, i);
      }
    }

    let bestIndex = -1;
    let bestServed = Number.POSITIVE_INFINITY;
    for (const idx of headByFairKey.values()) {
      const candidate = list[idx];
      if (candidate === undefined) continue;
      const served =
        servedMap.get(rankFairMapKey(chosenRank, candidate.entry.fairKey)) ??
        -1;
      if (bestIndex === -1) {
        bestIndex = idx;
        bestServed = served;
        continue;
      }
      const best = list[bestIndex];
      if (
        best !== undefined &&
        (served < bestServed ||
          (served === bestServed &&
            (candidate.entry.enqueuedAtMs < best.entry.enqueuedAtMs ||
              (candidate.entry.enqueuedAtMs === best.entry.enqueuedAtMs &&
                candidate.insertSeq < best.insertSeq))))
      ) {
        bestIndex = idx;
        bestServed = served;
      }
    }

    return bestIndex === -1
      ? undefined
      : { index: bestIndex, rank: chosenRank };
  };

  return {
    enqueue: (entry) => {
      nextInsertSeq += 1;
      items.push({ entry, insertSeq: nextInsertSeq });
    },
    dequeue: (nowMs) => {
      const picked = selectIndex(
        items,
        nowMs,
        lastServedByRankAndKey,
        consecutiveInteractiveStreak,
      );
      if (picked === undefined) return undefined;
      const [removed] = items.splice(picked.index, 1);
      if (removed === undefined) return undefined;

      dispatchSeq += 1;
      if (usesFairRoundRobin(picked.rank)) {
        lastServedByRankAndKey.set(
          rankFairMapKey(picked.rank, removed.entry.fairKey),
          dispatchSeq,
        );
      }

      const hasLowerWaiting = items.some(
        (item) => effectiveRankOf(item.entry, nowMs) >= 2,
      );
      if (picked.rank === 1 && hasLowerWaiting) {
        consecutiveInteractiveStreak += 1;
      } else {
        consecutiveInteractiveStreak = 0;
      }

      if (items.length === 0) {
        lastServedByRankAndKey.clear();
        consecutiveInteractiveStreak = 0;
      }

      return removed.entry;
    },
    remove: (predicate) => {
      const idx = items.findIndex((item) => predicate(item.entry));
      if (idx === -1) return false;
      items.splice(idx, 1);
      if (items.length === 0) {
        lastServedByRankAndKey.clear();
        consecutiveInteractiveStreak = 0;
      }
      return true;
    },
    size: () => items.length,
    positionOf: (predicate, nowMs) => {
      const simulated = [...items];
      const simulatedServed = new Map(lastServedByRankAndKey);
      let simulatedStreak = consecutiveInteractiveStreak;
      let simulatedDispatchSeq = dispatchSeq;
      let position = 0;

      while (simulated.length > 0) {
        const picked = selectIndex(
          simulated,
          nowMs,
          simulatedServed,
          simulatedStreak,
        );
        if (picked === undefined) break;
        const [removed] = simulated.splice(picked.index, 1);
        if (removed === undefined) break;
        position += 1;
        if (predicate(removed.entry)) {
          return position;
        }
        simulatedDispatchSeq += 1;
        if (usesFairRoundRobin(picked.rank)) {
          simulatedServed.set(
            rankFairMapKey(picked.rank, removed.entry.fairKey),
            simulatedDispatchSeq,
          );
        }
        const hasLower = simulated.some(
          (item) => effectiveRankOf(item.entry, nowMs) >= 2,
        );
        if (picked.rank === 1 && hasLower) {
          simulatedStreak += 1;
        } else {
          simulatedStreak = 0;
        }
      }

      return 0;
    },
    entries: () => items.map((item) => item.entry),
  };
};
