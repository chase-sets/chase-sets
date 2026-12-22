import { useEffect, useRef } from "react";

export type NavigationType = "push" | "replace" | "pop" | "reload";
export type ScrollRestorationMode = "restore" | "top" | "none";

export interface NavigationScrollOptions {
  /** Stable route/history key. Use the router's location key, not the pathname alone. */
  locationKey: string;
  /** The navigation that produced this render. Pop restores; push starts at the page top. */
  navigationType?: NavigationType;
  mode?: ScrollRestorationMode;
  /** Number of animation frames to wait for the route's layout before restoring. */
  settleFrames?: number;
  /** Maximum number of route positions retained in this tab. */
  maxEntries?: number;
  enabled?: boolean;
}

export interface ScrollPosition {
  x: number;
  y: number;
}

const DEFAULT_SETTLE_FRAMES = 2;
const DEFAULT_MAX_ENTRIES = 50;

function readPosition(): ScrollPosition {
  return {
    x: typeof window === "undefined" ? 0 : window.scrollX,
    y: typeof window === "undefined" ? 0 : window.scrollY,
  };
}

function schedule(frames: number, callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  if (frames <= 0) {
    callback();
    return () => {};
  }
  let cancelled = false;
  let remaining = Math.max(0, frames);
  let frame = 0;
  const tick = () => {
    if (cancelled) return;
    if (remaining === 0) {
      callback();
      return;
    }
    remaining -= 1;
    frame = window.requestAnimationFrame(tick);
  };
  frame = window.requestAnimationFrame(tick);
  return () => {
    cancelled = true;
    window.cancelAnimationFrame(frame);
  };
}

/**
 * Shared scroll ownership for routed documents. The caller owns the route key and
 * navigation type; this hook owns the window history position and never guesses from
 * a pathname. Use it once at the document shell, not inside a list or panel.
 * The contract also makes the browser's history restoration mode explicit while the
 * shell is mounted, so a router and the browser cannot restore different positions.
 */
export function useNavigationScroll({
  locationKey,
  navigationType = "push",
  mode = "restore",
  settleFrames = DEFAULT_SETTLE_FRAMES,
  maxEntries = DEFAULT_MAX_ENTRIES,
  enabled = true,
}: NavigationScrollOptions): void {
  const positions = useRef(new Map<string, ScrollPosition>());
  const currentKey = useRef(locationKey);
  const cancelRestore = useRef<(() => void) | null>(null);
  const restoring = useRef(false);
  const expectedRestore = useRef<ScrollPosition | null>(null);

  const cancelPendingRestore = () => {
    cancelRestore.current?.();
    cancelRestore.current = null;
    restoring.current = false;
    expectedRestore.current = null;
  };

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const previousScrollRestoration = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";

    const onScroll = () => {
      if (restoring.current) {
        const expected = expectedRestore.current;
        const current = readPosition();
        if (!expected || Math.abs(current.x - expected.x) > 2 || Math.abs(current.y - expected.y) > 2) {
          // A person or another component intentionally moved the viewport while a delayed
          // restoration was pending. Respect that intent instead of snapping back to history.
          cancelPendingRestore();
        }
      }
      positions.current.set(currentKey.current, readPosition());
      while (positions.current.size > Math.max(1, maxEntries)) {
        const oldest = positions.current.keys().next().value;
        if (oldest === undefined) break;
        positions.current.delete(oldest);
      }
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.history.scrollRestoration = previousScrollRestoration;
    };
  }, [enabled, maxEntries]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || currentKey.current === locationKey) return;

    positions.current.set(currentKey.current, readPosition());
    currentKey.current = locationKey;
    cancelPendingRestore();

    if (mode === "none" || navigationType === "replace" || navigationType === "reload") return;

    const target = mode === "top" || navigationType !== "pop" ? { x: 0, y: 0 } : positions.current.get(locationKey);
    if (!target) return;

    restoring.current = true;
    expectedRestore.current = target;
    cancelRestore.current = schedule(settleFrames, () => {
      window.scrollTo({ left: target.x, top: target.y, behavior: "auto" });
      cancelPendingRestore();
    });

    return cancelPendingRestore;
  }, [enabled, locationKey, mode, navigationType, settleFrames]);

  useEffect(
    () => () => {
      cancelPendingRestore();
    },
    [],
  );
}
