import {
  isLoopbackHost,
  isSafeServiceEndpoint,
  type V1ProviderProtocolFamily,
} from "./provider-adapters-v1.js";
import type { ArborProviderSecretConfig } from "./provider-config.js";

export interface EnvDefaultDeployment {
  readonly deploymentId: string;
  readonly protocolFamily: V1ProviderProtocolFamily;
  readonly modelRef: string;
  readonly endpoint: string;
  readonly wireModelName: string;
  readonly secret?: ArborProviderSecretConfig;
}

export const resolveEnvDefaultDeployment = ():
  | EnvDefaultDeployment
  | undefined => {
  const envUrl = process.env.ARBOR_MODEL_BASE_URL?.trim();
  const envModel = process.env.ARBOR_MODEL_NAME?.trim();
  const envKeyVar =
    process.env.ARBOR_MODEL_API_KEY_VAR ?? "ARBOR_MODEL_API_KEY";
  const envKey = process.env[envKeyVar]?.trim();
  if (!envUrl || !envModel || !isSafeServiceEndpoint(envUrl)) {
    return undefined;
  }
  let loopback = false;
  try {
    loopback = isLoopbackHost(new URL(envUrl).hostname);
  } catch {
    loopback = false;
  }
  if (!envKey && !loopback) {
    return undefined;
  }
  return {
    deploymentId: "env-default",
    protocolFamily: "openai-responses",
    modelRef: "model-openai-responses",
    endpoint: envUrl.replace(/\/+$/u, ""),
    wireModelName: envModel,
    ...(envKey ? { secret: { kind: "env", ref: envKeyVar } } : {}),
  };
};
