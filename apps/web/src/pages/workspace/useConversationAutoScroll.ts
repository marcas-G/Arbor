import { useCallback, useEffect, useRef, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";

const REENGAGE_BOTTOM_GAP_PX = 48;
const USER_UPWARD_SCROLL_DELTA_PX = 4;
const BOTTOM_SNAP_EPSILON_PX = 2;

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
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollerElRef = useRef<HTMLElement | null>(null);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const pendingScrollRef = useRef(false);
  const prevPendingCountRef = useRef(0);
  const prevMessageCountRef = useRef(messageCount);
  const stickyRef = useRef(true);
  const atBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);
  const prefersReducedMotion = usePrefersReducedMotion();
  const [atBottomByWorkspace, setAtBottomByWorkspace] = useState<{
    readonly workspaceId: string;
    readonly atBottom: boolean;
  }>({ workspaceId, atBottom: true });

  const atBottom =
    atBottomByWorkspace.workspaceId === workspaceId
      ? atBottomByWorkspace.atBottom
      : true;

  const cancelPendingRaf = useCallback(() => {
    if (
      rafIdRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingRaf, [cancelPendingRaf]);

  const prevWorkspaceIdRef = useRef(workspaceId);

  useEffect(() => {
    if (prevWorkspaceIdRef.current === workspaceId) return;
    prevWorkspaceIdRef.current = workspaceId;
    cancelPendingRaf();
    stickyRef.current = true;
    atBottomRef.current = true;
    lastScrollTopRef.current = 0;
    programmaticScrollUntilRef.current = Date.now() + 400;
  }, [cancelPendingRaf, workspaceId]);

  useEffect(() => {
    atBottomRef.current = atBottom;
  }, [atBottom]);

  const scrollerRef = useCallback((el: HTMLElement | Window | null) => {
    const next =
      typeof HTMLElement !== "undefined" && el instanceof HTMLElement
        ? el
        : null;
    scrollerElRef.current = next;
    setScrollerEl(next);
  }, []);

  const scrollToAbsoluteBottom = useCallback(
    (behavior: "auto" | "smooth") => {
      if (messageCount <= 0) return;
      const scroller = scrollerElRef.current;
      if (scroller !== null) {
        const maxTop = Math.max(
          0,
          scroller.scrollHeight - scroller.clientHeight,
        );
        if (maxTop - scroller.scrollTop <= BOTTOM_SNAP_EPSILON_PX) {
          return;
        }
        programmaticScrollUntilRef.current =
          Date.now() + (behavior === "smooth" ? 450 : 200);
        if (behavior === "smooth" && typeof scroller.scrollTo === "function") {
          scroller.scrollTo({ top: maxTop, behavior: "smooth" });
        } else {
          scroller.scrollTop = maxTop;
        }
        lastScrollTopRef.current = scroller.scrollTop;
        return;
      }
      // Fallback when Virtuoso runs without a DOM scroller (e.g. JSDOM mocks):
      // always scroll to a finite last item index, never Number.MAX_SAFE_INTEGER
      // (which unmounts all virtualized rows in react-virtuoso).
      const handle = virtuosoRef.current;
      if (handle === null) return;
      programmaticScrollUntilRef.current =
        Date.now() + (behavior === "smooth" ? 450 : 200);
      handle.scrollToIndex({
        index: messageCount - 1,
        align: "end",
        behavior,
      });
    },
    [messageCount],
  );

  const scheduleSnapIfSticky = useCallback(() => {
    if (!stickyRef.current && !pendingScrollRef.current) return;
    if (typeof requestAnimationFrame !== "function") {
      scrollToAbsoluteBottom("auto");
      return;
    }
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      if (stickyRef.current || pendingScrollRef.current) {
        scrollToAbsoluteBottom("auto");
      }
    });
  }, [scrollToAbsoluteBottom]);

  const scrollToBottom = useCallback(() => {
    stickyRef.current = true;
    atBottomRef.current = true;
    setAtBottomByWorkspace({ workspaceId, atBottom: true });
    scrollToAbsoluteBottom(prefersReducedMotion ? "auto" : "smooth");
  }, [prefersReducedMotion, scrollToAbsoluteBottom, workspaceId]);

  const pinToBottom = useCallback(() => {
    pendingScrollRef.current = true;
    stickyRef.current = true;
    atBottomRef.current = true;
    setAtBottomByWorkspace({ workspaceId, atBottom: true });
    scrollToBottom();
  }, [scrollToBottom, workspaceId]);

  const followLiveGrowth = useCallback(() => {
    if (!stickyRef.current && !pendingScrollRef.current) return;
    scheduleSnapIfSticky();
  }, [scheduleSnapIfSticky]);

  const onTotalListHeightChanged = useCallback(() => {
    if (!stickyRef.current && !pendingScrollRef.current) return;
    scheduleSnapIfSticky();
  }, [scheduleSnapIfSticky]);

  useEffect(() => {
    const prevCount = prevMessageCountRef.current;
    prevMessageCountRef.current = messageCount;
    if (messageCount <= 0) return;
    if (pendingScrollRef.current) {
      pendingScrollRef.current = false;
      scheduleSnapIfSticky();
      return;
    }
    if (messageCount > prevCount && stickyRef.current) {
      scheduleSnapIfSticky();
    }
  }, [messageCount, scheduleSnapIfSticky]);

  useEffect(() => {
    const prev = prevPendingCountRef.current;
    prevPendingCountRef.current = totalPendingCount;
    if (prev > 0 && totalPendingCount === 0 && messageCount > 0) {
      pinToBottom();
    }
  }, [messageCount, pinToBottom, totalPendingCount]);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      if (stickyRef.current || pendingScrollRef.current) {
        scheduleSnapIfSticky();
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [scheduleSnapIfSticky]);

  useEffect(() => {
    if (scrollerEl === null) return;
    lastScrollTopRef.current = scrollerEl.scrollTop;
    let lastTouchY: number | null = null;

    const releaseStickyIfAway = (): void => {
      const gap =
        scrollerEl.scrollHeight -
        (scrollerEl.scrollTop + scrollerEl.clientHeight);
      if (gap > REENGAGE_BOTTOM_GAP_PX) {
        cancelPendingRaf();
        stickyRef.current = false;
        atBottomRef.current = false;
        setAtBottomByWorkspace({ workspaceId, atBottom: false });
      }
    };

    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0) {
        cancelPendingRaf();
        stickyRef.current = false;
        releaseStickyIfAway();
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      lastTouchY = event.touches[0]?.clientY ?? null;
    };

    const onTouchMove = (event: TouchEvent): void => {
      const currentY = event.touches[0]?.clientY ?? null;
      if (
        lastTouchY !== null &&
        currentY !== null &&
        currentY - lastTouchY > 6
      ) {
        cancelPendingRaf();
        stickyRef.current = false;
        releaseStickyIfAway();
      }
      lastTouchY = currentY;
    };

    const onScroll = (): void => {
      const gap =
        scrollerEl.scrollHeight -
        (scrollerEl.scrollTop + scrollerEl.clientHeight);
      const prevTop = lastScrollTopRef.current;
      const currentTop = scrollerEl.scrollTop;
      lastScrollTopRef.current = currentTop;

      const isProgrammatic = Date.now() < programmaticScrollUntilRef.current;
      if (
        !isProgrammatic &&
        currentTop < prevTop - USER_UPWARD_SCROLL_DELTA_PX &&
        gap > REENGAGE_BOTTOM_GAP_PX
      ) {
        cancelPendingRaf();
        stickyRef.current = false;
        atBottomRef.current = false;
        setAtBottomByWorkspace({ workspaceId, atBottom: false });
        return;
      }

      if (!stickyRef.current && gap <= REENGAGE_BOTTOM_GAP_PX) {
        stickyRef.current = true;
        atBottomRef.current = true;
        setAtBottomByWorkspace({ workspaceId, atBottom: true });
      }
    };

    scrollerEl.addEventListener("wheel", onWheel, { passive: true });
    scrollerEl.addEventListener("touchstart", onTouchStart, { passive: true });
    scrollerEl.addEventListener("touchmove", onTouchMove, { passive: true });
    scrollerEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollerEl.removeEventListener("wheel", onWheel);
      scrollerEl.removeEventListener("touchstart", onTouchStart);
      scrollerEl.removeEventListener("touchmove", onTouchMove);
      scrollerEl.removeEventListener("scroll", onScroll);
    };
  }, [cancelPendingRaf, scrollerEl, workspaceId]);

  const followOutput = useCallback(
    (isAtBottom: boolean): false | "auto" =>
      isAtBottom || stickyRef.current || pendingScrollRef.current
        ? "auto"
        : false,
    [],
  );

  const onAtBottomStateChange = useCallback(
    (next: boolean) => {
      if (next) {
        stickyRef.current = true;
        atBottomRef.current = true;
        setAtBottomByWorkspace({ workspaceId, atBottom: true });
        return;
      }
      if (scrollerElRef.current === null) {
        stickyRef.current = false;
        atBottomRef.current = false;
        setAtBottomByWorkspace({ workspaceId, atBottom: false });
        return;
      }
      if (stickyRef.current || pendingScrollRef.current) {
        scheduleSnapIfSticky();
        return;
      }
      atBottomRef.current = false;
      setAtBottomByWorkspace({ workspaceId, atBottom: false });
    },
    [scheduleSnapIfSticky, workspaceId],
  );

  return {
    virtuosoRef,
    containerRef,
    scrollerRef,
    atBottom,
    scrollToBottom,
    pinToBottom,
    followLiveGrowth,
    onTotalListHeightChanged,
    followOutput,
    onAtBottomStateChange,
  };
}
