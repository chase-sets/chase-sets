// @ts-check
// The page's entrance after a visit. Corten restores scroll and focus on Back and forward, and
// keeps the place in data-keep-place swaps.

/**
 * Mount once on a stable layout main. A browser without the Navigation API loads each page in
 * full, with no entrance.
 * @param {HTMLElement} main
 * @param {AbortSignal} signal
 */
export function mount(main, signal) {
  const navigation = window.navigation;
  if (!navigation) return;

  let visiting = false;
  navigation.addEventListener(
    "navigate",
    (event) => {
      // An address written in place (history.replaceState, a fragment) draws no page.
      visiting =
        event.canIntercept &&
        event.navigationType !== "reload" &&
        !event.hashChange &&
        event.downloadRequest === null &&
        (event.navigationType === "traverse" || !event.destination.sameDocument);
    },
    { signal },
  );
  navigation.addEventListener(
    "navigatesuccess",
    () => {
      if (!visiting) return;
      visiting = false;
      main.dataset.uiTransitionState = "entering";
      const clear = () => {
        if (main.dataset.uiTransitionState === "entering") delete main.dataset.uiTransitionState;
      };
      main.addEventListener("animationend", clear, { once: true, signal });
      setTimeout(clear, 180);
    },
    { signal },
  );
}
