/** The closed folds in a region that are taller than their summary: a gap left for what they hide. */
export function looseFolds(region) {
  return region.locator("details:not([open])").evaluateAll((folds) =>
    folds
      .filter((fold) => fold.checkVisibility() && fold.querySelector(":scope > summary")?.checkVisibility())
      .map((fold) => {
        const summary = fold.querySelector(":scope > summary");
        const inside = getComputedStyle(fold);
        const margins = getComputedStyle(summary);
        const spare =
          fold.clientHeight -
          [inside.paddingTop, inside.paddingBottom, margins.marginTop, margins.marginBottom]
            .map(parseFloat)
            .reduce((sum, length) => sum + length, summary.getBoundingClientRect().height);
        return [summary.innerText.trim().slice(0, 40), Math.round(spare)];
      })
      .filter(([, spare]) => spare > 1),
  );
}
