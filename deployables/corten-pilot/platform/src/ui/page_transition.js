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
  let restoring = false;
  let ignoreNextScroll = false;
  /** @type {ScrollPosition | null} */
  let appliedPosition = null;

  const remember = () => {
    const entry = navigation.currentEntry;
    if (entry) positions.set(entry, { left: scrollX, top: scrollY });
  };
  const onScroll = () => {
    if (restoring) {
      if (ignoreNextScroll) {
        ignoreNextScroll = false;
      } else {
        const expected = appliedPosition;
        if (expected && Math.abs(scrollX - expected.left) <= 2 && Math.abs(scrollY - expected.top) <= 2) {
          appliedPosition = null;
        } else {
          // A person or another component intentionally moved the viewport. Do not fight it with
          // the old history position; the next traversal will save the new place normally.
          restoring = false;
          appliedPosition = null;
          restoreToken += 1;
        }
      }
    }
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
    if (!shouldRestore || !position || location.hash) return;
    const token = ++restoreToken;
    let attempts = 0;
    let stableClampedFrames = 0;
    let previousMaxTop = -1;
    const apply = () => {
      if (signal.aborted || token !== restoreToken || attempts++ >= 900) return;
      const maxTop = Math.max(0, document.documentElement.scrollHeight - innerHeight);
      const top = Math.min(position.top, maxTop);
      const maxLeft = Math.max(0, document.documentElement.scrollWidth - innerWidth);
      if (Math.abs(scrollX - Math.min(position.left, maxLeft)) > 2 || Math.abs(scrollY - top) > 2) {
        restoring = true;
        appliedPosition = { left: Math.min(position.left, maxLeft), top };
        ignoreNextScroll = true;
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
        restoring = false;
        appliedPosition = null;
      }
      if (!settled) requestAnimationFrame(apply);
    };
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
      remember();
      pendingTransition = true;
      if (event.navigationType === "traverse") {
        pendingTraverse = true;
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
