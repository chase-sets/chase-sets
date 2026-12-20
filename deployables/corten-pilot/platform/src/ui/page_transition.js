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

  const remember = () => {
    const entry = navigation.currentEntry;
    if (entry) positions.set(entry, { left: scrollX, top: scrollY });
  };
  const onScroll = () => {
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
    let attempts = 0;
    const apply = () => {
      if (signal.aborted || attempts++ >= 12) return;
      const maxTop = Math.max(0, document.documentElement.scrollHeight - innerHeight);
      const top = Math.min(position.top, maxTop);
      const maxLeft = Math.max(0, document.documentElement.scrollWidth - innerWidth);
      scrollTo({ left: Math.min(position.left, maxLeft), top, behavior: "instant" });
      if (Math.abs(scrollY - top) > 2) requestAnimationFrame(apply);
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
