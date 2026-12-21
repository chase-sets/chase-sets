// @ts-check
// Shared layout enhancement. Corten owns data-keep-place swaps; this fills the gap where an
// intercepted browser traversal redraws a page before native history restoration can apply.

/** @typedef {{ left: number, top: number }} ScrollPosition */

/**
 * Mount once on a stable layout main. Browsers without the Navigation API retain native history
 * behavior. A missing saved position never causes a new scroll.
 * @param {HTMLElement} main
 * @param {AbortSignal} signal
 */
export function mount(main, signal) {
  const navigation = window.navigation;
  if (!navigation) return;

  /** @type {WeakMap<NavigationHistoryEntry, ScrollPosition>} */
  const positions = new WeakMap();
  let pendingTraverse = false;
  let pendingTransition = false;
  let waitingForSwap = false;
  let frame = 0;
  let restoreToken = 0;
  let suspendRemember = false;
  /** @type {(() => void) | null} */
  let kickRestore = null;
  /** @type {ResizeObserver | null} */
  let restoreObserver = null;
  let restoreGraceTimer = 0;
  let restoreGraceUntil = 0;
  let lastUserInputAt = 0;

  const remember = () => {
    const entry = navigation.currentEntry;
    if (entry) positions.set(entry, { left: scrollX, top: scrollY });
  };
  const onScroll = () => {
    if (suspendRemember || Date.now() < restoreGraceUntil) {
      // A user scroll should win over the late-reconciliation guard. Framework-driven scrolls do
      // not have a recent input event, so they are corrected from the saved history position.
      if (Date.now() - lastUserInputAt < 250) {
        restoreGraceUntil = 0;
        kickRestore = null;
        restoreObserver?.disconnect();
        restoreObserver = null;
        suspendRemember = false;
        remember();
        return;
      }
      // Corten may reconcile the kept page after NavigationTransition.finished and move the
      // viewport without changing the document height. Re-apply the saved position instead of
      // letting a late framework scroll strand the reader at the top of the result set.
      suspendRemember = true;
      kickRestore?.();
      return;
    }
    // Capture the position synchronously as well as on the coalesced frame. A user can activate
    // a result immediately after scrollIntoView, before the animation frame runs; the navigate
    // handler must still have the exact outgoing position for the eventual Back traversal.
    remember();
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      remember();
    });
  };
  const finish = () => {
    if (signal.aborted) return;
    main.dataset.uiTransitionState = "entering";
    const clear = () => {
      if (main.dataset.uiTransitionState === "entering") delete main.dataset.uiTransitionState;
    };
    main.addEventListener("animationend", clear, { once: true, signal });
    setTimeout(clear, 180);
  };
  const restore = () => {
    if (signal.aborted || !pendingTransition) return;
    const shouldRestore = pendingTraverse;
    pendingTransition = false;
    waitingForSwap = false;
    pendingTraverse = false;
    const entry = navigation.currentEntry;
    const position = entry && positions.get(entry);
    finish();
    if (!shouldRestore || !position || location.hash) {
      suspendRemember = false;
      return;
    }
    const token = ++restoreToken;
    let attempts = 0;
    let stableClampedFrames = 0;
    let previousMaxTop = -1;
    const apply = () => {
      if (signal.aborted || token !== restoreToken || attempts++ >= 900) {
        suspendRemember = false;
        kickRestore = null;
        restoreGraceUntil = 0;
        if (restoreGraceTimer) clearTimeout(restoreGraceTimer);
        restoreObserver?.disconnect();
        restoreObserver = null;
        return;
      }
      const maxTop = Math.max(0, document.documentElement.scrollHeight - innerHeight);
      const top = Math.min(position.top, maxTop);
      const maxLeft = Math.max(0, document.documentElement.scrollWidth - innerWidth);
      if (Math.abs(scrollX - Math.min(position.left, maxLeft)) > 2 || Math.abs(scrollY - top) > 2) {
        scrollTo({ left: Math.min(position.left, maxLeft), top, behavior: "instant" });
      }
      // A kept-place swap can redraw the shell before a near-viewport list has restored its
      // rows. Do not accept a zero or shortened clamp on the first frame: keep trying while the
      // document grows, but settle after a stable clamp so genuinely shorter pages do not loop.
      if (maxTop === previousMaxTop) stableClampedFrames += 1;
      else stableClampedFrames = 0;
      previousMaxTop = maxTop;
      // Keep watching a delayed list for the full restoration budget. A short document can be a
      // temporary shell, not the final route, and stopping after a few stable frames would lose
      // the user's place as soon as the rows arrive.
      const waitingForContent = position.top > maxTop;
      const settled = !waitingForContent && Math.abs(scrollY - top) <= 2 && stableClampedFrames >= 30;
      if (settled) {
        suspendRemember = false;
        if (!restoreGraceTimer && restoreObserver) {
          // A kept-page reconciliation can resize the result set just after the apparent settle.
          // Keep the observer for a short grace window, but allow normal user scrolling again.
          restoreGraceUntil = Date.now() + 2000;
          restoreGraceTimer = setTimeout(() => {
            restoreGraceTimer = 0;
            restoreGraceUntil = 0;
            kickRestore = null;
            restoreObserver?.disconnect();
            restoreObserver = null;
          }, 2000);
        }
      }
      if (!settled) requestAnimationFrame(apply);
    };
    kickRestore = () => {
      if (token !== restoreToken || !suspendRemember) return;
      stableClampedFrames = 0;
      if (
        Math.abs(scrollY - Math.min(position.top, Math.max(0, document.documentElement.scrollHeight - innerHeight))) > 2
      ) {
        requestAnimationFrame(apply);
      }
    };
    if ("ResizeObserver" in window) {
      restoreObserver = new ResizeObserver(() => {
        const maxTop = Math.max(0, document.documentElement.scrollHeight - innerHeight);
        const expectedTop = Math.min(position.top, maxTop);
        if (Math.abs(scrollY - expectedTop) <= 2) return;
        suspendRemember = true;
        stableClampedFrames = 0;
        kickRestore?.();
      });
      restoreObserver.observe(document.documentElement);
      restoreObserver.observe(main);
    }
    requestAnimationFrame(apply);
  };
  const waitForSwap = () => {
    if (waitingForSwap) return;
    waitingForSwap = true;
    const transition = navigation.transition;
    if (transition?.finished) transition.finished.then(restore, restore);
    else requestAnimationFrame(restore);
  };

  remember();
  for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) {
    addEventListener(
      type,
      () => {
        lastUserInputAt = Date.now();
      },
      { passive: true, signal },
    );
  }
  addEventListener("scroll", onScroll, { passive: true, signal });
  navigation.addEventListener(
    "navigate",
    (event) => {
      if (
        !event.canIntercept ||
        event.navigationType === "reload" ||
        event.hashChange ||
        event.downloadRequest !== null
      )
        return;
      restoreToken += 1;
      // On a traversal, currentEntry may already be the destination entry. Remembering here
      // would replace its saved browse position with the transient top-of-page shell position.
      // The outgoing entry was captured on the original push navigation and by scroll events.
      if (event.navigationType !== "traverse") remember();
      pendingTransition = true;
      if (event.navigationType === "traverse") {
        pendingTraverse = true;
        suspendRemember = true;
      }
    },
    { signal },
  );
  navigation.addEventListener(
    "currententrychange",
    () => {
      if (pendingTransition) waitForSwap();
    },
    { signal },
  );
}
