// Stands in for `corten`, the module the Corten runtime gives a page's own scripts, so a script test
// can run one of deployables/corten-pilot's browser scripts. vitest.scripts.config.mjs resolves
// `corten` here. Add only what a tested script imports.
let kept;
let maker;

/** One value for as long as the page is shown. Corten keeps one for each caller; this keeps one. */
export function keep(make) {
  maker ??= String(make);
  if (maker !== String(make)) throw new Error("This stand-in for Corten's keep() holds one value for each page.");
  return (kept ??= make());
}

/** A test's next page. */
export function nextPage() {
  kept = undefined;
  maker = undefined;
}
