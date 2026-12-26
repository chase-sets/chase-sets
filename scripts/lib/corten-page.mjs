// Stands in for `corten`, the module the Corten runtime gives a page's own scripts, so a script test
// can run one of deployables/corten-pilot's browser scripts. vitest.scripts.config.mjs resolves
// `corten` here. Add only what a tested script imports.
let kept;

/** One value for as long as the page is shown. */
export const keep = (make) => (kept ??= make());

/** A test's next page. */
export function nextPage() {
  kept = undefined;
}
