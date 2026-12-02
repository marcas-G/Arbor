import { productionSingleWorkspaceConfig } from "../../../apps/single-workspace/dist/main.js";
import { buildRuntimeLayerWithTestDoubles } from "../../../apps/single-workspace/dist/runtime/runtime-layer-factory.js";
import { TrustedLocalProcessPortLive } from "../../../packages/testkit/dist/index.js";

/** Functional-test-only daemon composition. Production `main()` and its config
 * type cannot enable the TrustedLocal process adapter. */
export const functionalTestMain = (overrides = {}, options = {}) => {
  const allowTrustedLocal = options.allowTrustedLocalProcessExecution === true;
  return buildRuntimeLayerWithTestDoubles(
    productionSingleWorkspaceConfig(overrides),
    allowTrustedLocal
      ? {
          trustedLocalProcessLayer: TrustedLocalProcessPortLive,
          allowTrustedLocalForFunctionalTests: true,
        }
      : {},
  );
};
