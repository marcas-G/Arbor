/**
 * In-memory transport-to-UI signals for host model configuration status and
 * on-demand setup dialog requests (`503 model/configuration-required` and
 * `403 local-configuration-required`).
 * Holds zero domain state and touches zero web storage.
 */

export type ConfigurationRequiredReason =
  | "model/configuration-required"
  | "local-configuration-required";

export type ModelSetupOpenReason = ConfigurationRequiredReason | "manual";

export type HostModelConfigStatus =
  | "unknown"
  | "ready"
  | "unconfigured"
  | "unavailable";

type OpenDialogListener = (reason: ModelSetupOpenReason) => void;
type StatusListener = (
  status: HostModelConfigStatus,
  reason: ConfigurationRequiredReason | null,
) => void;
type ConfiguredListener = () => void;

const openDialogListeners = new Set<OpenDialogListener>();
const statusListeners = new Set<StatusListener>();
const configuredListeners = new Set<ConfiguredListener>();

let currentStatus: HostModelConfigStatus = "unknown";
let currentReason: ConfigurationRequiredReason | null = null;
let bootModelName: string | null = null;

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

const dispatchAsync = (fn: () => void): void => {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(fn);
  } else {
    void Promise.resolve().then(fn);
  }
};

/** Passive status update from background reads — never opens a blocking gate. */
export const recordModelConfigStatus = (
  status: HostModelConfigStatus,
  reason: ConfigurationRequiredReason | null = null,
): void => {
  currentStatus = status;
  currentReason = reason;
  const snapshot = [...statusListeners];
  if (snapshot.length === 0) return;
  dispatchAsync(() => {
    for (const listener of snapshot) {
      listener(status, reason);
    }
  });
};

export const readModelConfigStatus = (): HostModelConfigStatus => currentStatus;

export const readModelConfigReason = (): ConfigurationRequiredReason | null =>
  currentReason;

export const subscribeModelConfigStatus = (
  listener: StatusListener,
): (() => void) => {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
};

/** Explicit request to open the in-page Model Setup Dialog. */
export const requestModelSetupDialog = (
  reason: ModelSetupOpenReason = "manual",
): void => {
  for (const listener of openDialogListeners) {
    listener(reason);
  }
};

export const notifyConfigurationRequired = (
  reason: ConfigurationRequiredReason,
): void => {
  recordModelConfigStatus("unconfigured", reason);
  requestModelSetupDialog(reason);
};

export const subscribeConfigurationRequired = (
  listener: OpenDialogListener,
): (() => void) => {
  openDialogListeners.add(listener);
  return () => {
    openDialogListeners.delete(listener);
  };
};

export const notifyModelConfigured = (): void => {
  recordModelConfigStatus("ready", null);
  const snapshot = [...configuredListeners];
  if (snapshot.length === 0) return;
  dispatchAsync(() => {
    for (const listener of snapshot) {
      listener();
    }
  });
};

export const subscribeModelConfigured = (
  listener: ConfiguredListener,
): (() => void) => {
  configuredListeners.add(listener);
  return () => {
    configuredListeners.delete(listener);
  };
};

export const recordBootModelName = (model: string | null): void => {
  const trimmed = model?.trim() ?? "";
  bootModelName = trimmed === "" ? null : trimmed;
};

export const readBootModelName = (): string | null => bootModelName;

export const resetModelConfigurationEvents = (): void => {
  currentStatus = "unknown";
  currentReason = null;
  bootModelName = null;
};
