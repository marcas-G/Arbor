import type { TreeViewNode } from "@arbor/api-contracts";
import {
  type Dispatch,
  type PointerEvent,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  readWorkspaceDraft,
  writeWorkspaceDraft,
} from "../../commands/forms/composerDraftAndBody.js";
import type { StudioInspectorTab } from "../../studio/StudioContext.js";
import {
  clampWorkbenchTreeBasis,
  DEFAULT_WORKBENCH_LAYOUT,
  type WorkbenchLayoutPreference,
} from "./layoutPreference.js";

interface ComposerPrefillDetail {
  readonly workspaceId?: string;
  readonly text?: string;
  readonly append?: boolean;
}

const VALID_INSPECTOR_TABS: ReadonlySet<string> = new Set([
  "diff",
  "verify",
  "files",
  "memory",
  "terminal",
  "responsibility",
  "preview",
]);

export function isStudioInspectorTab(
  value: unknown,
): value is StudioInspectorTab {
  return typeof value === "string" && VALID_INSPECTOR_TABS.has(value);
}

export function useWorkbenchInspectorTab({
  treeNodes,
  onOpenInspectorTab,
}: {
  readonly treeNodes?: ReadonlyArray<TreeViewNode> | undefined;
  readonly onOpenInspectorTab: (request: {
    readonly workspaceId?: string;
    readonly tab?: StudioInspectorTab;
  }) => void;
}): void {
  const latestRef = useRef({ treeNodes, onOpenInspectorTab });
  latestRef.current = { treeNodes, onOpenInspectorTab };

  useEffect(() => {
    const onSelectTab = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          readonly workspaceId?: unknown;
          readonly tab?: unknown;
        }>
      ).detail;
      if (detail === undefined || detail === null) return;
      const workspaceId =
        typeof detail.workspaceId === "string" && detail.workspaceId.length > 0
          ? detail.workspaceId
          : undefined;
      const tab = isStudioInspectorTab(detail.tab) ? detail.tab : undefined;
      if (workspaceId === undefined && tab === undefined) return;
      const current = latestRef.current;
      if (
        workspaceId !== undefined &&
        current.treeNodes !== undefined &&
        current.treeNodes.length > 0 &&
        !current.treeNodes.some((node) => node.workspaceId === workspaceId)
      ) {
        return;
      }
      current.onOpenInspectorTab({
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(tab !== undefined ? { tab } : {}),
      });
    };
    window.addEventListener("arbor:inspector-tab", onSelectTab);
    return () => window.removeEventListener("arbor:inspector-tab", onSelectTab);
  }, []);
}

function findMountedComposerForm(
  workspaceId: string,
): HTMLFormElement | undefined {
  if (typeof document === "undefined") return undefined;
  for (const form of document.querySelectorAll<HTMLFormElement>(
    "form[data-composer-workspace-id]",
  )) {
    if (form.getAttribute("data-composer-workspace-id") === workspaceId) {
      return form;
    }
  }
  return undefined;
}

function focusComposerTextarea(workspaceId: string): boolean {
  const textarea =
    findMountedComposerForm(workspaceId)?.querySelector("textarea");
  if (!(textarea instanceof HTMLTextAreaElement)) return false;
  textarea.focus();
  const len = textarea.value.length;
  textarea.setSelectionRange(len, len);
  return true;
}

export function useWorkbenchComposerPrefill({
  treeNodes,
  effectiveStudioMode,
  activeStreamWorkspaceId,
  inspectorInSheet,
  effectiveInspectorOpen,
  diveWorkspace,
  closeInspector,
}: {
  readonly treeNodes: ReadonlyArray<TreeViewNode>;
  readonly effectiveStudioMode: string;
  readonly activeStreamWorkspaceId: string | null;
  readonly inspectorInSheet: boolean;
  readonly effectiveInspectorOpen: boolean;
  readonly diveWorkspace: (workspaceId: string) => void;
  readonly closeInspector: () => void;
}): void {
  const [pendingFocus, setPendingFocus] = useState<{
    readonly workspaceId: string;
    readonly seq: number;
  } | null>(null);
  const latestRef = useRef({
    treeNodes,
    inspectorInSheet,
    effectiveInspectorOpen,
    diveWorkspace,
    closeInspector,
  });
  latestRef.current = {
    treeNodes,
    inspectorInSheet,
    effectiveInspectorOpen,
    diveWorkspace,
    closeInspector,
  };

  useEffect(() => {
    const onPrefill = (event: Event): void => {
      const detail = (event as CustomEvent<ComposerPrefillDetail>).detail;
      if (
        detail === undefined ||
        typeof detail.workspaceId !== "string" ||
        detail.workspaceId.length === 0 ||
        typeof detail.text !== "string"
      ) {
        return;
      }
      const current = latestRef.current;
      const targetNode = current.treeNodes.find(
        (node) => node.workspaceId === detail.workspaceId,
      );
      if (targetNode === undefined || targetNode.status === "retired") {
        return;
      }

      const hasMountedComposer =
        findMountedComposerForm(detail.workspaceId) !== undefined;
      const shouldCloseSheet =
        current.inspectorInSheet && current.effectiveInspectorOpen;

      if (!hasMountedComposer) {
        const existingDraft = readWorkspaceDraft(detail.workspaceId);
        const nextDraft =
          detail.append === true && existingDraft.trim().length > 0
            ? `${existingDraft}\n${detail.text}`
            : detail.text;
        writeWorkspaceDraft(detail.workspaceId, nextDraft);
        current.diveWorkspace(detail.workspaceId);
      }

      if (shouldCloseSheet) {
        current.closeInspector();
      }

      if (!hasMountedComposer || shouldCloseSheet) {
        const targetWorkspaceId = detail.workspaceId;
        setPendingFocus((prev) => ({
          workspaceId: targetWorkspaceId,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
    };
    window.addEventListener("arbor:composer-prefill", onPrefill);
    return () =>
      window.removeEventListener("arbor:composer-prefill", onPrefill);
  }, []);

  useEffect(() => {
    if (pendingFocus === null) return;
    if (inspectorInSheet && effectiveInspectorOpen) return;
    if (effectiveStudioMode !== "stream" && effectiveStudioMode !== "split") {
      return;
    }
    void activeStreamWorkspaceId;
    const targetWorkspaceId = pendingFocus.workspaceId;
    if (!focusComposerTextarea(targetWorkspaceId)) {
      const retryTimer = window.setTimeout(() => {
        if (focusComposerTextarea(targetWorkspaceId)) {
          setPendingFocus(null);
        }
      }, 0);
      return () => window.clearTimeout(retryTimer);
    }
    setPendingFocus(null);
    const timer = window.setTimeout(() => {
      focusComposerTextarea(targetWorkspaceId);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    activeStreamWorkspaceId,
    effectiveInspectorOpen,
    effectiveStudioMode,
    inspectorInSheet,
    pendingFocus,
  ]);
}

export function useWorkbenchSplitResize(
  layoutRef: RefObject<HTMLDivElement | null>,
  layout: WorkbenchLayoutPreference,
  setLayout: Dispatch<SetStateAction<WorkbenchLayoutPreference>>,
) {
  const stopResizeRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      stopResizeRef.current?.();
    },
    [],
  );

  const setTreeBasis = (value: number): void => {
    setLayout((previous) => ({
      ...previous,
      treeBasis: clampWorkbenchTreeBasis(value),
    }));
  };

  const startResize = (event: PointerEvent<HTMLHRElement>): void => {
    const bounds = layoutRef.current?.getBoundingClientRect();
    if (bounds === undefined || bounds.width <= 0) {
      return;
    }
    stopResizeRef.current?.();
    const divider = event.currentTarget;
    divider.setPointerCapture?.(event.pointerId);
    const resize = (move: globalThis.PointerEvent): void => {
      const fromLeft = ((move.clientX - bounds.left) / bounds.width) * 100;
      setTreeBasis(layout.order === "tree-first" ? fromLeft : 100 - fromLeft);
    };
    const stop = (): void => {
      document.removeEventListener("pointermove", resize);
      document.removeEventListener("pointerup", stop);
      document.removeEventListener("pointercancel", stop);
      divider.removeEventListener("lostpointercapture", stop);
      if (stopResizeRef.current === stop) {
        stopResizeRef.current = null;
      }
    };
    document.addEventListener("pointermove", resize);
    document.addEventListener("pointerup", stop);
    document.addEventListener("pointercancel", stop);
    divider.addEventListener("lostpointercapture", stop);
    stopResizeRef.current = stop;
  };

  const swapPanes = (): void => {
    setLayout((previous) => ({
      ...previous,
      order:
        previous.order === "tree-first" ? "conversation-first" : "tree-first",
    }));
  };

  const resetTreeBasis = (): void => {
    setTreeBasis(DEFAULT_WORKBENCH_LAYOUT.treeBasis);
  };

  return {
    setTreeBasis,
    startResize,
    swapPanes,
    resetTreeBasis,
  };
}
