// @ts-check
// The page's entrance after a visit. Corten restores scroll and focus on Back and forward, and
// keeps the place in data-keep-place swaps; this scrolls only where the browser does not.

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
  let fromTop = false;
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
      const source = event.sourceElement;
      fromTop =
        visiting &&
        event.navigationType === "push" &&
        source instanceof Element &&
        !source.closest("[data-keep-place]") &&
        new URL(event.destination.url).hash === "";
    },
    { signal },
  );
  navigation.addEventListener(
    "navigatesuccess",
    () => {
      if (!visiting) return;
      visiting = false;
      // Chromium 148 and older leave a page opened from a link where the last one was scrolled,
      // and Back then misses its place. See workarounds/open/corten-3572.md.
      if (fromTop && scrollY > 0) scrollTo({ top: 0, behavior: "instant" });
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
