/**
 * In-memory transport-to-gate signal for host configuration required responses
 * (`503 model/configuration-required` and `403 local-configuration-required`).
 * Holds zero domain state and touches zero web storage.
 */

export type ConfigurationRequiredReason =
  | "model/configuration-required"
  | "local-configuration-required";

type Listener = (reason: ConfigurationRequiredReason) => void;

const listeners = new Set<Listener>();

export const detectConfigurationRequiredReason = (
  status: number | undefined,
  parsed: unknown,
): ConfigurationRequiredReason | null => {
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const problem =
    typeof record.problem === "object" && record.problem !== null
      ? (record.problem as Record<string, unknown>)
      : null;
  const code =
    typeof record.code === "string"
      ? record.code
      : typeof problem?.code === "string"
        ? problem.code
        : null;

  if (code === "model/configuration-required") {
    return "model/configuration-required";
  }
  if (
    code === "local-configuration-required" ||
    code === "model-setup/local-configuration-required"
  ) {
    return "local-configuration-required";
  }
  if (
    status === 503 &&
    record.ok === false &&
    code === "model/configuration-required"
  ) {
    return "model/configuration-required";
  }
  return null;
};

export const notifyConfigurationRequired = (
  reason: ConfigurationRequiredReason,
): void => {
  for (const listener of listeners) {
    listener(reason);
  }
};

export const subscribeConfigurationRequired = (
  listener: Listener,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
