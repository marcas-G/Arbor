import type {
  CanonicalProviderEvent,
  ProviderFailureKind,
  TrustedLocalProcessPort,
} from "@arbor/ports";
import type { Layer } from "effect";
import {
  FakeProviderLive,
  TrustedLocalProcessPortLive,
} from "../../../../packages/testkit/src/index.js";
import type { SingleWorkspaceConfig } from "../../src/composition.js";
import { buildRuntimeLayerWithTestDoubles } from "../../src/runtime-layer-factory.js";

export interface TestSingleWorkspaceConfig extends SingleWorkspaceConfig {
  readonly providerTurns?: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>>;
  readonly providerFailures?: ReadonlyArray<ProviderFailureKind>;
}

export const buildTestSingleWorkspaceLayer = (
  config: TestSingleWorkspaceConfig,
  options?: {
    readonly trustedLocalProcessLayer?: Layer.Layer<TrustedLocalProcessPort>;
    readonly allowTrustedLocalForFunctionalTests?: boolean;
  },
) => {
  const { providerTurns, providerFailures, ...productionConfig } = config;
  const hasScript =
    providerTurns !== undefined || providerFailures !== undefined;
  return buildRuntimeLayerWithTestDoubles(productionConfig, {
    ...(hasScript
      ? {
          providerLayer: FakeProviderLive({
            ...(providerTurns !== undefined ? { turns: providerTurns } : {}),
            ...(providerFailures !== undefined
              ? { failures: providerFailures }
              : {}),
          }),
        }
      : {}),
    ...options,
  });
};

export const buildTrustedLocalTestSingleWorkspaceLayer = (
  config: TestSingleWorkspaceConfig,
  allowTrustedLocalForFunctionalTests = false,
) =>
  buildTestSingleWorkspaceLayer(
    config,
    allowTrustedLocalForFunctionalTests
      ? {
          trustedLocalProcessLayer: TrustedLocalProcessPortLive,
          allowTrustedLocalForFunctionalTests: true,
        }
      : undefined,
  );
