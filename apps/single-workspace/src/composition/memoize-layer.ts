import { Layer } from "effect";

/**
 * Memoizes a composite Effect v4 `Layer` (`Layer.mergeAll`, `Layer.provide`,
 * `Layer.provideMerge`) inside the active `MemoMap`.
 *
 * In Effect v4, leaf constructors (`Layer.effect`, `Layer.sync`, `Layer.scoped`)
 * use `Layer.fromBuildMemo`, whereas combinators (`mergeAll`, `provide`,
 * `provideMerge`) use un-memoized `Layer.fromBuild`. Reusing an un-memoized
 * composite layer across a diamond DAG re-traverses its entire subgraph on
 * every edge, multiplying child `Scope` forks and `memoMapReuse` finalizers
 * exponentially across startup and teardown.
 *
 * Callers should only wrap layers whose runtime inputs are fixed within the
 * composition graph, since `MemoMap` keys by layer identity. Doing so preserves
 * `MemoMap` sharing, `Layer.fresh` isolation, and reference-counted `Scope`
 * finalization while reducing layer build/teardown from exponential to O(V + E).
 */
export const memoizeLayer = <ROut, E, RIn>(
  layer: Layer.Layer<ROut, E, RIn>,
): Layer.Layer<ROut, E, RIn> =>
  Layer.fromBuildMemo((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope),
  );

/** Shorthand for `memoizeLayer(Layer.provide(self, that))`. */
export const provideMemo = <ROut, E, RIn, ROut2, E2, RIn2>(
  self: Layer.Layer<ROut, E, RIn>,
  that: Layer.Layer<ROut2, E2, RIn2>,
): Layer.Layer<ROut, E | E2, RIn2 | Exclude<RIn, ROut2>> =>
  memoizeLayer(Layer.provide(self, that));
