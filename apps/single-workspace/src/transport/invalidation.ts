import { VIEW_IDS, type ViewId } from "@arbor/domain";

/**
 * P13 TR-W1 (`05` §3): the server-push invalidation channel. Frames carry a
 * staleness hint only — view id + watermark (+ optional project/workspace scope).
 * NO DTO payload, NO domain event body, NO view semantics (P12 `10` §1 boundary
 * unchanged).
 */

export interface InvalidationScope {
  readonly projectId?: string | undefined;
  readonly workspaceId?: string | undefined;
}

export interface InvalidationFrame {
  readonly kind: "invalidate";
  readonly view: ViewId;
  readonly watermark: number;
  readonly projectId?: string;
  readonly workspaceId?: string;
}

export type FrameSink = (frame: InvalidationFrame) => void;

export interface InvalidationFanout {
  /** Register a sink (with optional scope filter); returns its unsubscribe. */
  readonly subscribe: (
    sink: FrameSink,
    filter?: InvalidationScope,
  ) => () => void;
  /** Broadcast one frame per frozen ViewId at the given watermark. */
  readonly publishWatermark: (
    watermark: number,
    scope?: InvalidationScope,
  ) => void;
  readonly subscriberCount: () => number;
}

const matchesScope = (
  frame: InvalidationFrame,
  filter: InvalidationScope | undefined,
): boolean => {
  if (filter === undefined) return true;
  if (
    filter.projectId !== undefined &&
    frame.projectId !== undefined &&
    frame.projectId !== filter.projectId
  ) {
    return false;
  }
  if (
    filter.workspaceId !== undefined &&
    frame.workspaceId !== undefined &&
    frame.workspaceId !== filter.workspaceId
  ) {
    return false;
  }
  return true;
};

export const makeInvalidationFanout = (
  views: ReadonlyArray<ViewId> = VIEW_IDS,
): InvalidationFanout => {
  const sinks = new Map<FrameSink, InvalidationScope | undefined>();
  return {
    subscribe: (sink, filter) => {
      sinks.set(sink, filter);
      return () => {
        sinks.delete(sink);
      };
    },
    publishWatermark: (watermark, scope) => {
      for (const view of views) {
        const frame: InvalidationFrame = {
          kind: "invalidate",
          view,
          watermark,
          ...(scope?.projectId !== undefined
            ? { projectId: scope.projectId }
            : {}),
          ...(scope?.workspaceId !== undefined
            ? { workspaceId: scope.workspaceId }
            : {}),
        };
        for (const [sink, filter] of sinks) {
          if (matchesScope(frame, filter)) {
            sink(frame);
          }
        }
      }
    },
    subscriberCount: () => sinks.size,
  };
};

/** The watermark source: the domain-event journal tail. Read-only, derived
 * (health-plane precedent, P12 `04` §4); never an authority input. */
export const JOURNAL_WATERMARK_SQL =
  "SELECT COALESCE(MAX(sequence), 0) AS watermark FROM domain_events" as const;

export const JOURNAL_WATERMARK_WITH_SCOPE_SQL =
  "SELECT COALESCE(MAX(sequence), 0) AS watermark, (SELECT project_id FROM domain_events ORDER BY sequence DESC LIMIT 1) AS project_id FROM domain_events" as const;
