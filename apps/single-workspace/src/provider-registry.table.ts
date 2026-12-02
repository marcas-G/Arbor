import type { ProtocolAdapter } from "@arbor/ports";
import { providerAnthropicAdapter } from "@arbor/provider-anthropic";
import { providerGeminiAdapter } from "@arbor/provider-gemini";
import { providerOpenaiAdapter } from "@arbor/provider-openai";
import { providerOpenaiResponsesAdapter } from "@arbor/provider-openai-responses";

/**
 * The static, closed production provider registry table.
 *
 * This is a Whitelisted data file: additions are one declaration line per
 * new production family. No logic, no discovery; Layer construction stays
 * inside the adapter families.
 */
export const PROVIDER_REGISTRY_TABLE: ReadonlyArray<ProtocolAdapter> = [
  providerOpenaiAdapter,
  providerOpenaiResponsesAdapter,
  providerAnthropicAdapter,
  providerGeminiAdapter,
];
