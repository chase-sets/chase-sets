// @ts-check
// The page's entrance after a visit. Corten restores scroll and focus on Back and forward, and
// keeps the place in data-keep-place swaps. New destinations without an intentional keep-place
// marker start at the top; traversal restoration remains owned by Corten and the browser.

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
  let startsAtTop = false;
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
      // Until the pinned Corten fixes https://github.com/corten-run/corten/issues/3711: before `load`
      // it leaves Back within this document undrawn, so the address would change under the old page.
      if (visiting && event.destination.sameDocument && document.readyState !== "complete")
        navigation.addEventListener("currententrychange", () => location.reload(), {
          once: true,
          signal: event.signal,
        });
      const source = event.sourceElement;
      startsAtTop =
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
      // A destination opened from below the fold must not inherit the source page's scroll. This
      // is a one-time forward-navigation invariant, not a traversal restoration loop.
      if (startsAtTop && scrollY > 0) scrollTo({ top: 0, behavior: "instant" });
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
