import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { navigate, parseRoute } from "../api/router.js";

function isEditableOrDialogTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  ) {
    return true;
  }
  return target.closest('[role="dialog"]') !== null;
}

export type StudioCanvasMode = "stream" | "split" | "graph" | "inbox";

export interface StudioContextValue {
  readonly hasProvider: boolean;
  readonly leftRailCollapsed: boolean;
  readonly toggleLeftRail: () => void;
  readonly inspectorOpen: boolean;
  readonly setInspectorOpen: (next: boolean) => void;
  readonly toggleInspector: () => void;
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
  children,
}: {
  readonly projectScopeKey: string | null;
  readonly children: ReactNode;
}) {
  const [leftRailCollapsed, setLeftRailCollapsed] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [scopedSelection, setScopedSelection] = useState<{
    readonly scope: string | null;
    readonly studioMode: StudioCanvasMode;
    readonly inspectedWorkspaceId: string | null;
    readonly streamWorkspaceId: string | null;
  }>({
    scope: projectScopeKey,
    studioMode: "stream",
    inspectedWorkspaceId: null,
    streamWorkspaceId: null,
  });
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);

  const studioMode: StudioCanvasMode =
    scopedSelection.scope === projectScopeKey
      ? scopedSelection.studioMode
      : "stream";
  const setStudioMode = useMemo(
    () => (next: StudioCanvasMode) =>
      setScopedSelection((prev) => ({
        scope: projectScopeKey,
        studioMode: next,
        inspectedWorkspaceId:
          prev.scope === projectScopeKey ? prev.inspectedWorkspaceId : null,
        streamWorkspaceId:
          prev.scope === projectScopeKey ? prev.streamWorkspaceId : null,
      })),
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
        if (commandPaletteOpen) return;
        if (!settingsModalOpen && isEditableOrDialogTarget(event.target)) {
          return;
        }
        event.preventDefault();
        setSettingsModalOpen((prev) => !prev);
        return;
      }
      if (
        commandPaletteOpen ||
        settingsModalOpen ||
        isEditableOrDialogTarget(event.target)
      ) {
        return;
      }
      if (key === "b") {
        event.preventDefault();
        setLeftRailCollapsed((prev) => !prev);
        return;
      }
      if (projectScopeKey === null) {
        return;
      }
      const ensureWorkbenchRoute = (): void => {
        const current = parseRoute(window.location.pathname);
        if (current !== null && current.name !== "workbench") {
          navigate({ name: "workbench", projectId: current.projectId });
        }
      };
      if (key === "i") {
        event.preventDefault();
        setInspectorOpen((prev) => !prev);
      } else if (key === "1") {
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("stream");
      } else if (key === "2") {
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("graph");
        setInspectorOpen(true);
      } else if (key === "3") {
        event.preventDefault();
        ensureWorkbenchRoute();
        setStudioMode("inbox");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [commandPaletteOpen, projectScopeKey, setStudioMode, settingsModalOpen]);

  const value = useMemo<StudioContextValue>(
    () => ({
      hasProvider: true,
      leftRailCollapsed,
      toggleLeftRail: () => setLeftRailCollapsed((prev) => !prev),
      inspectorOpen,
      setInspectorOpen,
      toggleInspector: () => setInspectorOpen((prev) => !prev),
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
          inspectedWorkspaceId:
            id ??
            (prev.scope === projectScopeKey ? prev.inspectedWorkspaceId : null),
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
