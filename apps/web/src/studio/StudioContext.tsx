import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { navigate, parseRoute } from "../api/router.js";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function hasOpenBlockingDialog(allowInspectorSheet = false): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  for (const dialog of document.querySelectorAll('[role="dialog"]')) {
    if (
      allowInspectorSheet &&
      dialog.getAttribute("data-inspector-sheet") === "true"
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function isBlockingDialogTarget(
  target: EventTarget | null,
  allowInspectorSheet = false,
): boolean {
  if (hasOpenBlockingDialog(allowInspectorSheet)) {
    return true;
  }
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const dialog = target.closest('[role="dialog"]');
  if (dialog === null) {
    return false;
  }
  if (
    allowInspectorSheet &&
    dialog.getAttribute("data-inspector-sheet") === "true"
  ) {
    return false;
  }
  return true;
}

export type StudioCanvasMode = "stream" | "split" | "graph" | "inbox";

export type StudioInspectorTab =
  | "diff"
  | "verify"
  | "checkpoints"
  | "git"
  | "files"
  | "memory"
  | "terminal"
  | "responsibility"
  | "preview";

const VALID_STUDIO_MODES: ReadonlySet<string> = new Set<StudioCanvasMode>([
  "stream",
  "split",
  "graph",
  "inbox",
]);
const WORKSPACE_PARAM_RE = /^[A-Za-z0-9_-]+$/u;

interface StudioUrlSnapshot {
  readonly studioMode: StudioCanvasMode;
  readonly inspectedWorkspaceId: string | null;
  readonly streamWorkspaceId: string | null;
  readonly inspectorOpen: boolean;
}

function isActiveWorkbenchLocation(projectScopeKey: string | null): boolean {
  if (typeof window === "undefined" || projectScopeKey === null) {
    return false;
  }
  const route = parseRoute(window.location.pathname);
  return (
    route !== null &&
    route.name === "workbench" &&
    route.projectId === projectScopeKey
  );
}

function readStudioUrlSnapshot(
  projectScopeKey: string | null,
): StudioUrlSnapshot {
  if (!isActiveWorkbenchLocation(projectScopeKey)) {
    return {
      studioMode: "stream",
      inspectedWorkspaceId: null,
      streamWorkspaceId: null,
      inspectorOpen: false,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const rawMode = params.get("mode");
  const studioMode: StudioCanvasMode =
    rawMode !== null && VALID_STUDIO_MODES.has(rawMode)
      ? (rawMode as StudioCanvasMode)
      : "stream";
  const rawStream = params.get("stream");
  const streamWorkspaceId =
    rawStream !== null && WORKSPACE_PARAM_RE.test(rawStream) ? rawStream : null;
  const rawInspect = params.get("inspect");
  const inspectedWorkspaceId =
    rawInspect !== null && WORKSPACE_PARAM_RE.test(rawInspect)
      ? rawInspect
      : null;
  const inspectorOpen =
    studioMode !== "inbox" && params.get("inspector") === "1";
  return {
    studioMode,
    inspectedWorkspaceId,
    streamWorkspaceId,
    inspectorOpen,
  };
}

function buildStudioUrl(snapshot: StudioUrlSnapshot): string {
  const params = new URLSearchParams(window.location.search);
  if (snapshot.studioMode === "stream") {
    params.delete("mode");
  } else {
    params.set("mode", snapshot.studioMode);
  }
  if (snapshot.streamWorkspaceId === null) {
    params.delete("stream");
  } else {
    params.set("stream", snapshot.streamWorkspaceId);
  }
  if (snapshot.inspectedWorkspaceId === null) {
    params.delete("inspect");
  } else {
    params.set("inspect", snapshot.inspectedWorkspaceId);
  }
  if (snapshot.inspectorOpen && snapshot.studioMode !== "inbox") {
    params.set("inspector", "1");
  } else {
    params.delete("inspector");
  }
  const qs = params.toString();
  return `${window.location.pathname}${qs.length > 0 ? `?${qs}` : ""}${window.location.hash}`;
}

export interface StudioContextValue {
  readonly hasProvider: boolean;
  readonly leftRailCollapsed: boolean;
  readonly toggleLeftRail: () => void;
  readonly inspectorOpen: boolean;
  readonly setInspectorOpen: (next: boolean) => void;
  readonly toggleInspector: () => void;
  readonly inspectorTab: StudioInspectorTab;
  readonly setInspectorTab: (next: StudioInspectorTab) => void;
  readonly studioMode: StudioCanvasMode;
  readonly setStudioMode: (next: StudioCanvasMode) => void;
  readonly inspectedWorkspaceId: string | null;
  readonly setInspectedWorkspaceId: (id: string | null) => void;
  readonly streamWorkspaceId: string | null;
  readonly setStreamWorkspaceId: (id: string | null) => void;
  readonly commandPaletteOpen: boolean;
  readonly setCommandPaletteOpen: (next: boolean) => void;
  readonly settingsModalOpen: boolean;
  readonly setSettingsModalOpen: (next: boolean) => void;
}

const DEFAULT_STUDIO_CONTEXT: StudioContextValue = {
  hasProvider: false,
  leftRailCollapsed: false,
  toggleLeftRail: () => undefined,
  inspectorOpen: false,
  setInspectorOpen: () => undefined,
  toggleInspector: () => undefined,
  inspectorTab: "diff",
  setInspectorTab: () => undefined,
  studioMode: "stream",
  setStudioMode: () => undefined,
  inspectedWorkspaceId: null,
  setInspectedWorkspaceId: () => undefined,
  streamWorkspaceId: null,
  setStreamWorkspaceId: () => undefined,
  commandPaletteOpen: false,
  setCommandPaletteOpen: () => undefined,
  settingsModalOpen: false,
  setSettingsModalOpen: () => undefined,
};

const StudioContext = createContext<StudioContextValue>(DEFAULT_STUDIO_CONTEXT);

export function StudioProvider({
  projectScopeKey,
  projectUnavailable = false,
  children,
}: {
  readonly projectScopeKey: string | null;
  readonly projectUnavailable?: boolean | undefined;
  readonly children: ReactNode;
}) {
  const [leftRailCollapsed, setLeftRailCollapsed] = useState(false);
  const initialSnapshotRef = useRef<StudioUrlSnapshot | null>(null);
  if (initialSnapshotRef.current === null) {
    initialSnapshotRef.current = readStudioUrlSnapshot(projectScopeKey);
  }
  const [inspectorOpen, setInspectorOpen] = useState(
    () => initialSnapshotRef.current?.inspectorOpen ?? false,
  );
  const [inspectorTab, setInspectorTab] = useState<StudioInspectorTab>("diff");
  const [scopedSelection, setScopedSelection] = useState<{
    readonly scope: string | null;
    readonly studioMode: StudioCanvasMode;
    readonly inspectedWorkspaceId: string | null;
    readonly streamWorkspaceId: string | null;
  }>(() => ({
    scope: projectScopeKey,
    studioMode: initialSnapshotRef.current?.studioMode ?? "stream",
    inspectedWorkspaceId:
      initialSnapshotRef.current?.inspectedWorkspaceId ?? null,
    streamWorkspaceId: initialSnapshotRef.current?.streamWorkspaceId ?? null,
  }));
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const skipNextUrlSyncRef = useRef(true);
  const lastSyncedPathRef = useRef<string | null>(
    isActiveWorkbenchLocation(projectScopeKey) && typeof window !== "undefined"
      ? window.location.pathname
      : null,
  );

  useEffect(() => {
    if (scopedSelection.scope === projectScopeKey) {
      return;
    }
    const snapshot = readStudioUrlSnapshot(projectScopeKey);
    skipNextUrlSyncRef.current = true;
    lastSyncedPathRef.current = isActiveWorkbenchLocation(projectScopeKey)
      ? window.location.pathname
      : null;
    setScopedSelection({
      scope: projectScopeKey,
      studioMode: snapshot.studioMode,
      inspectedWorkspaceId: snapshot.inspectedWorkspaceId,
      streamWorkspaceId: snapshot.streamWorkspaceId,
    });
    setInspectorOpen(snapshot.inspectorOpen);
  }, [projectScopeKey, scopedSelection.scope]);

  const studioMode: StudioCanvasMode =
    scopedSelection.scope === projectScopeKey
      ? scopedSelection.studioMode
      : "stream";
  const setStudioMode = useMemo(
    () => (next: StudioCanvasMode) => {
      if (next === "split" || next === "inbox") {
        setInspectorOpen(false);
      }
      setScopedSelection((prev) => {
        const sameScope = prev.scope === projectScopeKey;
        const prevInspected = sameScope ? prev.inspectedWorkspaceId : null;
        const prevStream = sameScope ? prev.streamWorkspaceId : null;
        if (next === "stream" || next === "split") {
          const synced = prevInspected ?? prevStream;
          return {
            scope: projectScopeKey,
            studioMode: next,
            inspectedWorkspaceId: synced,
            streamWorkspaceId: synced,
          };
        }
        return {
          scope: projectScopeKey,
          studioMode: next,
          inspectedWorkspaceId: prevInspected,
          streamWorkspaceId: prevStream,
        };
      });
    },
    [projectScopeKey],
  );
  const inspectedWorkspaceId =
    scopedSelection.scope === projectScopeKey
      ? scopedSelection.inspectedWorkspaceId
      : null;
  const streamWorkspaceId =
    scopedSelection.scope === projectScopeKey
      ? scopedSelection.streamWorkspaceId
      : null;

  useEffect(() => {
    if (
      !isActiveWorkbenchLocation(projectScopeKey) ||
      scopedSelection.scope !== projectScopeKey
    ) {
      if (projectScopeKey === null) {
        lastSyncedPathRef.current = null;
      }
      return;
    }
    const targetUrl = buildStudioUrl({
      studioMode,
      inspectedWorkspaceId,
      streamWorkspaceId,
      inspectorOpen,
    });
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const wasSkip = skipNextUrlSyncRef.current;
    skipNextUrlSyncRef.current = false;
    const sameWorkbenchPath =
      lastSyncedPathRef.current === window.location.pathname;
    lastSyncedPathRef.current = window.location.pathname;
    if (targetUrl !== currentUrl) {
      if (wasSkip || !sameWorkbenchPath) {
        window.history.replaceState(null, "", targetUrl);
      } else {
        window.history.pushState(null, "", targetUrl);
      }
    }
  }, [
    inspectedWorkspaceId,
    inspectorOpen,
    projectScopeKey,
    scopedSelection.scope,
    streamWorkspaceId,
    studioMode,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      if (!isActiveWorkbenchLocation(projectScopeKey)) {
        lastSyncedPathRef.current = null;
        return;
      }
      const snapshot = readStudioUrlSnapshot(projectScopeKey);
      skipNextUrlSyncRef.current = true;
      lastSyncedPathRef.current = window.location.pathname;
      setScopedSelection({
        scope: projectScopeKey,
        studioMode: snapshot.studioMode,
        inspectedWorkspaceId: snapshot.inspectedWorkspaceId,
        streamWorkspaceId: snapshot.streamWorkspaceId,
      });
      setInspectorOpen(snapshot.inspectorOpen);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [projectScopeKey]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === ",") {
        if (
          commandPaletteOpen ||
          (typeof document !== "undefined" &&
            document.querySelector('[data-model-setup-gate="true"]') !== null)
        ) {
          return;
        }
        if (
          !settingsModalOpen &&
          (isEditableTarget(event.target) ||
            isBlockingDialogTarget(event.target))
        ) {
          return;
        }
        event.preventDefault();
        setSettingsModalOpen((prev) => !prev);
        return;
      }
      if (
        commandPaletteOpen ||
        settingsModalOpen ||
        isEditableTarget(event.target) ||
        isBlockingDialogTarget(event.target, true)
      ) {
        return;
      }
      if (key === "b") {
        if (typeof window !== "undefined" && window.innerWidth < 768) {
          return;
        }
        event.preventDefault();
        setLeftRailCollapsed((prev) => !prev);
        return;
      }
      if (projectScopeKey === null) {
        return;
      }
      const currentRoute =
        typeof window !== "undefined"
          ? parseRoute(window.location.pathname)
          : null;
      const onNonWorkbenchRoute =
        currentRoute !== null && currentRoute.name !== "workbench";
      const onUnmountedWorkbenchRoute =
        currentRoute !== null &&
        currentRoute.name === "workbench" &&
        typeof document !== "undefined" &&
        document.querySelector('[data-studio-workbench-surface="true"]') ===
          null;
      const ensureWorkbenchRoute = (): void => {
        if (currentRoute !== null && currentRoute.name !== "workbench") {
          navigate({ name: "workbench", projectId: currentRoute.projectId });
        }
      };
      if (key === "i") {
        if (
          projectUnavailable ||
          onNonWorkbenchRoute ||
          onUnmountedWorkbenchRoute ||
          studioMode === "inbox"
        ) {
          return;
        }
        event.preventDefault();
        setInspectorOpen((prev) => !prev);
      } else if (key === "1") {
        if (projectUnavailable || onUnmountedWorkbenchRoute) return;
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("stream");
      } else if (key === "2") {
        if (projectUnavailable || onUnmountedWorkbenchRoute) return;
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("graph");
      } else if (key === "3") {
        if (projectUnavailable || onUnmountedWorkbenchRoute) return;
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("inbox");
      } else if (key === "4") {
        if (
          projectUnavailable ||
          onUnmountedWorkbenchRoute ||
          (typeof window !== "undefined" && window.innerWidth < 768)
        ) {
          return;
        }
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("split");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    commandPaletteOpen,
    projectScopeKey,
    projectUnavailable,
    setStudioMode,
    settingsModalOpen,
    studioMode,
  ]);

  const value = useMemo<StudioContextValue>(
    () => ({
      hasProvider: true,
      leftRailCollapsed,
      toggleLeftRail: () => setLeftRailCollapsed((prev) => !prev),
      inspectorOpen,
      setInspectorOpen,
      toggleInspector: () => {
        if (studioMode === "inbox") {
          return;
        }
        setInspectorOpen((prev) => !prev);
      },
      inspectorTab,
      setInspectorTab,
      studioMode,
      setStudioMode,
      inspectedWorkspaceId,
      setInspectedWorkspaceId: (id) =>
        setScopedSelection((prev) => ({
          scope: projectScopeKey,
          studioMode:
            prev.scope === projectScopeKey ? prev.studioMode : "stream",
          inspectedWorkspaceId: id,
          streamWorkspaceId:
            prev.scope === projectScopeKey ? prev.streamWorkspaceId : null,
        })),
      streamWorkspaceId,
      setStreamWorkspaceId: (id) =>
        setScopedSelection((prev) => ({
          scope: projectScopeKey,
          studioMode:
            prev.scope === projectScopeKey ? prev.studioMode : "stream",
          inspectedWorkspaceId: id,
          streamWorkspaceId: id,
        })),
      commandPaletteOpen,
      setCommandPaletteOpen,
      settingsModalOpen,
      setSettingsModalOpen,
    }),
    [
      commandPaletteOpen,
      inspectedWorkspaceId,
      inspectorOpen,
      inspectorTab,
      leftRailCollapsed,
      projectScopeKey,
      setStudioMode,
      settingsModalOpen,
      streamWorkspaceId,
      studioMode,
    ],
  );

  return (
    <StudioContext.Provider value={value}>{children}</StudioContext.Provider>
  );
}

export function useStudio(): StudioContextValue {
  return useContext(StudioContext);
}
