import { composeSingleWorkspaceLayerWithOptions } from "../../../apps/single-workspace/dist/composition.js";
import { productionSingleWorkspaceConfig } from "../../../apps/single-workspace/dist/main.js";
import { TrustedLocalProcessPortLive } from "../../../packages/testkit/dist/index.js";

/** Functional-test-only daemon composition. Production `main()` and its config
 * type cannot enable the TrustedLocal process adapter. */
export const functionalTestMain = (overrides = {}, options = {}) => {
  const allowTrustedLocal = options.allowTrustedLocalProcessExecution === true;
  return composeSingleWorkspaceLayerWithOptions(
    productionSingleWorkspaceConfig(overrides),
    allowTrustedLocal
      ? {
          trustedLocalProcessLayer: TrustedLocalProcessPortLive,
          allowTrustedLocalForFunctionalTests: true,
        }
      : {},
  );
};
