import type { WorkspaceId } from "@arbor/domain";
import { Context, type Effect } from "effect";

export type ProjectInstructionSourceKind =
  | "AgentsMd"
  | "ClaudeMd"
  | "MemoryMd"
  | "ScopedRule";

export interface ProjectInstructionDocument {
  readonly identity: string;
  readonly relativePath: string;
  readonly sourceKind: ProjectInstructionSourceKind;
  readonly paths?: ReadonlyArray<string>;
  readonly content: string;
  readonly sha256: string;
  readonly truncated: boolean;
}

export interface SubagentRoleProfile {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly sourcePath: string;
  readonly sha256: string;
}

export interface ProjectInstructionError {
  readonly _tag: "ProjectInstructionError";
  readonly cause: unknown;
}

export interface ProjectInstructionLoaderService {
  readonly loadForWorkspace: (input: {
    readonly workspaceId: WorkspaceId;
    readonly activePaths?: ReadonlyArray<string>;
  }) => Effect.Effect<
    ReadonlyArray<ProjectInstructionDocument>,
    ProjectInstructionError
  >;
  readonly loadSubagentProfiles: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    ReadonlyArray<SubagentRoleProfile>,
    ProjectInstructionError
  >;
}

export class ProjectInstructionLoader extends Context.Service<
  ProjectInstructionLoader,
  ProjectInstructionLoaderService
>()("arbor/ProjectInstructionLoader") {}
