/**
 * The filled buttons a person sees at once in `scope`, by name, when there is more than one: a page,
 * or the dialog open over it, has one leading action. The same action drawn twice, such as a phone's
 * dock and the button it repeats, is one; a filled button on every row of a list is not. A form a page
 * draws twice, at its top and its foot, says so with one `data-repeat` name on both. Runs in the page,
 * so it can use nothing from this file.
 */
function rivals(scope) {
  const root = document.querySelector(scope);
  const dialog = root.closest("dialog");
  const seen = [];
  for (const el of root.querySelectorAll('[class*="button__primary"]')) {
    const { width, height } = el.getBoundingClientRect();
    if (width <= 1 || height <= 1 || el.closest("dialog") !== dialog) continue;
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    const does = [
      el.href ?? el.form?.dataset.repeat ?? el.form ?? el,
      el.value ?? "",
      el.getAttribute("commandfor") ?? "",
      el.getAttribute("formaction") ?? "",
    ];
    if (seen.some(([same]) => same.every((part, i) => part === does[i]))) continue;
    seen.push([does, (el.getAttribute("aria-label") || el.textContent).trim().replace(/\s+/g, " ").slice(0, 48)]);
  }
  return seen.length > 1 ? seen.map(([, name]) => name) : [];
}

export const rivalActions = (page, scope) => page.evaluate(rivals, scope);
