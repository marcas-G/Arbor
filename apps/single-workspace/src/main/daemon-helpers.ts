import { parse, WorkspaceId } from "@arbor/domain";
import type { SingleWorkspaceConfig } from "../composition/config.js";
import type { ScheduledAutoBackupOptions } from "../maintenance/scheduled-auto-backup.js";
import type { WorkspacePreviewLifecycle } from "../transport/v1-runtime-preview-handlers.js";
import type {
  WorkspacePreviewBridgeRegistry,
  WorkspacePreviewGateway,
} from "../transport/workspace-preview-gateway.js";

export interface SchedulerQualificationEvent {
  readonly boundary:
    | "SchedulerTickEnter"
    | "WorkspaceScanComplete"
    | "ActiveCandidateSummary"
    | "ActiveExecutionSelected"
    | "PreDispatchLeaseCheck";
  readonly tickSequence: number;
  readonly workspaceId?: string;
  readonly workspaceIds?: ReadonlyArray<string>;
  readonly executionId?: string;
  readonly lease?: {
    readonly workerId: string;
    readonly workerIncarnationId: string;
    readonly generation: number;
    readonly expiresAt: string;
  };
  readonly dispatchable?: boolean;
  readonly candidate?: {
    readonly executionId: string;
    readonly workspaceId: string;
    readonly episodeType: string;
    readonly episodeRef?: string;
    readonly episodeRevision?: number;
    readonly executionStatus: string;
    readonly workId?: string;
    readonly workLifecycle?: string;
    readonly workRevision?: number;
    readonly currentWorkId?: string | null;
    readonly currentWorkMatchesEpisode?: boolean;
  };
  readonly selectionRejectionReason?: "NoActiveMainExecution";
}

export interface ProductionDaemonRunConfig
  extends Partial<SingleWorkspaceConfig> {
  readonly modelSetup?: import("../settings/model-setup.js").ModelSetup;
  /** The workspace whose scheduler/loop is evaluated each tick. Absent means
   * only the recovery/consumer daemons run. */
  readonly workspaceId?: WorkspaceId;
  readonly principalRef?: string;
  readonly tickIntervalMs?: number;
  /** Optional explicit config path (e.g., `--config` CLI flag or `ARBOR_CONFIG`). */
  readonly explicitConfigPath?: string;
  /** When set, the daemon serves the web transport same-origin. */
  readonly webTransport?: {
    readonly staticRoot?: string | undefined;
    readonly port?: number | undefined;
    readonly host?: string | undefined;
  };
  /** Optional process-local observer for the successful Web transport bind. */
  readonly onWebTransportListening?: (port: number) => void;
  /** Persisted directory trust registry (`DRP-1`). */
  readonly trustedProjectDirectories?: import("../settings/trusted-project-directories.js").TrustedProjectDirectories;
  /** Optional preview gateway + bridge lifecycle cleaned up on daemon exit. */
  readonly previewLifecycle?: WorkspacePreviewLifecycle;
  /** Mutable holder populated when daemon creates its previewLifecycle. */
  readonly previewBridgeRef?: {
    current: WorkspacePreviewBridgeRegistry | undefined;
  };
  /** Mutable holder populated with the previewGateway when daemon creates previewLifecycle. */
  readonly previewGatewayRef?: {
    current: WorkspacePreviewGateway | undefined;
  };
  /** Test-only scheduler trace; absent in ordinary production composition. */
  readonly schedulerQualificationProbe?: (
    event: SchedulerQualificationEvent,
  ) => void;
  /** Periodic online user-data auto-backup policy (`#86`). */
  readonly autoBackup?: ScheduledAutoBackupOptions;
}

export const reportStartupPhase = (
  probe: ((phase: string) => void) | undefined,
  phase: string,
): void => {
  try {
    probe?.(phase);
  } catch {
    // Test-only startup diagnostics are non-authoritative.
  }
};

export const isTransientSqliteLock = (cause: unknown): boolean => {
  let current: unknown = cause;
  for (let depth = 0; depth < 10; depth += 1) {
    if (
      typeof current === "object" &&
      current !== null &&
      "_tag" in current &&
      current._tag === "LockTimeoutError"
    ) {
      return true;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      !("cause" in current)
    ) {
      return false;
    }
    current = current.cause;
  }
  return false;
};

const isWorkspaceId = (value: string): boolean =>
  /^ws_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
    value,
  );

/** The default daemon re-discovers durable Open-work targets on every tick.
 * A configured workspace intentionally narrows scheduling authority to that
 * workspace; Parent Inbox rows are processed only by their owning/global
 * scheduler, never by a child-scoped daemon. */
export const schedulerWorkspaceTargets = (
  rows: ReadonlyArray<{ readonly workspace_id: string }>,
  configuredWorkspaceId?: WorkspaceId,
): ReadonlyArray<WorkspaceId> => {
  if (configuredWorkspaceId !== undefined) return [configuredWorkspaceId];
  return [...new Set(rows.map((row) => row.workspace_id))]
    .filter(isWorkspaceId)
    .map((id) => parse(WorkspaceId)(id));
};
