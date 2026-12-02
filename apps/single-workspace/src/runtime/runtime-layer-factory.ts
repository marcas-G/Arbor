import type { Layer } from "effect";
import {
  composeSingleWorkspaceLayerWithOptions,
  type RuntimeLayerInjectionOptions,
  type SingleWorkspaceConfig,
  type SingleWorkspaceServices,
} from "../composition.js";

export type { RuntimeLayerInjectionOptions };

/** Internal test-only composition adapter. Production callers use
 * `buildSingleWorkspaceLayer` from `composition.ts`. */
export const buildRuntimeLayerWithTestDoubles = (
  config: SingleWorkspaceConfig,
  options: RuntimeLayerInjectionOptions = {},
): Layer.Layer<SingleWorkspaceServices> =>
  composeSingleWorkspaceLayerWithOptions(config, options);
