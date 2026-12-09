import type { WorkspaceId } from "@arbor/domain";
import { Context, type Effect } from "effect";

export type BackgroundProcessStatus = "running" | "exited" | "stopped";

export interface BackgroundProcessEntrySnapshot {
  readonly processId: string;
  readonly workspaceId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: BackgroundProcessStatus;
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly outputTail: string;
}

export interface BackgroundProcessStartResult {
  readonly processId: string;
  readonly status: BackgroundProcessStatus;
  readonly exitCode: number | null;
  readonly outputTail: string;
  readonly unavailable?: boolean;
}

export interface BackgroundProcessPortService {
  readonly list: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<BackgroundProcessEntrySnapshot>>;
  readonly start: (input: {
    readonly workspaceId: WorkspaceId;
    readonly command: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
  }) => Effect.Effect<BackgroundProcessStartResult>;
  readonly inspect: (
    workspaceId: WorkspaceId,
    processId: string,
  ) => Effect.Effect<BackgroundProcessEntrySnapshot | undefined>;
  readonly stop: (
    workspaceId: WorkspaceId,
    processId: string,
  ) => Effect.Effect<BackgroundProcessEntrySnapshot | undefined>;
}

export class BackgroundProcessPort extends Context.Service<
  BackgroundProcessPort,
  BackgroundProcessPortService
>()("arbor/BackgroundProcessPort") {}
