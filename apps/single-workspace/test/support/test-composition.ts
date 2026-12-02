import { dirname } from "node:path";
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
import { buildRuntimeLayerWithTestDoubles } from "../../src/runtime/runtime-layer-factory.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../src/settings/project-resource-profiles.js";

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
  const { providerTurns, providerFailures, ...rawProductionConfig } = config;
  const productionConfig: SingleWorkspaceConfig =
    rawProductionConfig.projectResourceProfiles !== undefined ||
    rawProductionConfig.databaseFile === undefined ||
    rawProductionConfig.databaseFile === ":memory:"
      ? rawProductionConfig
      : {
          ...rawProductionConfig,
          projectResourceProfiles: makeProjectResourceProfilePort(
            projectResourceProfilesFromEnvironment({
              ARBOR_PROJECT_ROOT: dirname(rawProductionConfig.databaseFile),
              ARBOR_PROJECT_PROFILE_VERSION: "1",
            }),
          ),
        };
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
