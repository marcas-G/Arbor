import {
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export type WorkbenchPaneOrder = "tree-first" | "conversation-first";

export type WorkbenchLayoutPreference = {
  readonly order: WorkbenchPaneOrder;
  readonly treeBasis: number;
};

export const WORKBENCH_LAYOUT_KEY = "arbor.workbench-layout.v1";
export const DEFAULT_WORKBENCH_LAYOUT: WorkbenchLayoutPreference = {
  order: "tree-first",
  treeBasis: 42,
};

export const MIN_TREE_BASIS = 30;
export const MAX_TREE_BASIS = 70;
const isPaneOrder = (value: unknown): value is WorkbenchPaneOrder =>
  value === "tree-first" || value === "conversation-first";

export const clampWorkbenchTreeBasis = (value: number): number =>
  Math.min(MAX_TREE_BASIS, Math.max(MIN_TREE_BASIS, Math.round(value)));

export const parseWorkbenchLayout = (
  serialized: string | null,
): WorkbenchLayoutPreference => {
  if (serialized === null) {
    return DEFAULT_WORKBENCH_LAYOUT;
  }
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return DEFAULT_WORKBENCH_LAYOUT;
    }
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    if (
      keys.length !== 2 ||
      keys[0] !== "order" ||
      keys[1] !== "treeBasis" ||
      !isPaneOrder(record.order) ||
      typeof record.treeBasis !== "number" ||
      !Number.isFinite(record.treeBasis) ||
      record.treeBasis < MIN_TREE_BASIS ||
      record.treeBasis > MAX_TREE_BASIS
    ) {
      return DEFAULT_WORKBENCH_LAYOUT;
    }
    return { order: record.order, treeBasis: Math.round(record.treeBasis) };
  } catch {
    return DEFAULT_WORKBENCH_LAYOUT;
  }
};

const readWorkbenchLayout = (): WorkbenchLayoutPreference => {
  try {
    return parseWorkbenchLayout(localStorage.getItem(WORKBENCH_LAYOUT_KEY));
  } catch {
    return DEFAULT_WORKBENCH_LAYOUT;
  }
};

const workbenchLayoutListeners = new Set<
  (next: WorkbenchLayoutPreference) => void
>();

const writeWorkbenchLayout = (layout: WorkbenchLayoutPreference): void => {
  try {
    localStorage.setItem(WORKBENCH_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // A disabled storage area only makes this presentation preference
    // transient; it must never affect the Workbench's server facts.
  }
};

export function useWorkbenchLayoutPreference() {
  const [layout, setLayoutState] =
    useState<WorkbenchLayoutPreference>(readWorkbenchLayout);
  const latestRef = useRef<WorkbenchLayoutPreference>(layout);
  latestRef.current = layout;

  useEffect(() => {
    try {
      if (localStorage.getItem(WORKBENCH_LAYOUT_KEY) === null) {
        writeWorkbenchLayout(readWorkbenchLayout());
      }
    } catch {
      // Presentation-only preference.
    }
    const listener = (next: WorkbenchLayoutPreference): void => {
      latestRef.current = next;
      setLayoutState(next);
    };
    workbenchLayoutListeners.add(listener);
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === WORKBENCH_LAYOUT_KEY) {
        const next = readWorkbenchLayout();
        latestRef.current = next;
        setLayoutState(next);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      workbenchLayoutListeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setLayout = useCallback(
    (action: SetStateAction<WorkbenchLayoutPreference>): void => {
      const base = (() => {
        try {
          return localStorage.getItem(WORKBENCH_LAYOUT_KEY) !== null
            ? readWorkbenchLayout()
            : latestRef.current;
        } catch {
          return latestRef.current;
        }
      })();
      const raw = typeof action === "function" ? action(base) : action;
      const next: WorkbenchLayoutPreference = {
        order: raw.order,
        treeBasis: clampWorkbenchTreeBasis(raw.treeBasis),
      };
      latestRef.current = next;
      writeWorkbenchLayout(next);
      setLayoutState(next);
      for (const listener of workbenchLayoutListeners) {
        listener(next);
      }
    },
    [],
  );

  return [layout, setLayout] as const;
}

export const STUDIO_INSPECTOR_WIDTH_KEY = "arbor.studio-inspector-width.v1";
export const DEFAULT_STUDIO_INSPECTOR_BASIS = 32;
const MIN_STUDIO_INSPECTOR_BASIS = 15;
const MAX_STUDIO_INSPECTOR_BASIS = 55;

export const clampStudioInspectorBasis = (value: number): number =>
  Math.min(
    MAX_STUDIO_INSPECTOR_BASIS,
    Math.max(MIN_STUDIO_INSPECTOR_BASIS, Math.round(value * 100) / 100),
  );

const readStudioInspectorBasis = (): number => {
  try {
    const raw = localStorage.getItem(STUDIO_INSPECTOR_WIDTH_KEY);
    if (raw === null) return DEFAULT_STUDIO_INSPECTOR_BASIS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_STUDIO_INSPECTOR_BASIS;
    return clampStudioInspectorBasis(parsed);
  } catch {
    return DEFAULT_STUDIO_INSPECTOR_BASIS;
  }
};

const studioInspectorBasisListeners = new Set<(next: number) => void>();

export function useStudioInspectorWidthPreference() {
  const [basis, setBasisState] = useState<number>(readStudioInspectorBasis);
  useEffect(() => {
    try {
      if (localStorage.getItem(STUDIO_INSPECTOR_WIDTH_KEY) === null) {
        localStorage.setItem(
          STUDIO_INSPECTOR_WIDTH_KEY,
          String(readStudioInspectorBasis()),
        );
      }
    } catch {
      // Presentation-only preference.
    }
    const listener = (next: number): void => {
      setBasisState(next);
    };
    studioInspectorBasisListeners.add(listener);
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === STUDIO_INSPECTOR_WIDTH_KEY) {
        setBasisState(readStudioInspectorBasis());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      studioInspectorBasisListeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const setBasis = useCallback((next: number): void => {
    const clamped = clampStudioInspectorBasis(next);
    try {
      localStorage.setItem(STUDIO_INSPECTOR_WIDTH_KEY, String(clamped));
    } catch {
      // Presentation-only preference.
    }
    setBasisState(clamped);
    for (const listener of studioInspectorBasisListeners) {
      listener(clamped);
    }
  }, []);
  return [basis, setBasis] as const;
}
