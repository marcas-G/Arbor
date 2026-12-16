import { useCallback, useEffect, useRef, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(media.matches);
    const onChange = (event: MediaQueryListEvent): void => {
      setReduced(event.matches);
    };
    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
    };
  }, []);

  return reduced;
}

export function useConversationAutoScroll(input: {
  readonly workspaceId: string;
  readonly messageCount: number;
  readonly totalPendingCount: number;
}) {
  const { workspaceId, messageCount, totalPendingCount } = input;
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const pendingScrollRef = useRef(false);
  const prevPendingCountRef = useRef(0);
  const atBottomRef = useRef(true);
  const prefersReducedMotion = usePrefersReducedMotion();
  const [atBottomByWorkspace, setAtBottomByWorkspace] = useState<{
    readonly workspaceId: string;
    readonly atBottom: boolean;
  }>({ workspaceId, atBottom: true });

  const atBottom =
    atBottomByWorkspace.workspaceId === workspaceId
      ? atBottomByWorkspace.atBottom
      : true;

  useEffect(() => {
    atBottomRef.current = atBottom;
  }, [atBottom]);

  const scrollToAbsoluteBottom = useCallback(
    (behavior: "auto" | "smooth") => {
      if (messageCount <= 0) return;
      const handle = virtuosoRef.current;
      if (handle === null) return;
      if (typeof handle.scrollTo === "function") {
        handle.scrollTo({
          top: Number.MAX_SAFE_INTEGER,
          behavior,
        });
        return;
      }
      handle.scrollToIndex({
        index: messageCount - 1,
        align: "end",
        behavior,
      });
    },
    [messageCount],
  );

  const scrollToBottom = useCallback(() => {
    scrollToAbsoluteBottom(prefersReducedMotion ? "auto" : "smooth");
  }, [prefersReducedMotion, scrollToAbsoluteBottom]);

  const pinToBottom = useCallback(() => {
    pendingScrollRef.current = true;
    atBottomRef.current = true;
    setAtBottomByWorkspace({ workspaceId, atBottom: true });
    scrollToBottom();
  }, [scrollToBottom, workspaceId]);

  const followLiveGrowth = useCallback(() => {
    if (!atBottomRef.current && !pendingScrollRef.current) return;
    scrollToAbsoluteBottom("auto");
  }, [scrollToAbsoluteBottom]);

  useEffect(() => {
    if (!pendingScrollRef.current || messageCount <= 0) return;
    pendingScrollRef.current = false;
    scrollToBottom();
  }, [messageCount, scrollToBottom]);

  useEffect(() => {
    const prev = prevPendingCountRef.current;
    prevPendingCountRef.current = totalPendingCount;
    if (prev > 0 && totalPendingCount === 0 && messageCount > 0) {
      pinToBottom();
    }
  }, [messageCount, pinToBottom, totalPendingCount]);

  const followOutput = useCallback(
    (isAtBottom: boolean): false | "auto" | "smooth" =>
      isAtBottom || pendingScrollRef.current
        ? prefersReducedMotion
          ? "auto"
          : "smooth"
        : false,
    [prefersReducedMotion],
  );

  const onAtBottomStateChange = useCallback(
    (next: boolean) => {
      atBottomRef.current = next;
      setAtBottomByWorkspace({ workspaceId, atBottom: next });
    },
    [workspaceId],
  );

  return {
    virtuosoRef,
    atBottom,
    scrollToBottom,
    pinToBottom,
    followLiveGrowth,
    followOutput,
    onAtBottomStateChange,
  };
}
