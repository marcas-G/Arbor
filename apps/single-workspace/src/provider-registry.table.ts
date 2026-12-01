import type { ProtocolAdapter } from "@arbor/ports";
import { providerOpenaiAdapter } from "@arbor/provider-openai";

/**
 * The static, closed production provider registry table.
 *
 * This is a Whitelisted data file: additions are one declaration line per
 * new production family. No logic, no discovery; Layer construction stays
 * inside the adapter families.
 */
export const PROVIDER_REGISTRY_TABLE: ReadonlyArray<ProtocolAdapter> = [
  providerOpenaiAdapter,
];
