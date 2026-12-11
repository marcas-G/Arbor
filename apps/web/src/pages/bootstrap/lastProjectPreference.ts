export const LAST_PROJECT_STORAGE_KEY = "arbor.last-project.v1";
export const PROJECT_SESSION_VISITED_KEY = "arbor.project-session-visited.v1";

export function readLastProjectId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(LAST_PROJECT_STORAGE_KEY);
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function hasVisitedProjectInSession(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage?.getItem(PROJECT_SESSION_VISITED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markProjectVisitedInSession(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(PROJECT_SESSION_VISITED_KEY, "1");
  } catch {
    // Ignore restricted-context failures.
  }
}

export function writeLastProjectId(projectId: string): void {
  if (typeof window === "undefined") return;
  const trimmed = projectId.trim();
  if (trimmed.length === 0) return;
  markProjectVisitedInSession();
  try {
    window.localStorage?.setItem(LAST_PROJECT_STORAGE_KEY, trimmed);
  } catch {
    // Ignore storage quota or restricted-context failures.
  }
}

export function clearLastProjectId(): void {
  if (typeof window === "undefined") return;
  markProjectVisitedInSession();
  try {
    window.localStorage?.removeItem(LAST_PROJECT_STORAGE_KEY);
  } catch {
    // Ignore restricted-context failures.
  }
}

export function navigateToProjectHome(): void {
  clearLastProjectId();
  if (typeof window === "undefined") return;
  history.pushState(null, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
}
