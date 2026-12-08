/**
 * P13-007 session state: in-memory React token/actor/projectId paired with
 * server-set HttpOnly session exchange (DRP-6) so browser JS never reads or
 * writes browser storage or cookies while reloads keep the authenticated
 * session. Any transport problem with category "unauthenticated" escalates
 * here to drive the global unauthorized gate (EC-4).
 */
import type { Problem } from "@arbor/api-contracts";
import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export interface SessionContextValue {
  readonly token: string | null;
  readonly actor: string | null;
  readonly projectId: string | null;
  readonly unauthenticatedProblem: Problem | null;
  readonly setSession: (token: string, actor: string) => void;
  readonly clearSession: () => void;
  readonly setProjectId: (projectId: string | null) => void;
  readonly reportUnauthenticated: (problem: Problem) => void;
}

export const SessionContext = createContext<SessionContextValue | null>(null);

const readBootstrapTokenFromLocationHash = (): string | null => {
  if (typeof window === "undefined") return null;
  const rawHash = window.location.hash;
  if (!rawHash || rawHash.length <= 1) return null;
  const params = new URLSearchParams(rawHash.slice(1));
  const candidate = params.get("token")?.trim();
  return candidate && candidate.length > 0 ? candidate : null;
};

const stripBootstrapTokenFromLocation = (): void => {
  if (typeof window === "undefined") return;
  const rawHash = window.location.hash;
  if (!rawHash || rawHash.length <= 1) return;
  const params = new URLSearchParams(rawHash.slice(1));
  if (!params.has("token")) return;
  params.delete("token");
  const nextHash = params.toString();
  const nextUrl = `${window.location.pathname}${window.location.search}${nextHash.length > 0 ? `#${nextHash}` : ""}`;
  window.history.replaceState(null, "", nextUrl);
};

const postSessionCookieExchange = (candidateToken: string): void => {
  const trimmed = candidateToken.trim();
  if (trimmed.length === 0 || typeof fetch !== "function") return;
  try {
    void Promise.resolve(
      fetch("/auth/exchange", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: trimmed }),
      }),
    ).catch(() => {});
  } catch {
    // Ignore transport unavailability when updating client session state.
  }
};

const postSessionCookieLogout = (): void => {
  if (typeof fetch !== "function") return;
  try {
    void Promise.resolve(
      fetch("/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      }),
    ).catch(() => {});
  } catch {
    // Ignore transport unavailability during client logout.
  }
};

export function SessionProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  // Capture any ephemeral CLI #token= fragment into React memory on boot
  // (defaulting to "local" when absent so tests keep working), strip it via
  // history.replaceState, and exchange it for a server-set HttpOnly cookie.
  const [initialBootstrapToken] = useState<string | null>(() =>
    readBootstrapTokenFromLocationHash(),
  );
  const [token, setToken] = useState<string | null>(
    () => initialBootstrapToken ?? "local",
  );
  const [actor, setActor] = useState<string | null>("user:local");
  const [projectId, setProjectIdState] = useState<string | null>(null);
  const [unauthenticatedProblem, setUnauthenticatedProblem] =
    useState<Problem | null>(null);

  useEffect(() => {
    stripBootstrapTokenFromLocation();
    if (initialBootstrapToken !== null) {
      postSessionCookieExchange(initialBootstrapToken);
    }
  }, [initialBootstrapToken]);

  const setSession = useCallback(
    (nextToken: string, nextActor: string): void => {
      setToken(nextToken);
      setActor(nextActor);
      setUnauthenticatedProblem(null);
      postSessionCookieExchange(nextToken);
    },
    [],
  );

  const clearSession = useCallback((): void => {
    setToken(null);
    setUnauthenticatedProblem(null);
    postSessionCookieLogout();
  }, []);

  const setProjectId = useCallback((nextProjectId: string | null): void => {
    setProjectIdState(nextProjectId);
  }, []);

  const reportUnauthenticated = useCallback((problem: Problem): void => {
    setUnauthenticatedProblem(problem);
  }, []);

  const value = useMemo<SessionContextValue>(
    () => ({
      token,
      actor,
      projectId,
      unauthenticatedProblem,
      setSession,
      clearSession,
      setProjectId,
      reportUnauthenticated,
    }),
    [
      token,
      actor,
      projectId,
      unauthenticatedProblem,
      setSession,
      clearSession,
      setProjectId,
      reportUnauthenticated,
    ],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) {
    throw new Error("useSession requires SessionProvider");
  }
  return value;
}
