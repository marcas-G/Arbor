import { useQuery } from "@tanstack/react-query";
import {
  fetchProjectDirectory,
  type ProjectDirectoryEntry,
} from "../api/transport.js";
import { useSession } from "../session/SessionContext.js";

export function useShellProjectDirectory(projectId: string | null): {
  readonly projects: ReadonlyArray<ProjectDirectoryEntry>;
  readonly currentProject: ProjectDirectoryEntry | undefined;
  readonly projectUnavailable: boolean;
} {
  const session = useSession();
  const directory = useQuery({
    queryKey: ["project-directory"],
    staleTime: 30_000,
    queryFn: () =>
      fetchProjectDirectory({
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.token !== null,
  });
  const projects =
    directory.data?.ok === true && Array.isArray(directory.data.dto?.projects)
      ? directory.data.dto.projects
      : [];
  const currentProject =
    projectId !== null
      ? projects.find((project) => project.projectId === projectId)
      : undefined;
  const projectUnavailable =
    session.unauthenticatedProblem !== null ||
    (projectId !== null &&
      directory.data !== undefined &&
      (directory.data.ok !== true || currentProject === undefined)) ||
    (directory.isError && directory.data === undefined);

  return {
    projects,
    currentProject,
    projectUnavailable,
  };
}
