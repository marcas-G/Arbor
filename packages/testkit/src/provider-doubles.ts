import { DEFAULT_MODEL_CATALOG } from "@arbor/model-context";
import type { ModelCatalog, ProtocolAdapter } from "@arbor/ports";
import {
  FakeProviderLive,
  type FakeProviderScript,
  providerFakeAdapter,
} from "@arbor/provider-fake";
import { providerTestechoAdapter } from "@arbor/provider-testecho";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";

export {
  FakeProviderLive,
  type FakeProviderScript,
  providerFakeAdapter,
  providerTestechoAdapter,
  TrustedLocalProcessPortLive,
};

export const TEST_PROVIDER_REGISTRY_TABLE: ReadonlyArray<ProtocolAdapter> = [
  providerFakeAdapter,
  providerTestechoAdapter,
];

export const TEST_MODEL_CATALOG: ModelCatalog = {
  defaultModelRef: "model-fake",
  entries: [
    {
      modelRef: "model-fake",
      adapterId: "provider-fake",
      capability: {
        modelRef: "model-fake",
        family: "fake",
        contextWindow: 8000,
        outputCeiling: 512,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      modelRef: "model-testecho",
      adapterId: "provider-testecho",
      capability: {
        modelRef: "model-testecho",
        family: "testecho",
        contextWindow: 2000,
        outputCeiling: 256,
        toolProtocol: "json",
        capabilities: ["text"],
      },
    },
    ...DEFAULT_MODEL_CATALOG.entries,
  ],
};
